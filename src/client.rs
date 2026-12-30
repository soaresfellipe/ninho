//! Cliente HTTP da API da Maritaca (Responses API com streaming e function calling).
//!
//! Escolhemos a Responses API (`POST /v1/responses`) em vez de Chat Completions porque
//! é a interface recomendada pela Maritaca para projetos novos e porque o fluxo de
//! raciocínio + ferramentas só está documentado por completo nela: os itens
//! `reasoning` (criptografados no S5, texto puro no S5-nano) voltam como itens de
//! `output` e são devolvidos no `input` da chamada seguinte, preservando o raciocínio
//! entre rodadas de tool calling. Na Chat Completions não há mecanismo documentado
//! para devolver o raciocínio do S5.

use std::collections::BTreeMap;
use std::fmt;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::config::Config;
use crate::usage::TokenUsage;

/// Sinal de cancelamento compartilhado entre a interface (que aperta Esc) e o
/// cliente HTTP (que interrompe o streaming e devolve `ClientError::Cancelled`).
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

pub const MAX_RETRIES_DEFAULT: u32 = 3;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ReasoningOptions {
    pub effort: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// Corpo da requisição para `POST /v1/responses`.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ResponsesRequest {
    pub model: String,
    pub input: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    pub tools: Vec<Value>,
    pub stream: bool,
    pub store: bool,
    pub include: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<ReasoningOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamEvent<'a> {
    /// Fragmento de texto da resposta do assistente.
    TextDelta(&'a str),
    /// Fragmento de raciocínio (resumo no S5, texto puro no S5-nano).
    ReasoningDelta(&'a str),
}

#[derive(Debug, Clone, Default)]
pub struct Completion {
    /// Itens de saída (reasoning, message, function_call) para devolver ao histórico.
    pub output: Vec<Value>,
    /// Texto do assistente concatenado.
    pub text: String,
    pub usage: TokenUsage,
    /// `true` quando a resposta terminou por `response.incomplete` (ex.: limite de tokens).
    pub incomplete: bool,
    pub response_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClientError {
    MissingApiKey,
    Unauthorized {
        message: String,
    },
    Forbidden {
        message: String,
    },
    RateLimited {
        message: String,
        retries: u32,
        retry_after_secs: Option<u64>,
    },
    InvalidRequest {
        status: u16,
        code: Option<String>,
        message: String,
    },
    Server {
        status: u16,
        message: String,
        retries: u32,
    },
    Network {
        message: String,
        retries: u32,
    },
    Api {
        code: Option<String>,
        message: String,
    },
    Protocol(String),
    InvalidConfig(String),
    /// O usuário cancelou a resposta em andamento (Esc/Ctrl+C).
    Cancelled,
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClientError::MissingApiKey => write!(
                f,
                "Chave da API não encontrada. Defina a variável de ambiente MARITACA_API_KEY \
                 (no PowerShell: [Environment]::SetEnvironmentVariable('MARITACA_API_KEY', '<sua-chave>', 'User'), \
                 depois abra um novo terminal) ou coloque api_key = \"...\" no arquivo de configuração. \
                 Crie sua chave em https://plataforma.maritaca.ai/chaves-de-api."
            ),
            ClientError::Unauthorized { message } => write!(
                f,
                "Chave da API inválida ou sem autorização (HTTP 401). Confira MARITACA_API_KEY e se a chave \
                 está ativa em https://plataforma.maritaca.ai/chaves-de-api. Detalhe: {message}"
            ),
            ClientError::Forbidden { message } => write!(
                f,
                "Acesso negado pela API da Maritaca (HTTP 403). Confira se sua chave tem permissão para \
                 usar este modelo. Detalhe: {message}"
            ),
            ClientError::RateLimited {
                message,
                retries,
                retry_after_secs,
            } => {
                write!(
                    f,
                    "Limite de requisições da Maritaca atingido (HTTP 429) após {retries} tentativas de repetição."
                )?;
                if let Some(secs) = retry_after_secs {
                    write!(f, " A API pediu para aguardar {secs} s.")?;
                }
                write!(f, " Aguarde um pouco e tente de novo. Detalhe: {message}")
            }
            ClientError::InvalidRequest {
                status,
                code,
                message,
            } => {
                write!(f, "A API rejeitou a requisição (HTTP {status})")?;
                if let Some(code) = code {
                    write!(f, " [{code}]")?;
                }
                write!(f, ": {message}")
            }
            ClientError::Server {
                status,
                message,
                retries,
            } => {
                let tentativas = if *retries > 0 {
                    format!(" após {retries} tentativas de repetição")
                } else {
                    String::new()
                };
                write!(
                    f,
                    "Erro no servidor da Maritaca (HTTP {status}){tentativas}. Tente novamente mais tarde. Detalhe: {message}"
                )
            }
            ClientError::Network { message, retries } => {
                let tentativas = if *retries > 0 {
                    format!(" após {retries} tentativas de repetição")
                } else {
                    String::new()
                };
                write!(
                    f,
                    "Falha de conexão com a API da Maritaca{tentativas}: {message}. Verifique sua conexão."
                )
            }
            ClientError::Api { code, message } => match code {
                Some(code) => write!(f, "A API retornou um erro [{code}]: {message}"),
                None => write!(f, "A API retornou um erro: {message}"),
            },
            ClientError::Protocol(message) => {
                write!(f, "Resposta inesperada da API da Maritaca: {message}")
            }
            ClientError::InvalidConfig(message) => write!(
                f,
                "Configuração inválida para a API da Maritaca: {message}. Confira --base-url, NINHO_BASE_URL e a chave (sem quebras de linha)."
            ),
            ClientError::Cancelled => write!(f, "Resposta cancelada pelo usuário."),
        }
    }
}

impl std::error::Error for ClientError {}

#[derive(Debug, Clone)]
pub struct RetryPolicy {
    pub max_retries: u32,
    pub base_delay: Duration,
    pub max_delay: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_retries: MAX_RETRIES_DEFAULT,
            base_delay: Duration::from_secs(1),
            max_delay: Duration::from_secs(30),
        }
    }
}

