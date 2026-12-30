//! Loop do agente: envia o histórico, executa ferramentas pedidas pelo modelo
//! (com confirmação para write/edit/shell) e devolve os resultados até a resposta final.

use std::collections::VecDeque;
use std::fmt;
use std::io;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value, json};

use crate::client::{
    CancelToken, ClientError, Completion, LlmClient, ReasoningOptions, ResponsesRequest,
    StreamEvent,
};
use crate::compaction::{
    SUMMARY_INSTRUCTIONS, context_window, estimated_items, estimated_summary_request,
    estimated_tokens, prefix_end, summary_input, summary_item,
};
use crate::config::{Config, ReasoningEffort};
use crate::instructions::{build_instructions, load_agents_instructions};
use crate::sessions::{Journal, Record, SessionEntry, SessionStore, discard_reasoning};
use crate::tools::{
    ToolCallInfo, ToolContext, ToolOutcome, describe_call, execute_tool, is_mutating_tool,
    outside_cwd_paths, preview_call, tool_call_info, tool_definitions,
};
use crate::usage::{TokenUsage, pricing_for};

pub const DEFAULT_MAX_ITERATIONS: usize = 60;

const PERSISTENCE_NOTICE: &str = "Aviso: não foi possível salvar a sessão (falha de disco ou de permissão). A conversa continua, mas sem persistência; os turnos anteriores podem ficar fora do arquivo.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalDecision {
    Allow,
    Deny,
    AlwaysAllow,
}

/// Interface entre o agente e a apresentação no terminal.
pub trait Ui {
    /// Se é possível perguntar ao usuário (stdin interativo).
    fn can_prompt(&self) -> bool;
    /// Chamado antes de cada requisição ao modelo. Devolve o token que a
    /// interface aciona se o usuário cancelar a resposta em andamento.
    fn on_request_start(&mut self) -> CancelToken;
    fn on_text_delta(&mut self, text: &str);
    fn on_reasoning_delta(&mut self, text: &str);
    /// Fim de uma resposta do modelo (antes de executar ferramentas ou encerrar).
    fn on_step_end(&mut self);
    fn on_tool_call(&mut self, description: &str);
    /// Versão estruturada de `on_tool_call`; a padrão delega para a textual.
    fn on_tool_call_info(&mut self, info: &ToolCallInfo) {
        self.on_tool_call(&info.description);
    }
    fn on_tool_result(&mut self, name: &str, outcome: &ToolOutcome);
    /// Versão estruturada de `on_tool_result`; a padrão delega para a textual.
    fn on_tool_result_info(&mut self, info: &ToolCallInfo, outcome: &ToolOutcome) {
        self.on_tool_result(&info.name, outcome);
    }
    fn approve(&mut self, name: &str, description: &str, preview: &str) -> ApprovalDecision;
    fn on_usage(&mut self, usage: &TokenUsage, session: &SessionStats);
    fn on_incomplete(&mut self);
    fn on_notice(&mut self, _message: &str) {}
}

/// Complemento usado em `/custo` e no resumo ao sair quando o custo é parcial.
pub const PARTIAL_COST_NOTE: &str = " (parcial: cancelamento ou modelo sem preço)";

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct SessionStats {
    pub usage: TokenUsage,
    pub cost_brl: f64,
    /// `false` quando algum modelo usado não tem preço conhecido ou quando um
    /// turno foi cancelado após a requisição começar (a API pode ter cobrado
    /// tokens que não chegaram a ser contabilizados).
    pub cost_known: bool,
    /// Conta só respostas concluídas; tentativas canceladas não entram aqui.
    pub requests: u32,
}

impl SessionStats {
    pub fn new() -> Self {
        Self {
            cost_known: true,
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone)]
pub struct AgentConfig {
    pub model: String,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub max_output_tokens: Option<u32>,
    pub show_reasoning: bool,
    pub auto_approve: bool,
    pub cwd: PathBuf,
    pub shell_timeout: Duration,
    pub instructions: String,
    pub max_iterations: usize,
    pub compact_threshold_percent: u8,
}

impl AgentConfig {
    /// Monta a configuração do agente a partir da configuração do app, lendo
    /// `AGENTS.md` do diretório de trabalho e dos diretórios acima.
    pub fn from_config(config: &Config, cwd: PathBuf) -> Self {
        let agents = load_agents_instructions(&cwd);
        let instructions = build_instructions(&cwd, &agents);
        Self {
            model: config.model.clone(),
            reasoning_effort: config.reasoning_effort,
            max_output_tokens: config.max_output_tokens,
            show_reasoning: config.show_reasoning,
            auto_approve: config.auto_approve,
            cwd,
            shell_timeout: config.shell_timeout,
            instructions,
            max_iterations: DEFAULT_MAX_ITERATIONS,
            compact_threshold_percent: config.compact_threshold_percent,
        }
    }
}

#[derive(Debug)]
pub enum AgentError {
    Client(ClientError),
    MaxIterations(usize),
    InvalidSummary,
    Cancelled,
}

impl fmt::Display for AgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AgentError::Client(e) => write!(f, "{e}"),
            AgentError::InvalidSummary => write!(f, "O modelo não devolveu um resumo completo."),
            AgentError::MaxIterations(n) => write!(
                f,
                "O agente atingiu o limite de {n} iterações sem terminar a tarefa. \
                 Isso pode indicar um laço repetindo ferramentas; tente dividir a tarefa em partes menores."
            ),
            AgentError::Cancelled => write!(f, "Resposta cancelada pelo usuário."),
        }
    }
}

impl std::error::Error for AgentError {}

impl From<ClientError> for AgentError {
    fn from(value: ClientError) -> Self {
        AgentError::Client(value)
    }
}

#[derive(Debug, Clone)]
pub struct TurnResult {
    pub text: String,
    pub usage: TokenUsage,
    pub iterations: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    call_id: String,
    name: String,
    arguments: String,
}

pub struct Agent {
    client: Box<dyn LlmClient>,
    config: AgentConfig,
    history: Vec<Value>,
    stats: SessionStats,
    session_store: Option<SessionStore>,
    journal: Option<Journal>,
    resumed_items: usize,
    restored_transcript: Option<Vec<Value>>,
    measured_context: Option<(usize, usize)>,
    /// Aviso de modo degradado já emitido para a falha atual de gravação.
    persistence_warned: bool,
    /// Compactação automática desistiu nesta sessão (resumo não cabe na janela).
    compaction_gave_up: bool,
}

impl Agent {
    pub fn new(client: Box<dyn LlmClient>, config: AgentConfig) -> Self {
        Self {
            client,
            config,
            history: Vec::new(),
            stats: SessionStats::new(),
            session_store: None,
            journal: None,
            resumed_items: 0,
            restored_transcript: None,
            measured_context: None,
            persistence_warned: false,
            compaction_gave_up: false,
        }
    }

    pub fn config(&self) -> &AgentConfig {
        &self.config
    }

    pub fn history(&self) -> &[Value] {
        &self.history
    }

    /// Histórico que a interface pode exibir logo após retomar uma sessão.
    pub fn restored_history(&self) -> &[Value] {
        self.restored_transcript.as_deref().unwrap_or(&self.history)
    }

    pub fn stats(&self) -> &SessionStats {
        &self.stats
    }

    pub fn set_session_store(&mut self, store: SessionStore) {
        self.journal = None;
        self.resumed_items = 0;
        self.persistence_warned = false;
        self.compaction_gave_up = false;
        self.session_store = Some(store);
    }

    pub fn saved_sessions(&self) -> std::io::Result<Vec<SessionEntry>> {
        self.session_store()?.list()
    }

    pub fn resume(
        &mut self,
        entry: &SessionEntry,
        keep_current_model: bool,
    ) -> std::io::Result<()> {
        let mut saved = self.session_store()?.open(entry)?;
        let missing = interrupted_tool_results(&saved.history);
        if !missing.is_empty() {
            saved.journal.append(
                Record::Append {
                    items: missing.clone(),
                    stats: None,
                    model: None,
                },
                self.session_store()?,
            )?;
            saved.history.extend(missing);
        }
        self.history = saved.history;
        self.restored_transcript = saved.transcript;
        self.measured_context = None;
        self.resumed_items = self.history.len();
        self.stats = saved.stats;
        if !keep_current_model && let Some(model) = saved.model {
            self.set_model(model);
        }
        self.journal = Some(saved.journal);
        Ok(())
    }

    fn session_store(&self) -> std::io::Result<&SessionStore> {
        self.session_store
            .as_ref()
            .ok_or_else(|| std::io::Error::other("o caminho para as sessões não está configurado."))
    }

    fn append_history(&mut self, items: Vec<Value>, record_cost: bool, ui: &mut dyn Ui) {
        // A memória é a dona da verdade: o histórico cresce mesmo se o diário
        // falhar (disco cheio, antivírus), e a sessão segue sem persistência.
        self.history.extend(items.iter().cloned());
        if let Some(store) = &self.session_store {
            let record = Record::Append {
                items,
                stats: record_cost.then(|| self.stats.clone()),
                model: Some(self.config.model.clone()),
            };
            let outcome = if let Some(journal) = self.journal.as_mut() {
                journal.append(record, store)
            } else {
                match store.create(record) {
                    Ok(journal) => {
                        self.journal = Some(journal);
                        Ok(())
                    }
                    Err(error) => Err(error),
                }
            };
            self.record_outcome(outcome, ui);
        }
    }

    pub fn set_model(&mut self, model: impl Into<String>) {
        self.config.model = model.into();
        self.measured_context = None;
        self.compaction_gave_up = false;
    }

    pub fn set_reasoning_effort(&mut self, effort: Option<ReasoningEffort>) {
        self.config.reasoning_effort = effort;
    }

    pub fn set_show_reasoning(&mut self, show: bool) {
        self.config.show_reasoning = show;
    }

    pub fn set_auto_approve(&mut self, auto: bool) {
        self.config.auto_approve = auto;
    }

    pub fn auto_approve(&self) -> bool {
        self.config.auto_approve
    }

    /// Limpa a conversa e as estatísticas da sessão.
    pub fn reset(&mut self) {
        self.history.clear();
        self.stats = SessionStats::new();
        self.journal = None;
        self.resumed_items = 0;
        self.restored_transcript = None;
        self.measured_context = None;
        self.persistence_warned = false;
        self.compaction_gave_up = false;
    }