/// Interface do cliente de LLM. Permite substituir a API real por respostas
/// simuladas nos testes do loop do agente.
///
/// `Send` é exigido porque na interface interativa cada rodada roda em uma
/// thread de trabalho enquanto o terminal segue respondendo a teclas e redesenho.
pub trait LlmClient: Send {
    fn stream_response(
        &self,
        request: &ResponsesRequest,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
    ) -> Result<Completion, ClientError>;

    /// Como `stream_response`, mas interrompível: quando `cancel` é acionado,
    /// devolve `ClientError::Cancelled` o quanto antes (sem esperar o próximo
    /// delta nem o fim da resposta).
    fn stream_response_cancellable(
        &self,
        request: &ResponsesRequest,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
        cancel: &CancelToken,
    ) -> Result<Completion, ClientError> {
        if cancel.is_cancelled() {
            return Err(ClientError::Cancelled);
        }
        self.stream_response(request, on_event)
    }
}

pub struct MaritacaClient {
    http: reqwest::blocking::Client,
    base_url: String,
    api_key: String,
    retry: RetryPolicy,
}

impl MaritacaClient {
    pub fn new(
        base_url: &str,
        api_key: impl Into<String>,
        retry: RetryPolicy,
    ) -> Result<Self, ClientError> {
        let http = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            // Timeout por operação de leitura/escrita. Modelos de raciocínio podem
            // ficar longos períodos sem enviar bytes, então deixamos folgado.
            .timeout(Duration::from_secs(600))
            .user_agent(format!("ninho/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| ClientError::Network {
                message: format!("não foi possível inicializar o cliente HTTP: {e}"),
                retries: 0,
            })?;
        Ok(Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
            api_key: api_key.into(),
            retry,
        })
    }

    pub fn from_config(config: &Config) -> Result<Self, ClientError> {
        let api_key = config.api_key.clone().ok_or(ClientError::MissingApiKey)?;
        Self::new(&config.base_url, api_key, RetryPolicy::default())
    }

    pub fn endpoint(&self) -> String {
        format!("{}/v1/responses", self.base_url)
    }
}

fn delay_for(retry: &RetryPolicy, attempt: u32, retry_after: Option<u64>) -> Duration {
    if let Some(secs) = retry_after {
        return Duration::from_secs(secs.clamp(1, 60));
    }
    let factor = 1u32 << attempt.min(10);
    retry.base_delay.saturating_mul(factor).min(retry.max_delay)
}

/// Dorme `delay` em passos curtos para responder ao cancelamento com agilidade.
fn sleep_interruptible(delay: Duration, cancel: Option<&CancelToken>) -> Result<(), ClientError> {
    let mut remaining = delay;
    while !remaining.is_zero() {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(ClientError::Cancelled);
        }
        let step = remaining.min(Duration::from_millis(50));
        std::thread::sleep(step);
        remaining = remaining.saturating_sub(step);
    }
    if cancel.is_some_and(CancelToken::is_cancelled) {
        return Err(ClientError::Cancelled);
    }
    Ok(())
}

fn truncate_text(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

/// Extrai (código, mensagem) de um corpo de erro da API, em formato OpenAI ou genérico.
pub fn parse_error_body(body: &str) -> (Option<String>, String) {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        if let Some(err) = v.get("error") {
            if let Some(s) = err.as_str() {
                return (None, s.to_string());
            }
            let code = err
                .get("code")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| err.get("type").and_then(Value::as_str).map(str::to_string));
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("(sem mensagem)")
                .to_string();
            return (code, msg);
        }
        if let Some(detail) = v.get("detail") {
            if let Some(s) = detail.as_str() {
                return (None, s.to_string());
            }
            return (None, detail.to_string());
        }
        if let Some(msg) = v.get("message").and_then(Value::as_str) {
            return (None, msg.to_string());
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        (None, "(corpo vazio)".to_string())
    } else {
        (None, truncate_text(trimmed, 500))
    }
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
}

fn describe_transport_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "tempo esgotado (timeout)".to_string()
    } else if err.is_connect() {
        "não foi possível conectar ao servidor".to_string()
    } else {
        let mut msg = err.to_string();
        // A mensagem do reqwest inclui a URL; remove a chave se por algum motivo aparecer.
        if let Some(url) = err.url() {
            msg = msg.replace(url.as_str(), "API da Maritaca");
        }
        truncate_text(&msg, 300)
    }
}

/// Faz a requisição de streaming com repetição em erros transitórios.
/// `cancel` é checado antes de cada tentativa, durante a espera entre
/// tentativas e a cada linha do stream SSE.
fn stream_request(
    http: &reqwest::blocking::Client,
    base_url: &str,
    api_key: &str,
    retry: &RetryPolicy,
    request: &ResponsesRequest,
    on_event: &mut dyn FnMut(StreamEvent<'_>),
    cancel: Option<&CancelToken>,
) -> Result<Completion, ClientError> {
    let url = format!("{base_url}/v1/responses");
    let body = serde_json::to_vec(request).map_err(|e| {
        ClientError::Protocol(format!("não foi possível serializar a requisição: {e}"))
    })?;
    let mut attempt: u32 = 0;
    loop {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(ClientError::Cancelled);
        }
        let result = http
            .post(&url)
            .header("Authorization", format!("Bearer {api_key}"))
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream")
            .body(body.clone())
            .send();
        match result {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    return read_success_response(response, on_event, cancel);
                }
                let status_code = status.as_u16();
                let retry_after = parse_retry_after(response.headers());
                let text = response.text().unwrap_or_default();
                let (code, message) = parse_error_body(&text);
                match status_code {
                    401 => return Err(ClientError::Unauthorized { message }),
                    403 => return Err(ClientError::Forbidden { message }),
                    _ => {}
                }
                let retryable = matches!(
                    status_code,
                    408 | 409 | 425 | 429 | 500 | 502 | 503 | 504 | 529
                );
                if retryable && attempt < retry.max_retries {
                    let delay = delay_for(retry, attempt, retry_after);
                    attempt += 1;
                    sleep_interruptible(delay, cancel)?;
                    continue;
                }
                if status_code == 429 {
                    return Err(ClientError::RateLimited {
                        message,
                        retries: attempt,
                        retry_after_secs: retry_after,
                    });
                }
                if status.is_client_error() {
                    return Err(ClientError::InvalidRequest {
                        status: status_code,
                        code,
                        message,
                    });
                }
                return Err(ClientError::Server {
                    status: status_code,
                    message,
                    retries: attempt,
                });
            }
            Err(err) => {
                // Erros de construção (URL malformada, header inválido, chave com
                // quebra de linha) não são transitórios: falham na hora com uma
                // mensagem de configuração, sem repetir.
                if err.is_builder() {
                    return Err(ClientError::InvalidConfig(describe_transport_error(&err)));
                }
                let transient = err.is_timeout() || err.is_connect();
                if transient && attempt < retry.max_retries {
                    let delay = delay_for(retry, attempt, None);
                    attempt += 1;
                    sleep_interruptible(delay, cancel)?;
                    continue;
                }
                return Err(ClientError::Network {
                    message: describe_transport_error(&err),
                    retries: attempt,
                });
            }
        }
    }
}

fn read_success_response(
    response: reqwest::blocking::Response,
    on_event: &mut dyn FnMut(StreamEvent<'_>),
    cancel: Option<&CancelToken>,
) -> Result<Completion, ClientError> {
    if !response.status().is_success() {
        return Err(ClientError::Protocol(format!(
            "status inesperado {}",
            response.status()
        )));
    }
    let is_json = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|ct| ct.to_ascii_lowercase().contains("application/json"))
        .unwrap_or(false);
    if is_json {
        let text = response.text().map_err(|e| ClientError::Network {
            message: describe_transport_error(&e),
            retries: 0,
        })?;
        let value: Value = serde_json::from_str(&text)
            .map_err(|e| ClientError::Protocol(format!("JSON inválido na resposta: {e}")))?;
        let mut state = StreamState::default();
        state.apply_response_object(&value, on_event)?;
        state.completed = true;
        return state.finish();
    }

    let mut state = StreamState::default();
    let reader = BufReader::new(response);
    let mut event_name = String::new();
    let mut data_lines: Vec<String> = Vec::new();
    let mut reader = reader.split(b'\n');
    loop {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(ClientError::Cancelled);
        }
        let next = reader.next();
        let Some(line) = next else { break };
        let line = line.map_err(|e| ClientError::Network {
            message: format!("conexão interrompida durante o streaming: {e}"),
            retries: 0,
        })?;
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            if data_lines.is_empty() {
                event_name.clear();
                continue;
            }
            let data = data_lines.join("\n");
            data_lines.clear();
            let name = std::mem::take(&mut event_name);
            if state.handle_sse_event(&name, &data, on_event)? {
                break;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("event:") {
            event_name = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
        }
    }
    if !data_lines.is_empty() && !state.done {
        let data = data_lines.join("\n");
        let name = std::mem::take(&mut event_name);
        state.handle_sse_event(&name, &data, on_event)?;
    }
    // Se `response.completed` já chegou, a resposta está completa: um Esc que
    // chegue nesse instante (inclusive durante o callback do último evento) não
    // deve descartar texto e uso que já foram recebidos.
    if state.done && state.completed {
        return state.finish();
    }
    if cancel.is_some_and(CancelToken::is_cancelled) {
        return Err(ClientError::Cancelled);
    }
    state.finish()
}

impl LlmClient for MaritacaClient {
    fn stream_response(
        &self,
        request: &ResponsesRequest,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
    ) -> Result<Completion, ClientError> {
        stream_request(
            &self.http,
            &self.base_url,
            &self.api_key,
            &self.retry,
            request,
            on_event,
            None,
        )
    }

    fn stream_response_cancellable(
        &self,
        request: &ResponsesRequest,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
        cancel: &CancelToken,
    ) -> Result<Completion, ClientError> {
        if cancel.is_cancelled() {
            return Err(ClientError::Cancelled);
        }
        enum Msg {
            Text(String),
            Reasoning(String),
            Done(Result<Completion, ClientError>),
        }
        // O streaming bloqueia na leitura do socket; roda numa thread própria
        // para que a interface possa voltar na hora quando o usuário cancela.
        // Se o servidor ficar em silêncio, a thread termina sozinha assim que
        // chegar a próxima linha (ou no timeout do cliente HTTP).
        let (tx, rx) = mpsc::channel::<Msg>();
        let http = self.http.clone();
        let base_url = self.base_url.clone();
        let api_key = self.api_key.clone();
        let retry = self.retry.clone();
        let request_owned = request.clone();
        let cancel_worker = cancel.clone();
        let tx_worker = tx.clone();
        let spawned = std::thread::Builder::new()
            .name("ninho-stream".to_string())
            .spawn(move || {
                let mut emit = |ev: StreamEvent<'_>| {
                    let msg = match ev {
                        StreamEvent::TextDelta(t) => Msg::Text(t.to_string()),
                        StreamEvent::ReasoningDelta(t) => Msg::Reasoning(t.to_string()),
                    };
                    let _ = tx_worker.send(msg);
                };
                let result = stream_request(
                    &http,
                    &base_url,
                    &api_key,
                    &retry,
                    &request_owned,
                    &mut emit,
                    Some(&cancel_worker),
                );
                let _ = tx_worker.send(Msg::Done(result));
            });
        if let Err(e) = spawned {
            return Err(ClientError::Network {
                message: format!("não foi possível iniciar a thread de streaming: {e}"),
                retries: 0,
            });
        }
        drop(tx);
        loop {
            match rx.recv_timeout(Duration::from_millis(25)) {
                Ok(Msg::Text(text)) => on_event(StreamEvent::TextDelta(&text)),
                Ok(Msg::Reasoning(text)) => on_event(StreamEvent::ReasoningDelta(&text)),
                Ok(Msg::Done(result)) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if cancel.is_cancelled() {
                        // Antes de desistir, entrega uma resposta que já tenha
                        // chegado completa na fila.
                        loop {
                            match rx.try_recv() {
                                Ok(Msg::Text(text)) => {
                                    on_event(StreamEvent::TextDelta(&text));
                                }
                                Ok(Msg::Reasoning(text)) => {
                                    on_event(StreamEvent::ReasoningDelta(&text));
                                }
                                Ok(Msg::Done(result)) => return result,
                                Err(
                                    mpsc::TryRecvError::Empty | mpsc::TryRecvError::Disconnected,
                                ) => return Err(ClientError::Cancelled),
                            }
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(ClientError::Protocol(
                        "a thread de streaming terminou sem resposta".to_string(),
                    ));
                }
            }
        }
    }
}