    /// Esforço de raciocínio que será efetivamente usado neste modelo
    /// (S5 usa `xhigh` quando nada foi configurado).
    pub fn effective_effort(&self) -> Option<ReasoningEffort> {
        if is_s5_model(&self.config.model) {
            Some(
                self.config
                    .reasoning_effort
                    .unwrap_or(ReasoningEffort::Xhigh),
            )
        } else {
            None
        }
    }

    pub fn build_request(&self) -> ResponsesRequest {
        let reasoning = if is_s5_model(&self.config.model) {
            match (self.config.reasoning_effort, self.config.show_reasoning) {
                (None, false) => None,
                (effort, show) => Some(ReasoningOptions {
                    effort: effort
                        .unwrap_or(ReasoningEffort::Xhigh)
                        .as_str()
                        .to_string(),
                    summary: if show { Some("auto".to_string()) } else { None },
                }),
            }
        } else {
            None
        };
        ResponsesRequest {
            model: self.config.model.clone(),
            input: self.history.clone(),
            instructions: Some(self.config.instructions.clone()),
            tools: tool_definitions(),
            stream: true,
            store: false,
            include: vec!["reasoning.encrypted_content".to_string()],
            reasoning,
            max_output_tokens: self.config.max_output_tokens,
        }
    }

    fn context_size(&self) -> usize {
        if let Some((count, tokens)) = self.measured_context {
            tokens.saturating_add(estimated_items(&self.history[count..]))
        } else {
            estimated_items(&self.history)
                + estimated_items(&tool_definitions())
                + estimated_tokens(&self.config.instructions)
        }
    }

    fn charge(&mut self, usage: &TokenUsage) {
        match pricing_for(&self.config.model) {
            Some(price) => self.stats.cost_brl += usage.cost_brl(&price),
            None => self.stats.cost_known = false,
        }
        self.stats.usage.add(usage);
        self.stats.requests += 1;
    }

    /// Resume os turnos antigos. Retorna `false` se só houver turnos recentes.
    pub fn compact(&mut self, instructions: &str, ui: &mut dyn Ui) -> Result<bool, AgentError> {
        let Some(cut) = prefix_end(&self.history, false) else {
            return Ok(false);
        };
        self.compact_prefix(cut, instructions, ui)?;
        Ok(true)
    }

    fn compact_prefix(
        &mut self,
        cut: usize,
        instructions: &str,
        ui: &mut dyn Ui,
    ) -> Result<TokenUsage, AgentError> {
        let req = ResponsesRequest {
            model: self.config.model.clone(),
            input: vec![summary_input(&self.history[..cut], instructions)],
            instructions: Some(SUMMARY_INSTRUCTIONS.into()),
            tools: vec![],
            stream: true,
            store: false,
            include: vec![],
            reasoning: is_s5_model(&self.config.model).then(|| ReasoningOptions {
                effort: "none".into(),
                summary: None,
            }),
            max_output_tokens: Some(4096),
        };
        let cancel = ui.on_request_start();
        let already_cancelled = cancel.is_cancelled();
        let result = self
            .client
            .stream_response_cancellable(&req, &mut |_| {}, &cancel);
        ui.on_step_end();
        if matches!(result, Err(ClientError::Cancelled)) {
            if !already_cancelled {
                self.stats.cost_known = false;
                self.append_history(vec![], true, ui);
            }
            return Err(AgentError::Cancelled);
        }
        let completion = result?;
        self.charge(&completion.usage);
        ui.on_usage(&completion.usage, &self.stats);
        if completion.incomplete || completion.text.trim().is_empty() {
            self.append_history(vec![], true, ui);
            return Err(AgentError::InvalidSummary);
        }
        let summary = summary_item(&completion.text);
        self.record_session(
            Record::Compact {
                removed: cut,
                summary: summary.clone(),
                stats: self.stats.clone(),
                model: self.config.model.clone(),
            },
            ui,
        );
        self.history.splice(..cut, [summary]);
        self.resumed_items = match self.resumed_items.checked_sub(cut) {
            Some(remaining) if remaining > 0 => remaining + 1,
            _ => 0,
        };
        self.measured_context = None;
        ui.on_notice("Histórico compactado. As mensagens recentes foram mantidas.");
        Ok(completion.usage)
    }

    /// Executa uma rodada completa: envia a mensagem do usuário, roda as
    /// ferramentas pedidas pelo modelo (tantas vezes quanto necessário) e
    /// retorna quando o modelo responde sem pedir ferramenta.
    pub fn run_turn(
        &mut self,
        user_input: &str,
        ui: &mut dyn Ui,
    ) -> Result<TurnResult, AgentError> {
        let mut history_start = self.history.len();
        self.append_history(
            vec![json!({"role": "user", "content": user_input})],
            false,
            ui,
        );
        let mut turn_usage = TokenUsage::default();
        let mut tried_compaction = false;

        for iteration in 0..self.config.max_iterations {
            if !tried_compaction
                && !self.compaction_gave_up
                && let Some(cut) = prefix_end(&self.history, true)
                && let Some(window) = context_window(&self.config.model)
                && self.context_size()
                    >= window * usize::from(self.config.compact_threshold_percent) / 100
            {
                tried_compaction = true;
                // O pedido de resumo carrega o prefixo inteiro; se ele já não
                // couber na janela, pedir é condenado a falhar. Desiste da
                // compactação automática nesta sessão em vez de re-tentar a
                // cada turno.
                if estimated_summary_request(&self.history[..cut]) >= window {
                    self.compaction_gave_up = true;
                    ui.on_notice(
                        "Aviso: o histórico ficou grande demais para o pedido de resumo; \
                         a compactação automática está desligada nesta sessão. \
                         Use /compactar ou comece uma conversa nova (/nova).",
                    );
                } else {
                    match self.compact_prefix(cut, "", ui) {
                        Ok(usage) => {
                            turn_usage.add(&usage);
                            history_start = history_start - cut + 1;
                        }
                        Err(AgentError::Cancelled) => {
                            self.cancel_turn(history_start, ui);
                            return Err(AgentError::Cancelled);
                        }
                        Err(error) => ui
                            .on_notice(&format!("Não foi possível compactar o histórico: {error}")),
                    }
                }
            }
            let (completion, cancel) = self.request_turn_step(ui, &mut history_start)?;
            if completion.incomplete {
                ui.on_incomplete();
            }

            if completion.usage.input_tokens > 0 {
                self.measured_context =
                    Some((self.history.len(), completion.usage.input_tokens as usize));
            }
            self.charge(&completion.usage);
            turn_usage.add(&completion.usage);
            let calls = extract_function_calls(&completion.output);
            self.append_history(completion.output, true, ui);
            ui.on_usage(&completion.usage, &self.stats);

            if calls.is_empty() {
                return Ok(TurnResult {
                    text: completion.text,
                    usage: turn_usage,
                    iterations: iteration + 1,
                });
            }
            for call in calls {
                let Some(outcome) = self.run_tool_call(&call, ui, &cancel) else {
                    break;
                };
                self.append_history(
                    vec![json!({
                        "type": "function_call_output",
                        "call_id": call.call_id,
                        "output": outcome.content,
                    })],
                    false,
                    ui,
                );
            }
            if cancel.is_cancelled() {
                self.cancel_turn(history_start, ui);
                return Err(AgentError::Cancelled);
            }
        }
        Err(AgentError::MaxIterations(self.config.max_iterations))
    }

    fn request_turn_step(
        &mut self,
        ui: &mut dyn Ui,
        history_start: &mut usize,
    ) -> Result<(Completion, CancelToken), AgentError> {
        loop {
            let request = self.build_request();
            let cancel = ui.on_request_start();
            let already_cancelled = cancel.is_cancelled();
            let result = self.client.stream_response_cancellable(
                &request,
                &mut |ev| match ev {
                    StreamEvent::TextDelta(text) => ui.on_text_delta(text),
                    StreamEvent::ReasoningDelta(text) => ui.on_reasoning_delta(text),
                },
                &cancel,
            );
            ui.on_step_end();
            match result {
                Ok(completion) => return Ok((completion, cancel)),
                Err(ClientError::Cancelled) => {
                    if !already_cancelled {
                        self.stats.cost_known = false;
                    }
                    self.cancel_turn(*history_start, ui);
                    return Err(AgentError::Cancelled);
                }
                Err(error) if rejected_saved_reasoning(&error) => {
                    let previous = self.history.len();
                    if !self.discard_rejected_reasoning(ui) {
                        return Err(error.into());
                    }
                    *history_start -= previous - self.history.len();
                    ui.on_notice(
                        "A Maritaca recusou o raciocínio salvo. Reenviando a conversa sem ele.",
                    );
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    fn discard_rejected_reasoning(&mut self, ui: &mut dyn Ui) -> bool {
        if !self.history[..self.resumed_items]
            .iter()
            .any(|item| item["type"] == "reasoning")
        {
            return false;
        }
        self.record_session(
            Record::DiscardReasoning {
                before: self.resumed_items,
            },
            ui,
        );
        discard_reasoning(&mut self.history, std::mem::take(&mut self.resumed_items));
        self.measured_context = None;
        true
    }

    /// Cancela o turno: a memória manda; o registro no diário é melhor
    /// esforço, para o Esc nunca depender do disco.
    fn cancel_turn(&mut self, history_start: usize, ui: &mut dyn Ui) {
        self.history.truncate(history_start);
        self.measured_context = None;
        self.record_session(
            Record::Truncate {
                len: history_start,
                stats: self.stats.clone(),
            },
            ui,
        );
    }

    fn record_session(&mut self, record: Record, ui: &mut dyn Ui) {
        if self.journal.is_none() {
            return;
        }
        let outcome = match (&mut self.journal, &self.session_store) {
            (Some(journal), Some(store)) => journal.append(record, store),
            _ => return,
        };
        self.record_outcome(outcome, ui);
    }

    /// Registra o resultado de uma gravação no diário: em caso de falha, avisa
    /// uma vez que a sessão deixou de ser salva e segue sem bloquear; quando a
    /// gravação volta, o aviso pode se repetir numa falha futura.
    fn record_outcome(&mut self, outcome: io::Result<()>, ui: &mut dyn Ui) {
        match outcome {
            Ok(()) => self.persistence_warned = false,
            Err(_) if self.persistence_warned => {}
            Err(_) => {
                self.persistence_warned = true;
                ui.on_notice(PERSISTENCE_NOTICE);
            }
        }
    }

    fn run_tool_call(
        &mut self,
        call: &ToolCall,
        ui: &mut dyn Ui,
        cancel: &CancelToken,
    ) -> Option<ToolOutcome> {
        if cancel.is_cancelled() {
            return None;
        }
        let args_text = call.arguments.trim();
        let args_source = if args_text.is_empty() {
            "{}"
        } else {
            args_text
        };
        let args: Value = match serde_json::from_str::<Value>(args_source) {
            Ok(v @ Value::Object(_)) => v,
            Ok(_) => {
                let info = ToolCallInfo {
                    name: call.name.clone(),
                    description: format!("{} (argumentos inválidos)", call.name),
                    arg: String::new(),
                    change: None,
                };
                ui.on_tool_call_info(&info);
                let outcome = ToolOutcome::err(format!(
                    "Os argumentos de {} devem ser um objeto JSON.",
                    call.name
                ));
                ui.on_tool_result_info(&info, &outcome);
                return Some(outcome);
            }
            Err(e) => {
                let info = ToolCallInfo {
                    name: call.name.clone(),
                    description: format!("{} (argumentos inválidos)", call.name),
                    arg: String::new(),
                    change: None,
                };
                ui.on_tool_call_info(&info);
                let outcome = ToolOutcome::err(format!(
                    "Argumentos JSON inválidos para {}: {e}. Recebido: {}",
                    call.name,
                    truncate_for_message(args_source, 300)
                ));
                ui.on_tool_result_info(&info, &outcome);
                return Some(outcome);
            }
        };

        let description = describe_call(&call.name, &args, &self.config.cwd);
        let info = tool_call_info(&call.name, &args, &self.config.cwd, &description);
        ui.on_tool_call_info(&info);

        // Ferramentas mutantes sempre pedem confirmação; ferramentas de arquivo
        // também pedem quando o caminho resolvido sai do diretório de trabalho.
        let outside = outside_cwd_paths(&call.name, &args, &self.config.cwd);
        let needs_approval = is_mutating_tool(&call.name) || !outside.is_empty();
        if needs_approval && !self.config.auto_approve {
            if !ui.can_prompt() {
                let outcome = if !outside.is_empty() {
                    ToolOutcome::err(format!(
                        "Ação bloqueada: {} acessaria um caminho fora do diretório do projeto ({}) e não há \
                         terminal interativo para pedir confirmação. Use --auto (ou defina NINHO_AUTO_APPROVE=1) \
                         para permitir, ou restrinja o acesso ao diretório do projeto.",
                        call.name,
                        outside.join(", ")
                    ))
                } else {
                    ToolOutcome::err(format!(
                        "Ação bloqueada: a ferramenta {} precisa de confirmação, mas não há terminal interativo. \
                         Use --auto (ou defina NINHO_AUTO_APPROVE=1) para liberar write, edit e shell.",
                        call.name
                    ))
                };
                ui.on_tool_result_info(&info, &outcome);
                return Some(outcome);
            }
            let mut preview = preview_call(&call.name, &args, &self.config.cwd);
            if !outside.is_empty() && !preview.contains("FORA do diretório do projeto") {
                preview = format!(
                    "⚠ ATENÇÃO: caminho FORA do diretório do projeto: {}\n{preview}",
                    outside.join(", ")
                );
            }
            if cancel.is_cancelled() {
                return None;
            }
            let decision = ui.approve(&call.name, &description, &preview);
            if cancel.is_cancelled() {
                return None;
            }
            match decision {
                ApprovalDecision::Allow => {}
                ApprovalDecision::AlwaysAllow => self.config.auto_approve = true,
                ApprovalDecision::Deny => {
                    let outcome = ToolOutcome::err(
                        "Ação negada pelo usuário. A ferramenta não foi executada; proponha outra abordagem ou pergunte o que ele prefere.",
                    );
                    ui.on_tool_result_info(&info, &outcome);
                    return Some(outcome);
                }
            }
        }

        let ctx = ToolContext {
            cwd: self.config.cwd.clone(),
            shell_timeout: self.config.shell_timeout,
        };
        if cancel.is_cancelled() {
            return None;
        }
        let outcome = execute_tool(&call.name, &args, &ctx);
        ui.on_tool_result_info(&info, &outcome);
        Some(outcome)
    }
}

fn truncate_for_message(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

/// Modelos da família S5 (com raciocínio e parâmetro `reasoning`).
pub fn is_s5_model(model: &str) -> bool {
    model.trim().to_ascii_lowercase().starts_with("s5")
}

fn rejected_saved_reasoning(error: &ClientError) -> bool {
    // Só um erro explícito de requisição inválida (400/422 com código)
    // autoriza descartar o raciocínio salvo; falhas genéricas de rede ou
    // servidor não devem apagar histórico.
    let ClientError::InvalidRequest {
        status: 400 | 422,
        code: Some(code),
        message,
    } = error
    else {
        return false;
    };
    code == "invalid_encrypted_content"
        || (matches!(
            code.as_str(),
            "array_above_max_length" | "invalid_value" | "invalid_request_error"
        ) && (message.contains("reasoning") || message.contains("encrypted_content")))
}

fn interrupted_tool_results(history: &[Value]) -> Vec<Value> {
    let turn = &history[history
        .iter()
        .rposition(|item| item["role"] == "user")
        .unwrap_or(0)..];
    extract_function_calls(turn)
        .into_iter()
        .filter(|call| {
            !turn.iter().any(|item| {
                item["type"] == "function_call_output" && item["call_id"] == call.call_id
            })
        })
        .map(|call| json!({
            "type": "function_call_output",
            "call_id": call.call_id,
            "output": "A sessão foi interrompida antes de registrar o resultado desta ferramenta. Confira o estado dos arquivos antes de repetir a ação.",
        }))
        .collect()
}

/// Extrai as chamadas de ferramenta (itens `function_call`) dos itens de saída.
pub fn extract_function_calls(output: &[Value]) -> Vec<ToolCall> {
    let mut calls = Vec::new();
    for item in output {
        if item.get("type").and_then(Value::as_str) != Some("function_call") {
            continue;
        }
        let call_id = item
            .get("call_id")
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let arguments = item
            .get("arguments")
            .and_then(Value::as_str)
            .unwrap_or("{}")
            .to_string();
        if !name.is_empty() {
            calls.push(ToolCall {
                call_id,
                name,
                arguments,
            });
        }
    }
    calls
}

/// Cliente simulado para testes: devolve respostas roteirizadas e registra as requisições.
pub struct ScriptedClient {
    responses: std::sync::Mutex<VecDeque<Result<Completion, ClientError>>>,
    requests: std::sync::Mutex<Vec<ResponsesRequest>>,
}

impl ScriptedClient {
    pub fn new(responses: Vec<Result<Completion, ClientError>>) -> Self {
        Self {
            responses: std::sync::Mutex::new(responses.into()),
            requests: std::sync::Mutex::new(Vec::new()),
        }
    }

    pub fn requests(&self) -> Vec<ResponsesRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl LlmClient for ScriptedClient {
    fn stream_response(
        &self,
        request: &ResponsesRequest,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
    ) -> Result<Completion, ClientError> {
        self.requests.lock().unwrap().push(request.clone());
        let next = self.responses.lock().unwrap().pop_front();
        match next {
            Some(Ok(completion)) => {
                if !completion.text.is_empty() {
                    on_event(StreamEvent::TextDelta(&completion.text));
                }
                Ok(completion)
            }
            Some(Err(err)) => Err(err),
            None => Err(ClientError::Protocol(
                "ScriptedClient sem respostas restantes".to_string(),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::ToolOutcome;

    fn message_completion(text: &str, input: u64, output: u64) -> Completion {
        Completion {
            output: vec![json!({
                "type": "message",
                "id": "msg_1",
                "role": "assistant",
                "content": [{"type": "output_text", "text": text}]
            })],
            text: text.to_string(),
            usage: TokenUsage {
                input_tokens: input,
                cached_tokens: 0,
                output_tokens: output,
                reasoning_tokens: 0,
            },
            incomplete: false,
            response_id: Some("resp".to_string()),
        }
    }

    fn call_completion(calls: Vec<(&str, &str, &str)>, with_reasoning: bool) -> Completion {
        let mut output = Vec::new();
        if with_reasoning {
            output.push(json!({
                "type": "reasoning",
                "id": "rs_1",
                "content": [],
                "encrypted_content": "criptografado",
                "summary": []
            }));
        }
        for (call_id, name, arguments) in calls {
            output.push(json!({
                "type": "function_call",
                "id": format!("fc_{call_id}"),
                "call_id": call_id,
                "name": name,
                "arguments": arguments,
                "status": "completed"
            }));
        }
        Completion {
            output,
            text: String::new(),
            usage: TokenUsage {
                input_tokens: 100,
                cached_tokens: 0,
                output_tokens: 50,
                reasoning_tokens: 40,
            },
            incomplete: false,
            response_id: Some("resp_call".to_string()),
        }
    }

    fn agent_config(cwd: &std::path::Path) -> AgentConfig {
        AgentConfig {
            model: "S5".to_string(),
            reasoning_effort: None,
            max_output_tokens: None,
            show_reasoning: false,
            auto_approve: false,
            cwd: cwd.to_path_buf(),
            shell_timeout: Duration::from_secs(30),
            instructions: build_instructions(cwd, &[]),
            max_iterations: 10,
            compact_threshold_percent: crate::config::DEFAULT_COMPACT_THRESHOLD_PERCENT,
        }
    }

    #[derive(Default)]
    struct TestUi {
        can_prompt: bool,
        text: String,
        reasoning: String,
        tool_calls: Vec<String>,
        tool_results: Vec<(String, bool, String)>,
        approvals: VecDeque<ApprovalDecision>,
        approval_requests: Vec<(String, String, String)>,
        usage_events: Vec<(TokenUsage, f64, bool)>,
        request_starts: usize,
        step_ends: usize,
        incomplete: usize,
        notices: Vec<String>,
        cancel: CancelToken,
        cancel_after_step: bool,
        cancel_after_tool: bool,
    }

    impl TestUi {
        fn new(can_prompt: bool) -> Self {
            Self {
                can_prompt,
                ..Default::default()
            }
        }
    }

    impl Ui for TestUi {
        fn can_prompt(&self) -> bool {
            self.can_prompt
        }
        fn on_request_start(&mut self) -> CancelToken {
            self.request_starts += 1;
            self.cancel.clone()
        }
        fn on_text_delta(&mut self, text: &str) {
            self.text.push_str(text);
        }
        fn on_reasoning_delta(&mut self, text: &str) {
            self.reasoning.push_str(text);
        }
        fn on_step_end(&mut self) {
            self.step_ends += 1;
            if self.cancel_after_step {
                self.cancel.cancel();
            }
        }
        fn on_tool_call(&mut self, description: &str) {
            self.tool_calls.push(description.to_string());
        }
        fn on_tool_result(&mut self, name: &str, outcome: &ToolOutcome) {
            self.tool_results
                .push((name.to_string(), outcome.success, outcome.content.clone()));
            if self.cancel_after_tool {
                self.cancel.cancel();
            }
        }
        fn approve(&mut self, name: &str, description: &str, preview: &str) -> ApprovalDecision {
            self.approval_requests.push((
                name.to_string(),
                description.to_string(),
                preview.to_string(),
            ));
            self.approvals.pop_front().unwrap_or(ApprovalDecision::Deny)
        }
        fn on_usage(&mut self, usage: &TokenUsage, session: &SessionStats) {
            self.usage_events
                .push((*usage, session.cost_brl, session.cost_known));
        }
        fn on_incomplete(&mut self) {
            self.incomplete += 1;
        }
        fn on_notice(&mut self, message: &str) {
            self.notices.push(message.into());
        }
    }

    #[derive(Clone)]
    struct SharedScript(std::sync::Arc<ScriptedClient>);

    impl SharedScript {
        fn new(responses: Vec<Result<Completion, ClientError>>) -> Self {
            Self(std::sync::Arc::new(ScriptedClient::new(responses)))
        }
    }

    impl LlmClient for SharedScript {
        fn stream_response(
            &self,
            request: &ResponsesRequest,
            events: &mut dyn FnMut(StreamEvent<'_>),
        ) -> Result<Completion, ClientError> {
            self.0.stream_response(request, events)
        }
    }

    #[test]
    fn compactacao_no_limiar_mantem_turnos_recentes_e_soma_o_custo() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = agent_config(dir.path());
        cfg.model = "S5-nano".into();
        cfg.compact_threshold_percent = 1;
        let client = SharedScript::new(vec![
            Ok(message_completion("resposta antiga", 8, 2)),
            Ok(message_completion("resposta recente 1", 8, 2)),
            Ok(message_completion("resposta recente 2", 2_560, 2)),
            Ok(message_completion("Resumo antigo", 100, 10)),
            Ok(message_completion("Resposta à tarefa atual", 200, 20)),
        ]);
        let mut agent = Agent::new(Box::new(client.clone()), cfg);
        let mut ui = TestUi::default();
        for prompt in ["tarefa antiga", "tarefa recente 1", "tarefa recente 2"] {
            agent.run_turn(prompt, &mut ui).unwrap();
        }
        assert!(ui.notices.is_empty());
        let recent = agent.history()[2..].to_vec();
        let result = agent.run_turn("tarefa atual", &mut ui).unwrap();
        assert_eq!(ui.notices.len(), 1);
        assert_eq!(result.usage.input_tokens, 300);
        assert_eq!(result.usage.output_tokens, 30);
        let requests = client.0.requests();
        let summary = &requests[3];
        assert_eq!(summary.model, "S5-nano");
        assert!(summary.tools.is_empty());
        assert!(!summary.store);
        let summary_input = summary.input[0]["content"].as_str().unwrap();
        assert!(
            summary_input.contains("tarefa antiga") && !summary_input.contains("tarefa recente")
        );
        let next = &requests[4].input;
        assert!(
            next[0]["content"]
                .as_str()
                .unwrap()
                .contains("Resumo antigo")
        );
        assert_eq!(&next[1..5], recent.as_slice());
        assert_eq!(next[5]["content"], "tarefa atual");
        assert_eq!(agent.stats.requests, 5);
        assert!((agent.stats.cost_brl - 0.0003092).abs() < 1e-12);
    }

    #[test]
    fn resumo_que_nao_cabe_desliga_a_compactacao_automatica_da_sessao() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = agent_config(dir.path());
        cfg.model = "sabia-4".into(); // janela de 128K
        cfg.compact_threshold_percent = 1;
        let client = SharedScript::new(vec![
            Ok(message_completion("resposta 1", 100, 2)),
            Ok(message_completion("resposta 2", 100, 2)),
        ]);
        let mut agent = Agent::new(Box::new(client.clone()), cfg);
        let mut ui = TestUi::default();
        // Histórico estimado acima da janela: o pedido de resumo não cabe.
        let bloco = "x".repeat(60_000);
        for i in 0..10 {
            agent
                .history
                .push(json!({"role":"user","content":format!("{bloco} {i}")}));
        }
        agent.run_turn("tarefa atual", &mut ui).unwrap();
        assert!(
            ui.notices
                .iter()
                .any(|n| n.contains("compactação automática está desligada")),
            "{:?}",
            ui.notices
        );
        // Nenhum pedido de resumo foi enviado; a requisição normal seguiu.
        let requests = client.0.requests();
        assert_eq!(requests.len(), 1);
        assert!(!requests[0].tools.is_empty());
        // No turno seguinte, sem nova tentativa nem aviso repetido.
        agent.run_turn("tarefa atual 2", &mut ui).unwrap();
        assert_eq!(ui.notices.len(), 1);
        assert_eq!(client.0.requests().len(), 2);
    }

    #[test]
    fn compactacao_manual_grava_resumo_mas_preserva_conversa_para_a_tela() {
        let dir = tempfile::tempdir().unwrap();
        let store = || SessionStore::new(dir.path().join("sessoes"), dir.path(), None).unwrap();
        let client = SharedScript::new(vec![
            Ok(message_completion("um", 1, 1)),
            Ok(message_completion("dois", 1, 1)),
            Ok(message_completion("três", 1, 1)),
            Ok(message_completion("Arquitetura: três camadas", 25, 10)),
        ]);
        let mut agent = Agent::new(Box::new(client.clone()), agent_config(dir.path()));
        agent.set_session_store(store());
        let mut ui = TestUi::default();
        assert!(!agent.compact("", &mut ui).unwrap());
        for prompt in ["esboço da arquitetura", "arquivo aberto", "decisão recente"] {
            agent.run_turn(prompt, &mut ui).unwrap();
        }
        let transcript = agent.history().to_vec();
        assert!(agent.compact("foque na arquitetura", &mut ui).unwrap());
        assert!(!agent.compact("", &mut ui).unwrap());
        let requests = client.0.requests();
        assert!(
            requests[3].input[0]["content"]
                .as_str()
                .unwrap()
                .contains("foque na arquitetura")
        );
        assert_eq!(&agent.history()[1..], &transcript[2..]);
        let compacted = agent.history().to_vec();
        let cost = agent.stats.cost_brl;
        drop(agent);

        let mut reopened = Agent::new(
            Box::new(ScriptedClient::new(vec![])),
            agent_config(dir.path()),
        );
        reopened.set_session_store(store());
        reopened
            .resume(&reopened.saved_sessions().unwrap()[0], false)
            .unwrap();
        assert_eq!(reopened.history(), compacted);
        assert_eq!(reopened.restored_history(), transcript);
        assert_eq!(reopened.stats.requests, 4);
        assert!((reopened.stats.cost_brl - cost).abs() < 1e-12);
    }

    #[test]
    fn compactacao_incompleta_nao_substitui_historico_mas_contabiliza_uso() {
        let dir = tempfile::tempdir().unwrap();
        let mut incomplete = message_completion("Resumo cortado", 20, 4);
        incomplete.incomplete = true;
        let mut agent = Agent::new(
            Box::new(ScriptedClient::new(vec![Ok(incomplete)])),
            agent_config(dir.path()),
        );
        agent.history = ["antiga", "recente", "mais recente"]
            .map(|prompt| json!({"role": "user", "content": prompt}))
            .into();
        let original = agent.history().to_vec();
        assert!(matches!(
            agent.compact("", &mut TestUi::default()),
            Err(AgentError::InvalidSummary)
        ));
        assert_eq!(agent.history(), original);
        assert_eq!(agent.stats.usage.input_tokens, 20);
    }

    #[test]
    fn sessao_retomada_reenvia_sem_raciocinio_recusado() {
        let dir = tempfile::tempdir().unwrap();
        let store = || SessionStore::new(dir.path().join("sessoes"), dir.path(), None).unwrap();
        let encrypted = json!({"type":"reasoning","encrypted_content":"blob","content":[]});
        let mut initial = message_completion("Guardado.", 3, 5);
        initial.output.insert(0, encrypted.clone());
        let mut agent = Agent::new(
            Box::new(ScriptedClient::new(vec![Ok(initial)])),
            agent_config(dir.path()),
        );
        agent.set_session_store(store());
        agent
            .run_turn("Lembre da cor azul.", &mut TestUi::default())
            .unwrap();
        drop(agent);

        let rejection = ClientError::InvalidRequest {
            status: 400,
            code: Some("invalid_encrypted_content".into()),
            message: "Não foi possível abrir o raciocínio".into(),
        };
        let mut final_turn = message_completion("Azul.", 9, 2);
        let new_reasoning =
            json!({"type":"reasoning","encrypted_content":"novo-blob","content":[]});
        final_turn.output.insert(0, new_reasoning.clone());
        #[derive(Clone)]
        struct Shared(std::sync::Arc<ScriptedClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                request: &ResponsesRequest,
                events: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(request, events)
            }
        }
        let client = Shared(std::sync::Arc::new(ScriptedClient::new(vec![
            Err(rejection),
            Ok(final_turn),
        ])));
        let mut resumed = Agent::new(Box::new(client.clone()), agent_config(dir.path()));
        resumed.set_session_store(store());
        resumed
            .resume(&resumed.saved_sessions().unwrap()[0], false)
            .unwrap();
        let mut ui = TestUi::default();
        let result = resumed.run_turn("Qual era a cor?", &mut ui).unwrap();
        assert_eq!(result.text, "Azul.");
        assert_eq!(ui.notices.len(), 1);
        assert!(ui.notices[0].contains("Reenviando"));
        let requests = client.0.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].input[1], encrypted);
        assert_eq!(
            requests[1].input,
            vec![
                requests[0].input[0].clone(),
                requests[0].input[2].clone(),
                requests[0].input[3].clone()
            ]
        );
        assert_eq!(resumed.stats().requests, 2);
        drop(resumed);

        let store = store();
        let saved = store.open(&store.list().unwrap()[0]).unwrap();
        assert!(!saved.history.contains(&encrypted));
        assert!(saved.history.contains(&new_reasoning));
    }

    #[test]
    fn sessao_retomada_completa_o_historico_sem_reexecutar_ferramentas() {
        let dir = tempfile::tempdir().unwrap();
        let store = || SessionStore::new(dir.path().join("sessoes"), dir.path(), None).unwrap();
        let make_agent = || {
            let mut agent = Agent::new(
                Box::new(ScriptedClient::new(vec![])),
                agent_config(dir.path()),
            );
            agent.set_session_store(store());
            agent
        };
        let mut agent = make_agent();
        agent.append_history(
            vec![json!({"role":"user","content":"Crie um arquivo"})],
            false,
            &mut TestUi::new(false),
        );
        let completion = call_completion(
            vec![
                (
                    "c1",
                    "write",
                    r#"{"path":"nao-repetir.txt","content":"oi"}"#,
                ),
                ("c2", "read", "{}"),
            ],
            true,
        );
        agent.stats.requests = 1;
        agent.stats.cost_brl = 0.000175;
        agent.append_history(completion.output, true, &mut TestUi::new(false));
        agent.append_history(
            vec![json!({"type":"function_call_output","call_id":"c2","output":"ok"})],
            false,
            &mut TestUi::new(false),
        );
        drop(agent);

        let mut resumed = make_agent();
        resumed
            .resume(&resumed.saved_sessions().unwrap()[0], false)
            .unwrap();
        let input = resumed.build_request().input;
        assert_eq!(input.len(), 6);
        assert_eq!(input[1]["encrypted_content"], "criptografado");
        assert_eq!(input[4]["call_id"], "c2");
        assert_eq!(input[5]["call_id"], "c1");
        assert!(
            input[5]["output"]
                .as_str()
                .unwrap()
                .contains("interrompida")
        );
        assert!(!dir.path().join("nao-repetir.txt").exists());
        assert_eq!(resumed.stats().requests, 1);
        assert!((resumed.stats().cost_brl - 0.000175).abs() < 1e-10);

        resumed.reset();
        assert!(resumed.history().is_empty());
        assert_eq!(resumed.stats().requests, 0);
        let stored = store();
        let saved = stored.open(&stored.list().unwrap()[0]).unwrap();
        assert_eq!(saved.history, input);
    }

    #[test]
    fn falha_de_gravacao_nao_perde_resposta_nem_trava_o_diario() {
        let dir = tempfile::tempdir().unwrap();
        let store = || SessionStore::new(dir.path().join("sessoes"), dir.path(), None).unwrap();
        let client = ScriptedClient::new(vec![
            Ok(message_completion("Primeira.", 5, 2)),
            Ok(message_completion("Segunda.", 8, 3)),
            Ok(message_completion("Terceira.", 11, 4)),
        ]);
        let mut agent = Agent::new(Box::new(client), agent_config(dir.path()));
        agent.set_session_store(store());
        let mut ui = TestUi::default();
        agent.run_turn("Primeira pergunta", &mut ui).unwrap();
        assert_eq!(ui.notices.len(), 0);

        // Disco indisponível: a resposta segue na memória e o usuário é avisado uma vez.
        agent.journal.as_mut().unwrap().sabotage();
        agent.run_turn("Segunda pergunta", &mut ui).unwrap();
        assert_eq!(agent.history().len(), 4);
        assert!(
            agent.history()[3]["content"][0]["text"] == "Segunda.",
            "{:?}",
            agent.history()[3]
        );
        assert_eq!(ui.notices.len(), 1);
        assert!(
            ui.notices[0].contains("não está sendo salva"),
            "{:?}",
            ui.notices
        );

        // Reparo: a gravação volta e o arquivo abre de forma consistente.
        agent.journal.as_mut().unwrap().repair();
        agent.run_turn("Terceira pergunta", &mut ui).unwrap();
        assert_eq!(agent.history().len(), 6);
        assert_eq!(ui.notices.len(), 1);
        drop(agent);

        let saved = store().open(&store().list().unwrap()[0]).unwrap();
        assert_eq!(saved.history.len(), 4);
        assert_eq!(saved.history[1]["content"][0]["text"], "Primeira.");
        assert_eq!(saved.history[3]["content"][0]["text"], "Terceira.");
    }

    #[test]
    fn esc_grava_truncamento_so_depois_de_truncar_a_memoria() {
        let dir = tempfile::tempdir().unwrap();
        let store = || SessionStore::new(dir.path().join("sessoes"), dir.path(), None).unwrap();
        let mut agent = Agent::new(
            Box::new(ScriptedClient::new(vec![Err(ClientError::Cancelled)])),
            agent_config(dir.path()),
        );
        agent.set_session_store(store());
        let mut ui = TestUi::default();
        let result = agent.run_turn("Pergunta cancelada", &mut ui);
        assert!(matches!(result, Err(AgentError::Cancelled)), "{result:?}");
        assert!(agent.history().is_empty());
        drop(agent);

        let saved = store().open(&store().list().unwrap()[0]).unwrap();
        assert!(saved.history.is_empty());
    }

    #[test]
    fn recusa_de_raciocinio_salvo_exige_erro_explicito_de_requisicao() {
        let valida = |status, code: Option<&str>| ClientError::InvalidRequest {
            status,
            code: code.map(str::to_string),
            message: "o raciocínio salvo (reasoning) não pôde ser aberto".into(),
        };
        assert!(rejected_saved_reasoning(&valida(
            400,
            Some("invalid_encrypted_content")
        )));
        assert!(rejected_saved_reasoning(&valida(
            422,
            Some("invalid_value")
        )));
        assert!(!rejected_saved_reasoning(&valida(
            500,
            Some("invalid_value")
        )));
        assert!(!rejected_saved_reasoning(&valida(400, None)));
        // Falha genérica de API não autoriza apagar o histórico.
        assert!(!rejected_saved_reasoning(&ClientError::Api {
            code: None,
            message: "modelo recusou o reasoning salvo".into(),
        }));
    }

    #[test]
    fn esc_descarta_ferramentas_pendentes_mesmo_em_modo_auto() {
        for cancel_after_step in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let completion = call_completion(
                vec![
                    (
                        "call_1",
                        "write",
                        r#"{"path":"primeiro.txt","content":"1"}"#,
                    ),
                    ("call_2", "write", r#"{"path":"segundo.txt","content":"2"}"#),
                ],
                false,
            );
            let mut config = agent_config(dir.path());
            config.auto_approve = true;
            let client = ScriptedClient::new(vec![Ok(completion)]);
            let mut agent = Agent::new(Box::new(client), config);
            // on_step_end ocorre depois do Done e antes de o agente despachar ferramentas.
            let mut ui = TestUi {
                cancel_after_step,
                cancel_after_tool: !cancel_after_step,
                ..Default::default()
            };
            let result = agent.run_turn("grave dois arquivos", &mut ui);

            assert_eq!(dir.path().join("primeiro.txt").exists(), !cancel_after_step);
            assert!(!dir.path().join("segundo.txt").exists());
            assert!(matches!(result, Err(AgentError::Cancelled)), "{result:?}");
            assert_eq!(ui.tool_calls.len(), usize::from(!cancel_after_step));
            assert_eq!(ui.request_starts, 1);
            assert!(agent.history().is_empty());
            assert_eq!(agent.stats().requests, 1);
            assert_eq!(agent.stats().usage.input_tokens, 100);
            assert!(agent.stats().cost_known);
        }
    }

    #[test]
    fn esc_no_done_sem_ferramentas_preserva_resposta_final() {
        let dir = tempfile::tempdir().unwrap();
        let completion = message_completion("Pronto.", 100, 50);
        let mut agent = Agent::new(
            Box::new(ScriptedClient::new(vec![Ok(completion)])),
            agent_config(dir.path()),
        );
        let mut ui = TestUi {
            cancel_after_step: true,
            ..Default::default()
        };
        let result = agent.run_turn("responda", &mut ui).unwrap();
        assert_eq!(result.text, "Pronto.");
        assert_eq!(result.usage.input_tokens, 100);
        assert_eq!(agent.history().len(), 2);
    }

    #[test]
    fn turno_simples_de_texto_atualiza_historico_e_estatisticas() {
        let dir = tempfile::tempdir().unwrap();
        let client = std::sync::Arc::new(ScriptedClient::new(vec![Ok(message_completion(
            "Olá!", 1_000_000, 1_000_000,
        ))]));
        struct Shared(std::sync::Arc<ScriptedClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(r, ev)
            }
        }
        let mut agent = Agent::new(Box::new(Shared(client.clone())), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        let result = agent.run_turn("Diga oi", &mut ui).unwrap();
        assert_eq!(result.text, "Olá!");
        assert_eq!(result.iterations, 1);
        assert_eq!(ui.text, "Olá!");
        assert_eq!(ui.request_starts, 1);
        assert_eq!(ui.step_ends, 1);

        let requests = client.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].model, "S5");
        assert!(requests[0].stream);
        assert!(!requests[0].store);
        assert_eq!(requests[0].include, vec!["reasoning.encrypted_content"]);
        assert_eq!(requests[0].tools.len(), 6);
        assert_eq!(requests[0].reasoning, None); // padrão do servidor: xhigh
        assert_eq!(requests[0].input.len(), 1);
        assert_eq!(requests[0].input[0]["role"], "user");
        assert_eq!(requests[0].input[0]["content"], "Diga oi");

        assert_eq!(agent.history().len(), 2);
        assert_eq!(agent.history()[1]["type"], "message");

        // S5: R$ 0,50/1M entrada + R$ 2,50/1M saída
        let stats = agent.stats();
        assert_eq!(stats.requests, 1);
        assert_eq!(stats.usage.input_tokens, 1_000_000);
        assert!((stats.cost_brl - 3.0).abs() < 1e-9);
        assert!(stats.cost_known);
        assert_eq!(ui.usage_events.len(), 1);
    }

    #[test]
    fn loop_executa_read_e_devolve_reasoning_e_resultado_ao_modelo() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("nota.txt"), "olá mundo\n").unwrap();
        let client = ScriptedClient::new(vec![
            Ok(call_completion(
                vec![("call_1", "read", r#"{"path":"nota.txt"}"#)],
                true,
            )),
            Ok(message_completion("O arquivo diz olá mundo.", 200, 20)),
        ]);
        let mut agent = Agent::new(Box::new(client), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        let result = agent.run_turn("Leia nota.txt", &mut ui).unwrap();

        assert_eq!(result.text, "O arquivo diz olá mundo.");
        assert_eq!(result.iterations, 2);
        assert_eq!(ui.tool_calls, vec!["read nota.txt"]);
        assert!(ui.approval_requests.is_empty(), "read não pede confirmação");
        assert_eq!(ui.tool_results[0].0, "read");
        assert!(ui.tool_results[0].1);
        assert!(ui.tool_results[0].2.contains("olá mundo"));

        // histórico: user, reasoning, function_call, function_call_output, message
        let history = agent.history().to_vec();
        assert_eq!(history.len(), 5);
        assert_eq!(history[1]["type"], "reasoning");
        assert_eq!(history[1]["encrypted_content"], "criptografado");
        assert_eq!(history[2]["type"], "function_call");
        assert_eq!(history[3]["type"], "function_call_output");
        assert_eq!(history[3]["call_id"], "call_1");
        assert!(history[3]["output"].as_str().unwrap().contains("olá mundo"));
        assert_eq!(history[4]["type"], "message");

        // segunda requisição leva o histórico completo, incluindo o item reasoning
        let requests = {
            // o agente consumiu o client, então reconstruímos a checagem via histórico
            history
        };
        assert!(requests.iter().any(|i| i["type"] == "reasoning"));
        assert_eq!(agent.stats().requests, 2);
        assert_eq!(agent.stats().usage.input_tokens, 300);
    }

    #[test]
    fn segunda_requisicao_inclui_reasoning_e_saida_da_ferramenta() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "conteúdo\n").unwrap();
        let responses = vec![
            Ok(call_completion(
                vec![("call_1", "read", r#"{"path":"a.txt"}"#)],
                true,
            )),
            Ok(message_completion("pronto", 200, 20)),
        ];
        let client = std::sync::Arc::new(ScriptedClient::new(responses));
        struct Shared(std::sync::Arc<ScriptedClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(r, ev)
            }
        }
        let mut agent = Agent::new(Box::new(Shared(client.clone())), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        agent.run_turn("leia", &mut ui).unwrap();
        let requests = client.requests();
        assert_eq!(requests.len(), 2);
        let second_input = &requests[1].input;
        let kinds: Vec<&str> = second_input
            .iter()
            .map(|i| i["type"].as_str().unwrap_or("user_message"))
            .collect();
        assert_eq!(
            kinds,
            vec![
                "user_message",
                "reasoning",
                "function_call",
                "function_call_output"
            ]
        );
        assert_eq!(second_input[3]["call_id"], "call_1");
        assert!(
            second_input[3]["output"]
                .as_str()
                .unwrap()
                .contains("conteúdo")
        );
    }

    #[test]
    fn write_pede_confirmacao_e_cria_arquivo_quando_permitido() {
        let dir = tempfile::tempdir().unwrap();
        let client = ScriptedClient::new(vec![
            Ok(call_completion(
                vec![(
                    "call_w",
                    "write",
                    r#"{"path":"novo.txt","content":"abc\n"}"#,
                )],
                false,
            )),
            Ok(message_completion("Criei novo.txt.", 150, 10)),
        ]);
        let mut agent = Agent::new(Box::new(client), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        ui.approvals.push_back(ApprovalDecision::Allow);
        let result = agent.run_turn("Crie novo.txt", &mut ui).unwrap();
        assert_eq!(result.text, "Criei novo.txt.");
        assert_eq!(ui.approval_requests.len(), 1);
        assert_eq!(ui.approval_requests[0].0, "write");
        assert_eq!(ui.approval_requests[0].1, "write novo.txt");
        assert!(ui.approval_requests[0].2.contains("+ abc"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("novo.txt")).unwrap(),
            "abc\n"
        );
        assert!(ui.tool_results[0].1);
    }

    #[test]
    fn negacao_nao_executa_e_devolve_erro_ao_modelo() {
        let dir = tempfile::tempdir().unwrap();
        let responses = vec![
            Ok(call_completion(
                vec![(
                    "call_w",
                    "write",
                    r#"{"path":"bloqueado.txt","content":"x"}"#,
                )],
                false,
            )),
            Ok(message_completion("Tudo bem, não criei.", 150, 10)),
        ];
        let client = std::sync::Arc::new(ScriptedClient::new(responses));
        struct Shared(std::sync::Arc<ScriptedClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(r, ev)
            }
        }
        let mut agent = Agent::new(Box::new(Shared(client.clone())), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        ui.approvals.push_back(ApprovalDecision::Deny);
        let result = agent.run_turn("Crie bloqueado.txt", &mut ui).unwrap();
        assert_eq!(result.text, "Tudo bem, não criei.");
        assert!(!dir.path().join("bloqueado.txt").exists());
        assert!(!ui.tool_results[0].1);
        assert!(ui.tool_results[0].2.contains("negada"));
        let requests = client.requests();
        let output = requests[1]
            .input
            .iter()
            .find(|i| i["type"] == "function_call_output")
            .unwrap();
        assert!(output["output"].as_str().unwrap().contains("negada"));
    }

    #[test]
    fn sempre_permitir_libera_as_demais_acoes_da_sessao() {
        let dir = tempfile::tempdir().unwrap();
        let client = ScriptedClient::new(vec![
            Ok(call_completion(
                vec![("c1", "write", r#"{"path":"a.txt","content":"1"}"#)],
                false,
            )),
            Ok(call_completion(
                vec![("c2", "write", r#"{"path":"b.txt","content":"2"}"#)],
                false,
            )),
            Ok(message_completion("feito", 300, 30)),
        ]);
        let mut agent = Agent::new(Box::new(client), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        ui.approvals.push_back(ApprovalDecision::AlwaysAllow);
        agent.run_turn("crie dois", &mut ui).unwrap();
        assert_eq!(ui.approval_requests.len(), 1);
        assert!(agent.auto_approve());
        assert!(dir.path().join("a.txt").exists());
        assert!(dir.path().join("b.txt").exists());
    }

    #[test]
    fn modo_auto_nao_pede_confirmacao() {
        let dir = tempfile::tempdir().unwrap();
        let client = ScriptedClient::new(vec![
            Ok(call_completion(
                vec![("c1", "shell", r#"{"command":"echo auto-ok"}"#)],
                false,
            )),
            Ok(message_completion("rodou", 100, 10)),
        ]);
        let mut cfg = agent_config(dir.path());
        cfg.auto_approve = true;
        let mut agent = Agent::new(Box::new(client), cfg);
        let mut ui = TestUi::new(false);
        agent.run_turn("rode", &mut ui).unwrap();
        assert!(ui.approval_requests.is_empty());
        assert!(ui.tool_results[0].1);
        assert!(ui.tool_results[0].2.contains("auto-ok"));
    }

    #[test]
    fn sem_terminal_interativo_bloqueia_mutantes_mas_deixa_ler() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "oi\n").unwrap();
        let client = ScriptedClient::new(vec![
            Ok(call_completion(
                vec![
                    ("c1", "write", r#"{"path":"x.txt","content":"x"}"#),
                    ("c2", "read", r#"{"path":"a.txt"}"#),
                ],
                false,
            )),
            Ok(message_completion("ok", 100, 10)),
        ]);
        let mut agent = Agent::new(Box::new(client), agent_config(dir.path()));
        let mut ui = TestUi::new(false);
        agent.run_turn("faça", &mut ui).unwrap();
        assert!(ui.approval_requests.is_empty());
        assert!(!dir.path().join("x.txt").exists());
        assert!(!ui.tool_results[0].1);
        assert!(ui.tool_results[0].2.contains("--auto"));
        assert!(ui.tool_results[1].1);
    }

    #[test]
    fn show_reasoning_e_effort_montam_parametro_reasoning() {
        let dir = tempfile::tempdir().unwrap();
        let make = |model: &str, effort: Option<ReasoningEffort>, show: bool| {
            let mut cfg = agent_config(dir.path());
            cfg.model = model.to_string();
            cfg.reasoning_effort = effort;
            cfg.show_reasoning = show;
            let agent = Agent::new(Box::new(ScriptedClient::new(vec![])), cfg);
            (agent.build_request().reasoning, agent.effective_effort())
        };
        // S5 sem opções: omite reasoning (servidor usa xhigh)
        let (r, eff) = make("S5", None, false);
        assert_eq!(r, None);
        assert_eq!(eff, Some(ReasoningEffort::Xhigh));
        // S5 com show_reasoning: pede resumo e effort explícito xhigh
        let (r, _) = make("S5", None, true);
        assert_eq!(
            r,
            Some(ReasoningOptions {
                effort: "xhigh".to_string(),
                summary: Some("auto".to_string())
            })
        );
        // S5 com effort e show_reasoning
        let (r, _) = make("S5", Some(ReasoningEffort::Low), true);
        assert_eq!(
            r,
            Some(ReasoningOptions {
                effort: "low".to_string(),
                summary: Some("auto".to_string())
            })
        );
        // S5-nano com effort explícito
        let (r, eff) = make("S5-nano", Some(ReasoningEffort::Medium), false);
        assert_eq!(
            r,
            Some(ReasoningOptions {
                effort: "medium".to_string(),
                summary: None
            })
        );
        assert_eq!(eff, Some(ReasoningEffort::Medium));
        // sabia-4 não recebe reasoning
        let (r, eff) = make("sabia-4", Some(ReasoningEffort::High), true);
        assert_eq!(r, None);
        assert_eq!(eff, None);
    }

    #[test]
    fn erro_do_cliente_interrompe_o_turno() {
        let dir = tempfile::tempdir().unwrap();
        let client = ScriptedClient::new(vec![Err(ClientError::Unauthorized {
            message: "bad key".to_string(),
        })]);
        let mut agent = Agent::new(Box::new(client), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        let err = agent.run_turn("oi", &mut ui).unwrap_err();
        assert!(matches!(
            err,
            AgentError::Client(ClientError::Unauthorized { .. })
        ));
        assert!(err.to_string().contains("401"));
        assert_eq!(agent.stats().requests, 0);
    }

    #[test]
    fn limite_de_iteracoes_evita_laco_infinito() {
        let dir = tempfile::tempdir().unwrap();
        let loop_call = || {
            Ok(call_completion(
                vec![("c", "list", r#"{"path":"."}"#)],
                false,
            ))
        };
        let client = ScriptedClient::new(vec![loop_call(), loop_call(), loop_call()]);
        let mut cfg = agent_config(dir.path());
        cfg.max_iterations = 2;
        let mut agent = Agent::new(Box::new(client), cfg);
        let mut ui = TestUi::new(true);
        let err = agent.run_turn("liste para sempre", &mut ui).unwrap_err();
        assert!(matches!(err, AgentError::MaxIterations(2)));
        assert_eq!(ui.tool_calls.len(), 2);
    }

    #[test]
    fn argumentos_json_invalidos_viram_resultado_de_erro() {
        let dir = tempfile::tempdir().unwrap();
        let responses = vec![
            Ok(call_completion(
                vec![("c1", "read", "{isso não é json")],
                false,
            )),
            Ok(message_completion("desculpe", 100, 10)),
        ];
        let client = std::sync::Arc::new(ScriptedClient::new(responses));
        struct Shared(std::sync::Arc<ScriptedClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(r, ev)
            }
        }
        let mut agent = Agent::new(Box::new(Shared(client.clone())), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        let result = agent.run_turn("leia", &mut ui).unwrap();
        assert_eq!(result.text, "desculpe");
        assert!(!ui.tool_results[0].1);
        assert!(ui.tool_results[0].2.contains("JSON inválidos"));
        let requests = client.requests();
        let output = requests[1]
            .input
            .iter()
            .find(|i| i["type"] == "function_call_output")
            .unwrap();
        assert!(
            output["output"]
                .as_str()
                .unwrap()
                .contains("JSON inválidos")
        );
    }

    #[test]
    fn varias_chamadas_na_mesma_resposta_geram_saidas_na_ordem() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "A\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "B\n").unwrap();
        let responses = vec![
            Ok(call_completion(
                vec![
                    ("c1", "read", r#"{"path":"a.txt"}"#),
                    ("c2", "read", r#"{"path":"b.txt"}"#),
                ],
                false,
            )),
            Ok(message_completion("li os dois", 100, 10)),
        ];
        let client = std::sync::Arc::new(ScriptedClient::new(responses));
        struct Shared(std::sync::Arc<ScriptedClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(r, ev)
            }
        }
        let mut agent = Agent::new(Box::new(Shared(client.clone())), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        agent.run_turn("leia os dois", &mut ui).unwrap();
        let requests = client.requests();
        let outputs: Vec<&Value> = requests[1]
            .input
            .iter()
            .filter(|i| i["type"] == "function_call_output")
            .collect();
        assert_eq!(outputs.len(), 2);
        assert_eq!(outputs[0]["call_id"], "c1");
        assert!(outputs[0]["output"].as_str().unwrap().contains("1| A"));
        assert_eq!(outputs[1]["call_id"], "c2");
        assert!(outputs[1]["output"].as_str().unwrap().contains("1| B"));
    }

    #[test]
    fn from_config_le_agents_md_e_inclui_nas_instrucoes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("AGENTS.md"), "Sempre rode cargo test.").unwrap();
        let cfg = crate::config::resolve(Default::default(), &|_| None).unwrap();
        let agent_cfg = AgentConfig::from_config(&cfg, dir.path().to_path_buf());
        assert!(agent_cfg.instructions.contains("Sempre rode cargo test."));
        assert_eq!(agent_cfg.model, "S5");
    }

    #[test]
    fn set_model_reset_e_custo_parcial() {
        let dir = tempfile::tempdir().unwrap();
        let client = ScriptedClient::new(vec![Ok(message_completion("ok", 1000, 100))]);
        let mut cfg = agent_config(dir.path());
        cfg.model = "modelo-sem-preco".to_string();
        let mut agent = Agent::new(Box::new(client), cfg);
        let mut ui = TestUi::new(true);
        agent.run_turn("oi", &mut ui).unwrap();
        assert!(!agent.stats().cost_known);
        assert_eq!(agent.stats().cost_brl, 0.0);

        agent.set_model("S5-nano");
        agent.set_reasoning_effort(Some(ReasoningEffort::Low));
        let req = agent.build_request();
        assert_eq!(req.model, "S5-nano");
        assert_eq!(req.reasoning.unwrap().effort, "low");

        agent.reset();
        assert!(agent.history().is_empty());
        assert_eq!(agent.stats().requests, 0);
        assert!(agent.stats().cost_known);
    }

    #[test]
    fn resposta_incompleta_avisa_a_ui() {
        let dir = tempfile::tempdir().unwrap();
        let mut completion = message_completion("texto cortado", 10, 10);
        completion.incomplete = true;
        let client = ScriptedClient::new(vec![Ok(completion)]);
        let mut agent = Agent::new(Box::new(client), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        let result = agent.run_turn("oi", &mut ui).unwrap();
        assert_eq!(ui.incomplete, 1);
        assert_eq!(result.text, "texto cortado");
    }

    /// Cria `raiz/proj` (cwd do agente) e `raiz/fora.txt` (fora do projeto).
    fn fora_do_projeto() -> (tempfile::TempDir, PathBuf, String) {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("proj");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::write(root.path().join("fora.txt"), "segredo fora do projeto\n").unwrap();
        (root, cwd, "segredo fora do projeto".to_string())
    }

    fn run_read_outside(
        cwd: &std::path::Path,
        path_arg: &str,
        can_prompt: bool,
        auto_approve: bool,
        approvals: Vec<ApprovalDecision>,
    ) -> (TestUi, Vec<(String, bool, String)>, std::path::PathBuf) {
        let args = json!({"path": path_arg}).to_string();
        let client = ScriptedClient::new(vec![
            Ok(call_completion(vec![("c1", "read", &args)], false)),
            Ok(message_completion("fim", 100, 10)),
        ]);
        let mut cfg = agent_config(cwd);
        cfg.auto_approve = auto_approve;
        let mut agent = Agent::new(Box::new(client), cfg);
        let mut ui = TestUi::new(can_prompt);
        for decision in approvals {
            ui.approvals.push_back(decision);
        }
        agent.run_turn("leia", &mut ui).unwrap();
        let results = ui.tool_results.clone();
        (ui, results, cwd.to_path_buf())
    }

    #[test]
    fn leitura_fora_do_cwd_pede_confirmacao_com_aviso_explicito() {
        let (root, cwd, segredo) = fora_do_projeto();
        let _ = root;
        // ".." relativo
        let (ui, results, _) = run_read_outside(
            &cwd,
            "../fora.txt",
            true,
            false,
            vec![ApprovalDecision::Allow],
        );
        assert_eq!(ui.approval_requests.len(), 1, "{:?}", ui.approval_requests);
        assert_eq!(ui.approval_requests[0].0, "read");
        assert!(ui.approval_requests[0].1.contains("fora.txt"));
        assert!(
            ui.approval_requests[0].2.contains("../fora.txt"),
            "prévia deve mostrar o caminho pedido: {}",
            ui.approval_requests[0].2
        );
        assert!(
            ui.approval_requests[0]
                .2
                .contains("FORA do diretório do projeto"),
            "prévia deve avisar: {}",
            ui.approval_requests[0].2
        );
        assert!(
            results[0].1,
            "após permitir, a leitura ocorre: {}",
            results[0].2
        );
        assert!(results[0].2.contains(&segredo));

        // caminho absoluto
        let abs = root.path().join("fora.txt").display().to_string();
        let (ui, results, _) =
            run_read_outside(&cwd, &abs, true, false, vec![ApprovalDecision::Deny]);
        assert_eq!(ui.approval_requests.len(), 1);
        assert!(
            ui.approval_requests[0]
                .2
                .contains("FORA do diretório do projeto"),
            "{}",
            ui.approval_requests[0].2
        );
        assert!(!results[0].1);
        assert!(results[0].2.contains("negada"), "{}", results[0].2);
        assert!(!results[0].2.contains(&segredo));
    }

    #[test]
    fn link_para_fora_do_cwd_tambem_pede_confirmacao() {
        let (root, cwd, segredo) = fora_do_projeto();
        let fora_dir = root.path().join("fora_dir");
        std::fs::create_dir_all(&fora_dir).unwrap();
        std::fs::write(fora_dir.join("alvo.txt"), "conteúdo do alvo\n").unwrap();
        let link = cwd.join("atalho");
        #[cfg(windows)]
        let created = {
            use std::os::windows::process::CommandExt;
            std::process::Command::new("cmd")
                .arg("/C")
                .raw_arg(format!(
                    "mklink /J \"{}\" \"{}\"",
                    link.display(),
                    fora_dir.display()
                ))
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&fora_dir, &link).is_ok();
        assert!(created, "não foi possível criar o link de teste");
        let _ = segredo;

        let (ui, results, _) = run_read_outside(
            &cwd,
            "atalho/alvo.txt",
            true,
            false,
            vec![ApprovalDecision::Allow],
        );
        assert_eq!(ui.approval_requests.len(), 1);
        assert!(
            ui.approval_requests[0]
                .2
                .contains("FORA do diretório do projeto"),
            "{}",
            ui.approval_requests[0].2
        );
        assert!(results[0].1, "{}", results[0].2);
        assert!(results[0].2.contains("conteúdo do alvo"));
    }

    #[test]
    fn fora_do_cwd_sem_terminal_e_sem_auto_e_bloqueado() {
        let (root, cwd, segredo) = fora_do_projeto();
        let abs = root.path().join("fora.txt").display().to_string();
        for path_arg in ["../fora.txt", abs.as_str(), ".."] {
            let (ui, results, _) = run_read_outside(&cwd, path_arg, false, false, vec![]);
            assert!(
                ui.approval_requests.is_empty(),
                "sem terminal não deve perguntar"
            );
            assert!(!results[0].1, "{path_arg}: {:?}", results[0]);
            assert!(
                results[0].2.contains("fora do diretório do projeto"),
                "{path_arg}: {}",
                results[0].2
            );
            assert!(
                results[0].2.contains("--auto"),
                "{path_arg}: {}",
                results[0].2
            );
            assert!(!results[0].2.contains(&segredo), "não pode vazar conteúdo");
        }
    }

    #[test]
    fn previa_de_write_fora_do_cwd_nao_le_nem_mostra_conteudo_externo() {
        let (root, cwd, segredo) = fora_do_projeto();
        let args = json!({"path": "../fora.txt", "content": "novo conteúdo\n"}).to_string();
        let client = ScriptedClient::new(vec![
            Ok(call_completion(vec![("c1", "write", &args)], false)),
            Ok(message_completion("ok", 100, 10)),
        ]);
        let mut agent = Agent::new(Box::new(client), agent_config(&cwd));
        let mut ui = TestUi::new(true);
        ui.approvals.push_back(ApprovalDecision::Deny);
        agent.run_turn("escreva", &mut ui).unwrap();

        let preview = &ui.approval_requests[0].2;
        assert!(
            preview.contains("FORA do diretório do projeto"),
            "{preview}"
        );
        assert!(preview.contains("caminho canônico:"), "{preview}");
        assert!(preview.contains("tamanho:"), "{preview}");
        assert!(preview.contains("modificado em:"), "{preview}");
        assert!(preview.contains("+ novo conteúdo"), "{preview}");
        assert!(
            !preview.contains(&segredo),
            "a prévia externa não pode mostrar o conteúdo atual: {preview}"
        );
        assert!(!preview.contains("conteúdo atual (início)"), "{preview}");
        assert!(ui.tool_results[0].2.contains("negada"));
        assert!(
            std::fs::read_to_string(root.path().join("fora.txt"))
                .unwrap()
                .contains(&segredo),
            "o arquivo externo não pode ser alterado quando negado"
        );
    }

    #[test]
    fn fora_do_cwd_com_auto_e_permitido() {
        let (_root, cwd, segredo) = fora_do_projeto();
        let (ui, results, _) = run_read_outside(&cwd, "../fora.txt", false, true, vec![]);
        assert!(ui.approval_requests.is_empty());
        assert!(results[0].1, "{}", results[0].2);
        assert!(results[0].2.contains(&segredo));
    }

    #[test]
    fn grep_e_list_fora_do_cwd_seguem_a_mesma_regra() {
        let (root, cwd, _) = fora_do_projeto();
        let outside_dir = root.path().display().to_string();
        for (name, args) in [
            (
                "grep",
                json!({"pattern": "segredo", "path": ".."}).to_string(),
            ),
            ("list", json!({"path": outside_dir}).to_string()),
        ] {
            let client = ScriptedClient::new(vec![
                Ok(call_completion(vec![("c1", name, &args)], false)),
                Ok(message_completion("ok", 100, 10)),
            ]);
            let mut agent = Agent::new(Box::new(client), agent_config(&cwd));
            let mut ui = TestUi::new(false);
            agent.run_turn("faça", &mut ui).unwrap();
            assert_eq!(ui.tool_results.len(), 1);
            assert!(!ui.tool_results[0].1, "{name}: {:?}", ui.tool_results[0]);
            assert!(
                ui.tool_results[0]
                    .2
                    .contains("fora do diretório do projeto"),
                "{name}: {}",
                ui.tool_results[0].2
            );

            // Com terminal, pergunta antes de executar.
            let client = ScriptedClient::new(vec![
                Ok(call_completion(vec![("c1", name, &args)], false)),
                Ok(message_completion("ok", 100, 10)),
            ]);
            let mut agent = Agent::new(Box::new(client), agent_config(&cwd));
            let mut ui = TestUi::new(true);
            ui.approvals.push_back(ApprovalDecision::Deny);
            agent.run_turn("faça", &mut ui).unwrap();
            assert_eq!(ui.approval_requests.len(), 1, "{name}");
            assert_eq!(ui.approval_requests[0].0, name);
            assert!(
                ui.approval_requests[0]
                    .2
                    .contains("FORA do diretório do projeto"),
                "{name}: {}",
                ui.approval_requests[0].2
            );
            assert!(!ui.tool_results[0].1, "{name}");
            assert!(ui.tool_results[0].2.contains("negada"), "{name}");
        }
    }

    #[test]
    fn cancelamento_no_streaming_vira_agent_error_cancelled() {
        use std::sync::Mutex as StdMutex;
        struct CancelClient {
            saw_cancelled: StdMutex<bool>,
        }
        impl LlmClient for CancelClient {
            fn stream_response(
                &self,
                _request: &ResponsesRequest,
                on_event: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                on_event(StreamEvent::TextDelta("parcial"));
                Err(ClientError::Cancelled)
            }
            fn stream_response_cancellable(
                &self,
                request: &ResponsesRequest,
                on_event: &mut dyn FnMut(StreamEvent<'_>),
                cancel: &CancelToken,
            ) -> Result<Completion, ClientError> {
                let result = self.stream_response(request, on_event);
                *self.saw_cancelled.lock().unwrap() = cancel.is_cancelled();
                result
            }
        }
        struct CancellingUi {
            token: Option<CancelToken>,
            text: String,
            step_ends: usize,
        }
        impl Ui for CancellingUi {
            fn can_prompt(&self) -> bool {
                false
            }
            fn on_request_start(&mut self) -> CancelToken {
                let token = CancelToken::new();
                self.token = Some(token.clone());
                token
            }
            fn on_text_delta(&mut self, text: &str) {
                self.text.push_str(text);
                self.token.as_ref().unwrap().cancel();
            }
            fn on_reasoning_delta(&mut self, _text: &str) {}
            fn on_step_end(&mut self) {
                self.step_ends += 1;
            }
            fn on_tool_call(&mut self, _description: &str) {}
            fn on_tool_result(&mut self, _name: &str, _outcome: &ToolOutcome) {}
            fn approve(
                &mut self,
                _name: &str,
                _description: &str,
                _preview: &str,
            ) -> ApprovalDecision {
                ApprovalDecision::Deny
            }
            fn on_usage(&mut self, _usage: &TokenUsage, _session: &SessionStats) {}
            fn on_incomplete(&mut self) {}
        }
        let dir = tempfile::tempdir().unwrap();
        let client = std::sync::Arc::new(CancelClient {
            saw_cancelled: StdMutex::new(false),
        });
        struct Shared(std::sync::Arc<CancelClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(r, ev)
            }
            fn stream_response_cancellable(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
                cancel: &CancelToken,
            ) -> Result<Completion, ClientError> {
                self.0.stream_response_cancellable(r, ev, cancel)
            }
        }
        let mut agent = Agent::new(Box::new(Shared(client.clone())), agent_config(dir.path()));
        let mut ui = CancellingUi {
            token: None,
            text: String::new(),
            step_ends: 0,
        };
        let err = agent.run_turn("faça algo longo", &mut ui).unwrap_err();
        assert!(matches!(err, AgentError::Cancelled), "{err:?}");
        assert_eq!(err.to_string(), "Resposta cancelada pelo usuário.");
        assert!(ui.token.is_some());
        assert!(*client.saw_cancelled.lock().unwrap());
        assert_eq!(ui.text, "parcial");
        assert_eq!(ui.step_ends, 1);
        // O turno cancelado sai inteiro do histórico (inclusive a mensagem do
        // usuário); tentativas canceladas não contam em `requests`, mas o custo
        // vira parcial porque a API pode ter cobrado os tokens parciais.
        assert!(agent.history().is_empty());
        assert_eq!(agent.stats().requests, 0);
        assert!(!agent.stats().cost_known);
    }

    #[test]
    fn cancelamento_descarta_turno_inteiro_e_segunda_requisicao_nao_reenvia() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "conteúdo").unwrap();
        let client = std::sync::Arc::new(ScriptedClient::new(vec![
            Ok(call_completion(
                vec![("call_1", "read", "{\"path\":\"a.txt\"}")],
                false,
            )),
            Err(ClientError::Cancelled),
            Ok(message_completion("Segunda resposta.", 100, 50)),
        ]));
        struct Shared(std::sync::Arc<ScriptedClient>);
        impl LlmClient for Shared {
            fn stream_response(
                &self,
                r: &ResponsesRequest,
                ev: &mut dyn FnMut(StreamEvent<'_>),
            ) -> Result<Completion, ClientError> {
                self.0.stream_response(r, ev)
            }
        }
        let mut agent = Agent::new(Box::new(Shared(client.clone())), agent_config(dir.path()));
        let mut ui = TestUi::new(true);
        let err = agent.run_turn("faça algo longo", &mut ui).unwrap_err();
        assert!(matches!(err, AgentError::Cancelled), "{err:?}");
        // A leitura chegou a rodar (function_call + output), mas o turno inteiro
        // foi descartado do histórico. A única resposta concluída (a que pediu a
        // ferramenta) continua contada em `requests`; a tentativa cancelada não.
        assert!(agent.history().is_empty(), "{:?}", agent.history());
        assert_eq!(agent.stats().requests, 1);
        assert!(!agent.stats().cost_known);
        assert!(!ui.tool_results.is_empty());

        let turn = agent.run_turn("segunda pergunta", &mut ui).unwrap();
        assert_eq!(turn.text, "Segunda resposta.");
        let requests = client.requests();
        assert_eq!(requests.len(), 3);
        let second = &requests[2];
        assert_eq!(second.input.len(), 1, "{:?}", second.input);
        assert_eq!(second.input[0]["role"], "user");
        assert_eq!(second.input[0]["content"], "segunda pergunta");
        assert_eq!(agent.stats().requests, 2);
        assert_eq!(agent.stats().usage.input_tokens, 200);
        assert!(
            !agent.stats().cost_known,
            "custo segue parcial depois do cancelamento"
        );
    }
}