#[derive(Default)]
struct StreamState {
    done: bool,
    completed: bool,
    incomplete: bool,
    response_id: Option<String>,
    output: Vec<Value>,
    done_items: BTreeMap<u64, Value>,
    next_item_index: u64,
    text: String,
    usage: TokenUsage,
    saw_reasoning_text_delta: bool,
    emitted_text: bool,
}

impl StreamState {
    /// Trata uma linha `data:` já montada. Retorna `Ok(true)` quando o stream terminou.
    fn handle_sse_event(
        &mut self,
        event_name: &str,
        data: &str,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
    ) -> Result<bool, ClientError> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        if trimmed == "[DONE]" {
            self.done = true;
            return Ok(true);
        }
        let value: Value = serde_json::from_str(trimmed).map_err(|e| {
            ClientError::Protocol(format!(
                "evento SSE não é JSON válido ({e}): {}",
                truncate_text(trimmed, 200)
            ))
        })?;
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .unwrap_or(event_name);

        match kind {
            "response.output_text.delta" | "response.refusal.delta" => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    self.text.push_str(delta);
                    self.emitted_text = true;
                    on_event(StreamEvent::TextDelta(delta));
                }
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    on_event(StreamEvent::ReasoningDelta(delta));
                }
            }
            "response.reasoning_text.delta" => {
                if let Some(delta) = value.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    self.saw_reasoning_text_delta = true;
                    on_event(StreamEvent::ReasoningDelta(delta));
                }
            }
            "response.output_item.done" => {
                if let Some(item) = value.get("item") {
                    let idx = value
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .unwrap_or_else(|| {
                            let idx = self.next_item_index;
                            self.next_item_index += 1;
                            idx
                        });
                    self.done_items.insert(idx, item.clone());
                    if !self.saw_reasoning_text_delta
                        && let Some(text) = reasoning_plain_text(item)
                    {
                        on_event(StreamEvent::ReasoningDelta(&text));
                    }
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(resp) = value.get("response") {
                    self.incomplete = kind == "response.incomplete";
                    self.apply_response_object(resp, on_event)?;
                }
                self.completed = true;
                self.done = true;
                return Ok(true);
            }
            "response.failed" => {
                let resp = value.get("response").unwrap_or(&value);
                let (code, message) = extract_failure(resp);
                return Err(ClientError::Api { code, message });
            }
            "error" => {
                let (code, message) = extract_failure(&value);
                return Err(ClientError::Api { code, message });
            }
            "response.output_text.done" => {
                // Sem deltas (raro): usa o texto final se ainda não emitimos nada.
                if !self.emitted_text
                    && let Some(text) = value.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    self.text.push_str(text);
                    self.emitted_text = true;
                    on_event(StreamEvent::TextDelta(text));
                }
            }
            _ => {}
        }
        Ok(false)
    }

    /// Aplica um objeto de resposta completo (evento `response.completed`, resposta
    /// JSON não-streaming ou corpo com content-type JSON).
    fn apply_response_object(
        &mut self,
        resp: &Value,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
    ) -> Result<(), ClientError> {
        if let Some(err) = resp.get("error").filter(|e| !e.is_null()) {
            let (code, message) = extract_failure(err);
            return Err(ClientError::Api { code, message });
        }
        if let Some(id) = resp.get("id").and_then(Value::as_str) {
            self.response_id = Some(id.to_string());
        }
        if let Some(usage) = resp.get("usage") {
            self.usage = TokenUsage::from_response_usage(usage);
        }
        if let Some(items) = resp.get("output").and_then(Value::as_array) {
            self.output = items.clone();
        }
        let full_text = message_text_from_output(&self.output);
        if !self.emitted_text && !full_text.is_empty() {
            self.text = full_text.clone();
            self.emitted_text = true;
            on_event(StreamEvent::TextDelta(&full_text));
        } else if self.text.is_empty() {
            self.text = full_text;
        }
        Ok(())
    }

    fn finish(self) -> Result<Completion, ClientError> {
        if !self.completed {
            return Err(ClientError::Protocol(
                "o stream terminou antes de response.completed; a resposta foi interrompida e pode estar incompleta".to_string(),
            ));
        }
        let mut output = self.output;
        if output.is_empty() && !self.done_items.is_empty() {
            output = self.done_items.into_values().collect();
        }
        if output.is_empty() && self.text.is_empty() {
            return Err(ClientError::Protocol(
                "o stream terminou sem resposta (evento response.completed sem conteúdo)"
                    .to_string(),
            ));
        }
        if output.is_empty() {
            output.push(serde_json::json!({
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": self.text}]
            }));
        }
        let text = if self.text.is_empty() {
            message_text_from_output(&output)
        } else {
            self.text
        };
        Ok(Completion {
            output,
            text,
            usage: self.usage,
            incomplete: self.incomplete,
            response_id: self.response_id,
        })
    }
}

fn extract_failure(value: &Value) -> (Option<String>, String) {
    let err = value.get("error").unwrap_or(value);
    let code = err
        .get("code")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| err.get("type").and_then(Value::as_str).map(str::to_string));
    let message = err
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            value
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "(sem mensagem)".to_string());
    (code, message)
}

/// Texto de raciocínio em texto puro (S5-nano) de um item `reasoning`.
fn reasoning_plain_text(item: &Value) -> Option<String> {
    if item.get("type").and_then(Value::as_str) != Some("reasoning") {
        return None;
    }
    let parts = item.get("content").and_then(Value::as_array)?;
    let mut out = String::new();
    for part in parts {
        if part.get("type").and_then(Value::as_str) == Some("reasoning_text")
            && let Some(text) = part.get("text").and_then(Value::as_str)
        {
            out.push_str(text);
        }
    }
    if out.is_empty() { None } else { Some(out) }
}

/// Extrai o texto das mensagens do assistente em uma lista de itens de saída.
pub fn message_text_from_output(output: &[Value]) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for item in output {
        if item.get("type").and_then(Value::as_str) == Some("message")
            && let Some(content) = item.get("content").and_then(Value::as_array)
        {
            for part in content {
                let kind = part.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(kind, "output_text" | "text")
                    && let Some(text) = part.get("text").and_then(Value::as_str)
                {
                    parts.push(text);
                }
            }
        }
    }
    parts.join("")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::thread;

    struct MockServer {
        addr: std::net::SocketAddr,
        server: Arc<tiny_http::Server>,
        captured: Arc<Mutex<Vec<(String, String, String)>>>,
        handle: Option<thread::JoinHandle<()>>,
    }

    type MockResponse = (u16, Vec<(&'static str, String)>, String);

    impl MockServer {
        /// Cada resposta é (status, headers extras, corpo). O servidor atende em ordem.
        fn start(responses: Vec<MockResponse>) -> Self {
            let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
            let addr = server.server_addr().to_ip().unwrap();
            let captured = Arc::new(Mutex::new(Vec::new()));
            let server_clone = Arc::clone(&server);
            let captured_clone = Arc::clone(&captured);
            let handle = thread::spawn(move || {
                for (index, request) in server_clone.incoming_requests().enumerate() {
                    let Some((status, headers, body)) = responses.get(index).cloned() else {
                        break;
                    };
                    let mut req = request;
                    let mut buf = String::new();
                    let _ = req.as_reader().read_to_string(&mut buf);
                    let url = req.url().to_string();
                    let auth = req
                        .headers()
                        .iter()
                        .find(|h| h.field.equiv("Authorization"))
                        .map(|h| h.value.as_str().to_string())
                        .unwrap_or_default();
                    captured_clone.lock().unwrap().push((url, auth, buf));
                    let mut resp = tiny_http::Response::from_string(body).with_status_code(status);
                    for (k, v) in headers {
                        resp = resp.with_header(
                            tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap(),
                        );
                    }
                    let _ = req.respond(resp);
                    if index + 1 >= responses.len() {
                        // deixa o loop terminar
                    }
                }
            });
            Self {
                addr,
                server,
                captured,
                handle: Some(handle),
            }
        }

        fn base_url(&self) -> String {
            format!("http://{}", self.addr)
        }

        fn captured(&self) -> Vec<(String, String, String)> {
            self.captured.lock().unwrap().clone()
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.server.unblock();
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn sse_body(events: &[(&str, &str)]) -> String {
        let mut out = String::new();
        for (name, data) in events {
            out.push_str(&format!("event: {name}\ndata: {data}\n\n"));
        }
        out
    }

    fn sample_request() -> ResponsesRequest {
        ResponsesRequest {
            model: "S5".to_string(),
            input: vec![serde_json::json!({"role": "user", "content": "Oi"})],
            instructions: Some("Você é o ninho.".to_string()),
            tools: vec![],
            stream: true,
            store: false,
            include: vec!["reasoning.encrypted_content".to_string()],
            reasoning: Some(ReasoningOptions {
                effort: "low".to_string(),
                summary: None,
            }),
            max_output_tokens: Some(2048),
        }
    }

    fn fast_client(base_url: &str) -> MaritacaClient {
        MaritacaClient::new(
            base_url,
            "chave-de-teste",
            RetryPolicy {
                max_retries: 2,
                base_delay: Duration::from_millis(1),
                max_delay: Duration::from_millis(5),
            },
        )
        .unwrap()
    }

    #[test]
    fn streaming_de_texto_com_usage_e_headers_corretos() {
        let sse = sse_body(&[
            (
                "response.created",
                r#"{"type":"response.created","response":{"id":"resp_1"}}"#,
            ),
            (
                "response.reasoning_summary_text.delta",
                r#"{"type":"response.reasoning_summary_text.delta","delta":"Pensando"}"#,
            ),
            (
                "response.output_text.delta",
                r#"{"type":"response.output_text.delta","delta":"Olá, "}"#,
            ),
            (
                "response.output_text.delta",
                r#"{"type":"response.output_text.delta","delta":"mundo!"}"#,
            ),
            (
                "response.completed",
                r#"{"type":"response.completed","response":{"id":"resp_1","output":[{"type":"reasoning","id":"rs_1","content":[],"encrypted_content":"abc","summary":[]},{"type":"message","id":"msg_1","role":"assistant","content":[{"type":"output_text","text":"Olá, mundo!"}]}],"usage":{"input_tokens":12,"output_tokens":34,"output_tokens_details":{"reasoning_tokens":20},"input_tokens_details":{"cached_tokens":2}}}}"#,
            ),
        ]);
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            sse,
        )]);
        let client = fast_client(&server.base_url());
        let mut seen_text = String::new();
        let mut seen_reasoning = String::new();
        let completion = client
            .stream_response(&sample_request(), &mut |ev| match ev {
                StreamEvent::TextDelta(t) => seen_text.push_str(t),
                StreamEvent::ReasoningDelta(t) => seen_reasoning.push_str(t),
            })
            .unwrap();

        assert_eq!(seen_text, "Olá, mundo!");
        assert_eq!(seen_reasoning, "Pensando");
        assert_eq!(completion.text, "Olá, mundo!");
        assert_eq!(completion.output.len(), 2);
        assert_eq!(completion.output[0]["type"], "reasoning");
        assert_eq!(completion.output[0]["encrypted_content"], "abc");
        assert_eq!(completion.usage.input_tokens, 12);
        assert_eq!(completion.usage.output_tokens, 34);
        assert_eq!(completion.usage.reasoning_tokens, 20);
        assert_eq!(completion.usage.cached_tokens, 2);
        assert_eq!(completion.response_id.as_deref(), Some("resp_1"));
        assert!(!completion.incomplete);

        let captured = server.captured();
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].0, "/v1/responses");
        assert_eq!(captured[0].1, "Bearer chave-de-teste");
        let body: Value = serde_json::from_str(&captured[0].2).unwrap();
        assert_eq!(body["model"], "S5");
        assert_eq!(body["stream"], true);
        assert_eq!(body["store"], false);
        assert_eq!(body["include"][0], "reasoning.encrypted_content");
        assert_eq!(body["reasoning"]["effort"], "low");
        assert!(body["reasoning"].get("summary").is_none());
        assert_eq!(body["max_output_tokens"], 2048);
        assert!(body.get("instructions").is_some());
    }

    #[test]
    fn streaming_de_function_call_e_reasoning_nano() {
        let reasoning_item = r#"{"type":"reasoning","id":"rs_n","content":[{"type":"reasoning_text","text":"Preciso ler o arquivo."}],"summary":[]}"#;
        let call_item = r#"{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{\"path\":\"a.txt\"}","status":"completed"}"#;
        let completed = format!(
            r#"{{"type":"response.completed","response":{{"id":"resp_2","output":[{reasoning_item},{call_item}],"usage":{{"input_tokens":40,"output_tokens":10}}}}}}"#
        );
        let sse = sse_body(&[
            (
                "response.output_item.done",
                &format!(
                    r#"{{"type":"response.output_item.done","output_index":0,"item":{reasoning_item}}}"#
                ),
            ),
            (
                "response.output_item.done",
                &format!(
                    r#"{{"type":"response.output_item.done","output_index":1,"item":{call_item}}}"#
                ),
            ),
            ("response.completed", &completed),
        ]);
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            sse,
        )]);
        let client = fast_client(&server.base_url());
        let mut reasoning = String::new();
        let completion = client
            .stream_response(&sample_request(), &mut |ev| {
                if let StreamEvent::ReasoningDelta(t) = ev {
                    reasoning.push_str(t);
                }
            })
            .unwrap();
        assert_eq!(reasoning, "Preciso ler o arquivo.");
        assert_eq!(completion.text, "");
        assert_eq!(completion.output.len(), 2);
        assert_eq!(completion.output[1]["type"], "function_call");
        assert_eq!(completion.output[1]["call_id"], "call_1");
        assert_eq!(completion.output[1]["name"], "read");
    }

    #[test]
    fn erro_401_tem_mensagem_clara_e_nao_repete() {
        let server = MockServer::start(vec![(
            401,
            vec![("Content-Type", "application/json".to_string())],
            r#"{"error":{"message":"Invalid API key","type":"invalid_request_error","code":"invalid_api_key"}}"#.to_string(),
        )]);
        let client = fast_client(&server.base_url());
        let err = client
            .stream_response(&sample_request(), &mut |_| {})
            .unwrap_err();
        assert!(matches!(err, ClientError::Unauthorized { .. }), "{err:?}");
        let msg = err.to_string();
        assert!(msg.contains("401"));
        assert!(msg.contains("MARITACA_API_KEY"));
        assert!(msg.contains("Invalid API key"));
        assert_eq!(server.captured().len(), 1);
    }

    #[test]
    fn erro_429_repete_e_depois_falha_com_mensagem_clara() {
        let body = r#"{"error":{"message":"Rate limit exceeded","code":"rate_limit_exceeded"}}"#
            .to_string();
        let server = MockServer::start(vec![
            (
                429,
                vec![
                    ("Content-Type", "application/json".to_string()),
                    ("Retry-After", "1".to_string()),
                ],
                body.clone(),
            ),
            (
                429,
                vec![("Content-Type", "application/json".to_string())],
                body.clone(),
            ),
            (
                429,
                vec![("Content-Type", "application/json".to_string())],
                body,
            ),
        ]);
        let client = fast_client(&server.base_url());
        let err = client
            .stream_response(&sample_request(), &mut |_| {})
            .unwrap_err();
        assert!(
            matches!(err, ClientError::RateLimited { retries: 2, .. }),
            "{err:?}"
        );
        assert!(err.to_string().contains("429"));
        assert!(err.to_string().contains("Limite de requisições"));
        assert_eq!(server.captured().len(), 3);
    }

    #[test]
    fn erro_500_repete_e_depois_tem_sucesso() {
        let sse = sse_body(&[(
            "response.completed",
            r#"{"type":"response.completed","response":{"id":"resp_3","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":1,"output_tokens":1}}}"#,
        )]);
        let server = MockServer::start(vec![
            (
                500,
                vec![("Content-Type", "application/json".to_string())],
                r#"{"error":{"message":"internal error"}}"#.to_string(),
            ),
            (
                200,
                vec![("Content-Type", "text/event-stream".to_string())],
                sse,
            ),
        ]);
        let client = fast_client(&server.base_url());
        let mut text = String::new();
        let completion = client
            .stream_response(&sample_request(), &mut |ev| {
                if let StreamEvent::TextDelta(t) = ev {
                    text.push_str(t);
                }
            })
            .unwrap();
        assert_eq!(text, "ok");
        assert_eq!(completion.text, "ok");
        assert_eq!(server.captured().len(), 2);
    }

    #[test]
    fn erro_400_mostra_codigo_e_mensagem() {
        let server = MockServer::start(vec![(
            400,
            vec![("Content-Type", "application/json".to_string())],
            r#"{"error":{"message":"model not found","code":"invalid_model"}}"#.to_string(),
        )]);
        let client = fast_client(&server.base_url());
        let err = client
            .stream_response(&sample_request(), &mut |_| {})
            .unwrap_err();
        assert!(
            matches!(err, ClientError::InvalidRequest { status: 400, .. }),
            "{err:?}"
        );
        let msg = err.to_string();
        assert!(msg.contains("400"));
        assert!(msg.contains("invalid_model"));
        assert!(msg.contains("model not found"));
        assert_eq!(server.captured().len(), 1);
    }

    #[test]
    fn evento_response_failed_vira_erro() {
        let sse = sse_body(&[(
            "response.failed",
            r#"{"type":"response.failed","response":{"id":"resp_x","error":{"code":"server_error","message":"falhou no meio"}}}"#,
        )]);
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            sse,
        )]);
        let client = fast_client(&server.base_url());
        let err = client
            .stream_response(&sample_request(), &mut |_| {})
            .unwrap_err();
        assert_eq!(
            err,
            ClientError::Api {
                code: Some("server_error".to_string()),
                message: "falhou no meio".to_string()
            }
        );
    }

    #[test]
    fn stream_sem_texto_delta_emite_texto_do_completed() {
        let sse = sse_body(&[
            (
                "response.created",
                r#"{"type":"response.created","response":{"id":"r"}}"#,
            ),
            (
                "response.completed",
                r#"{"type":"response.completed","response":{"id":"r","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"direto no completed"}]}],"usage":{"input_tokens":5,"output_tokens":7}}}"#,
            ),
        ]);
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            sse,
        )]);
        let client = fast_client(&server.base_url());
        let mut text = String::new();
        let completion = client
            .stream_response(&sample_request(), &mut |ev| {
                if let StreamEvent::TextDelta(t) = ev {
                    text.push_str(t);
                }
            })
            .unwrap();
        assert_eq!(text, "direto no completed");
        assert_eq!(completion.text, "direto no completed");
    }

    #[test]
    fn resposta_json_sem_streaming_tambem_funciona() {
        let body = r#"{"id":"resp_json","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"resposta json"}]}],"usage":{"input_tokens":3,"output_tokens":4}}"#.to_string();
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "application/json".to_string())],
            body,
        )]);
        let client = fast_client(&server.base_url());
        let mut text = String::new();
        let completion = client
            .stream_response(&sample_request(), &mut |ev| {
                if let StreamEvent::TextDelta(t) = ev {
                    text.push_str(t);
                }
            })
            .unwrap();
        assert_eq!(text, "resposta json");
        assert_eq!(completion.usage.output_tokens, 4);
    }

    #[test]
    fn falha_de_conexao_repete_e_retorna_erro_de_rede() {
        // Porta 1 em loopback normalmente recusa conexão.
        let client = MaritacaClient::new(
            "http://127.0.0.1:1",
            "k",
            RetryPolicy {
                max_retries: 1,
                base_delay: Duration::from_millis(1),
                max_delay: Duration::from_millis(2),
            },
        )
        .unwrap();
        let err = client
            .stream_response(&sample_request(), &mut |_| {})
            .unwrap_err();
        assert!(
            matches!(err, ClientError::Network { retries: 1, .. }),
            "{err:?}"
        );
        assert!(err.to_string().contains("Falha de conexão"));
    }

    #[test]
    fn sem_chave_retorna_missing_api_key() {
        let err = MaritacaClient::new("http://localhost", "", RetryPolicy::default());
        assert!(err.is_ok()); // validação fica em from_config
        let mut cfg = crate::config::resolve(Default::default(), &|_| None).unwrap();
        cfg.api_key = None;
        let err = match MaritacaClient::from_config(&cfg) {
            Err(e) => e,
            Ok(_) => panic!("esperava MissingApiKey"),
        };
        assert_eq!(err, ClientError::MissingApiKey);
        assert!(err.to_string().contains("MARITACA_API_KEY"));
    }

    #[test]
    fn stream_interrompido_sem_completed_vira_erro() {
        // Dois deltas de texto e EOF, sem response.completed nem [DONE].
        let sse = sse_body(&[
            (
                "response.output_text.delta",
                r#"{"type":"response.output_text.delta","delta":"Texto parcial "}"#,
            ),
            (
                "response.output_text.delta",
                r#"{"type":"response.output_text.delta","delta":"cortado no meio"}"#,
            ),
        ]);
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            sse,
        )]);
        let client = fast_client(&server.base_url());
        let mut text = String::new();
        let err = client
            .stream_response(&sample_request(), &mut |ev| {
                if let StreamEvent::TextDelta(t) = ev {
                    text.push_str(t);
                }
            })
            .unwrap_err();
        assert!(matches!(err, ClientError::Protocol(_)), "{err:?}");
        let msg = err.to_string();
        assert!(msg.contains("response.completed"), "{msg}");
        assert!(msg.contains("interrompida"), "{msg}");
        // Os deltas já emitidos continuam tendo sido mostrados ao usuário.
        assert_eq!(text, "Texto parcial cortado no meio");
    }

    #[test]
    fn done_sem_completed_tambem_vira_erro() {
        let sse = sse_body(&[
            (
                "response.output_text.delta",
                r#"{"type":"response.output_text.delta","delta":"oi"}"#,
            ),
            ("done", "[DONE]"),
        ]);
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            sse,
        )]);
        let client = fast_client(&server.base_url());
        let err = client
            .stream_response(&sample_request(), &mut |_| {})
            .unwrap_err();
        assert!(matches!(err, ClientError::Protocol(_)), "{err:?}");
    }

    #[test]
    fn url_invalida_nao_repete_e_retorna_erro_de_configuracao() {
        let client = MaritacaClient::new(
            "nao-e-url",
            "k",
            RetryPolicy {
                max_retries: 3,
                base_delay: Duration::from_secs(5),
                max_delay: Duration::from_secs(30),
            },
        )
        .unwrap();
        let start = std::time::Instant::now();
        let err = client
            .stream_response(&sample_request(), &mut |_| {})
            .unwrap_err();
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "não deveria repetir com backoff: {:?}",
            start.elapsed()
        );
        assert!(matches!(err, ClientError::InvalidConfig(_)), "{err:?}");
        let msg = err.to_string();
        assert!(msg.contains("Configuração inválida"), "{msg}");
        assert!(msg.contains("base-url"), "{msg}");
    }

    #[test]
    fn parse_error_body_aceita_formatos_variados() {
        assert_eq!(
            parse_error_body(r#"{"error":{"message":"x","code":"c"}}"#),
            (Some("c".to_string()), "x".to_string())
        );
        assert_eq!(
            parse_error_body(r#"{"detail":"detalhe"}"#),
            (None, "detalhe".to_string())
        );
        assert_eq!(
            parse_error_body("texto puro"),
            (None, "texto puro".to_string())
        );
    }

    /// Servidor TCP cru que envia um evento SSE e depois fica em silêncio,
    /// simulando o modelo "pensando" sem mandar mais bytes.
    fn start_stalled_sse(
        first_chunk: &'static str,
    ) -> (String, Arc<AtomicBool>, thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let release = Arc::new(AtomicBool::new(false));
        let release_worker = Arc::clone(&release);
        let handle = thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut headers = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        headers.extend_from_slice(&buf[..n]);
                        if headers.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
            );
            let chunk = format!("{:x}\r\n{}\r\n", first_chunk.len(), first_chunk);
            let _ = stream.write_all(chunk.as_bytes());
            let _ = stream.flush();
            while !release_worker.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(10));
            }
            let _ = stream.write_all(b"0\r\n\r\n");
        });
        (format!("http://{addr}"), release, handle)
    }

    #[test]
    fn cancelamento_devolve_cancelled_mesmo_com_servidor_em_silencio() {
        let chunk = "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Oi\"}\n\n";
        let (base_url, release, handle) = start_stalled_sse(chunk);
        let client = MaritacaClient::new(
            &base_url,
            "chave-de-teste",
            RetryPolicy {
                max_retries: 0,
                base_delay: Duration::from_millis(1),
                max_delay: Duration::from_millis(1),
            },
        )
        .unwrap();
        let cancel = CancelToken::new();
        let cancel_cb = cancel.clone();
        let mut received = String::new();
        let start = std::time::Instant::now();
        let result = client.stream_response_cancellable(
            &sample_request(),
            &mut |ev| {
                if let StreamEvent::TextDelta(t) = ev {
                    received.push_str(t);
                    cancel_cb.cancel();
                }
            },
            &cancel,
        );
        let elapsed = start.elapsed();
        assert!(matches!(result, Err(ClientError::Cancelled)), "{result:?}");
        assert_eq!(received, "Oi");
        assert!(
            elapsed < Duration::from_secs(3),
            "cancelamento demorou demais: {elapsed:?}"
        );
        release.store(true, Ordering::SeqCst);
        let _ = handle.join();
    }

    #[test]
    fn token_ja_cancelado_nao_faz_requisicao() {
        let client = MaritacaClient::new(
            "http://127.0.0.1:1",
            "k",
            RetryPolicy {
                max_retries: 0,
                base_delay: Duration::from_millis(1),
                max_delay: Duration::from_millis(1),
            },
        )
        .unwrap();
        let cancel = CancelToken::new();
        cancel.cancel();
        let mut called = false;
        let result =
            client.stream_response_cancellable(&sample_request(), &mut |_| called = true, &cancel);
        assert!(matches!(result, Err(ClientError::Cancelled)), "{result:?}");
        assert!(!called);
        assert_eq!(
            ClientError::Cancelled.to_string(),
            "Resposta cancelada pelo usuário."
        );
    }

    #[test]
    fn resposta_completa_nao_vira_cancelada_mesmo_com_token_acionado() {
        let sse = sse_body(&[(
            "response.completed",
            r#"{"type":"response.completed","response":{"id":"resp_c","output":[{"type":"message","id":"msg_1","role":"assistant","content":[{"type":"output_text","text":"Pronto"}]}],"usage":{"input_tokens":5,"output_tokens":2}}}"#,
        )]);
        let server = MockServer::start(vec![(
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            sse,
        )]);
        let client = fast_client(&server.base_url());
        let cancel = CancelToken::new();
        let cancel_cb = cancel.clone();
        // Cancela durante o callback do último evento (quando response.completed
        // já foi processado): a resposta completa deve ser entregue, não descartada.
        let completion = client
            .stream_response_cancellable(
                &sample_request(),
                &mut |ev| {
                    if let StreamEvent::TextDelta(_) = ev {
                        cancel_cb.cancel();
                    }
                },
                &cancel,
            )
            .unwrap();
        assert!(cancel.is_cancelled());
        assert_eq!(completion.text, "Pronto");
        assert_eq!(completion.usage.input_tokens, 5);
        assert_eq!(completion.usage.output_tokens, 2);
    }
}
