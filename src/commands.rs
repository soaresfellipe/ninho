//! Comandos `/` da sessão interativa, independentes da apresentação: a saída
//! é devolvida como mensagens para o modo texto (`TerminalUi`) ou para a
//! interface em tela cheia.

use std::path::Path;

use crate::agent::{Agent, PARTIAL_COST_NOTE};
use crate::config::ReasoningEffort;
use crate::sessions::{format_session_entries, session_choice};
use crate::usage::{format_brl, format_int};

pub const HELP_TEXT: &str = "\
Comandos:
  /ajuda              mostra esta ajuda
  /modelo [nome]      mostra os modelos disponíveis ou troca o modelo da sessão
  /esforco [nivel]    mostra ou define o esforço de raciocínio (none, minimal, low, medium, high, xhigh ou padrao)
  /raciocinio         mostra ou oculta o raciocínio do modelo
  /auto               liga ou desliga a aprovação automática de write, edit, shell e acesso fora do projeto
  /mouse              liga ou desliga a captura do mouse na tela cheia (para copiar texto)
  /custo              mostra o uso de tokens e o custo estimado da sessão
  /compactar [foco]   resume os turnos antigos e mantém os recentes por inteiro
  /sessoes [número]   lista as sessões desta pasta ou retoma a escolhida
  /nova               começa uma conversa nova sem apagar a anterior
  /limpar             limpa a tela e começa uma conversa nova
  /sair               encerra o ninho

Acesso:
  • write, edit, shell e caminhos fora do projeto pedem confirmação antes de rodar:
    Sim (uma vez), Sim, liberar nesta sessão ou Não. A prévia mostra o diff ou o comando.
  • -y, --auto ou /auto liberam tudo nesta sessão; /auto desliga de novo.
  • Caminhos fora do projeto aparecem com aviso explícito na prévia de confirmação.

Teclado:
  • Enter envia; Ctrl+J, Alt+Enter, Shift+Enter ou \\ + Enter quebram a linha.
  • ↑/↓ percorrem o histórico quando a entrada tem uma linha só; com várias, movem o cursor.
  • Tab aceita o autocompletar de / comandos e @ arquivos; ↑/↓ escolhem na lista; Esc fecha.
  • Com o menu / aberto no meio de um texto, Enter completa o comando sem enviar nem apagar o resto.
  • Esc cancela a resposta em andamento; Ctrl+C limpa a linha e, duas vezes seguidas, encerra.
  • Ctrl+D com a entrada vazia encerra. PageUp/PageDown e a roda do mouse rolam a conversa; End volta ao fim.
  • Para copiar texto no Windows Terminal: Shift + arrastar; ou use /mouse para desligar a captura do mouse e arrastar normalmente.";

pub const MODELS_HELP: &str = "\
Modelos disponíveis:
  S5                mais inteligente; 1M de contexto; raciocínio criptografado (padrão)
  S5-br-sp          igual ao S5, com processamento 100% no Brasil (30% mais caro)
  S5-nano           compacto e barato; 256K de contexto; raciocínio em texto puro
  sabia-4-thinking  geração anterior com raciocínio; 1M de contexto
  sabia-4           geração anterior para uso geral; 128K de contexto
  sabiazinho-4      geração anterior, rápido e barato; 128K de contexto

Preços (R$ por 1M de tokens, entrada/saída):
  S5 0,50/2,50 · S5-br-sp 0,65/3,25 · S5-nano 0,10/0,60
  sabia-4-thinking 5,00/40,00 · sabia-4 5,00/20,00 · sabiazinho-4 1,00/4,00";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageLevel {
    Info,
    Plain,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub level: MessageLevel,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandResult {
    pub messages: Vec<Message>,
    pub quit: bool,
    pub cleared: bool,
    pub resumed: bool,
    pub toggle_mouse: bool,
}

impl CommandResult {
    fn info(mut self, text: impl Into<String>) -> Self {
        self.messages.push(Message {
            level: MessageLevel::Info,
            text: text.into(),
        });
        self
    }

    fn plain(mut self, text: impl Into<String>) -> Self {
        self.messages.push(Message {
            level: MessageLevel::Plain,
            text: text.into(),
        });
        self
    }

    fn error(mut self, text: impl Into<String>) -> Self {
        self.messages.push(Message {
            level: MessageLevel::Error,
            text: text.into(),
        });
        self
    }
}

pub fn effort_label(agent: &Agent) -> &'static str {
    match agent.effective_effort() {
        Some(e) => e.as_str(),
        None => "não se aplica a este modelo",
    }
}

pub const NOTHING_TO_COMPACT: &str = "Ainda não há turnos antigos para compactar.";

pub fn compaction_instructions(line: &str) -> Option<&str> {
    let mut parts = line.trim().splitn(2, char::is_whitespace);
    (parts.next()? == "/compactar").then(|| parts.next().unwrap_or("").trim())
}

/// Executa um comando `/`. `mouse_captured`: `None` fora da tela cheia;
/// `Some(estado)` na interface interativa, onde `/mouse` alterna a captura.
pub fn execute_command(
    line: &str,
    agent: &mut Agent,
    cwd: &Path,
    mouse_captured: Option<bool>,
) -> CommandResult {
    let mut parts = line.splitn(2, char::is_whitespace);
    let command = parts.next().unwrap_or("");
    let arg = parts.next().unwrap_or("").trim();
    match command {
        "/sair" | "/exit" | "/quit" => CommandResult {
            quit: true,
            ..CommandResult::default().info("Até logo!")
        },
        "/ajuda" | "/help" | "/?" => CommandResult::default().plain(HELP_TEXT),
        "/modelo" | "/model" => {
            if arg.is_empty() {
                CommandResult::default().plain(format!(
                    "Modelo atual: {} (raciocínio: {})\n\n{MODELS_HELP}",
                    agent.config().model,
                    effort_label(agent)
                ))
            } else if arg.split_whitespace().count() > 1 {
                CommandResult::default().error(format!(
                    "Informe apenas o nome do modelo, sem espaços (ex.: /modelo S5-nano). Recebido: \"{arg}\"."
                ))
            } else {
                agent.set_model(arg);
                CommandResult::default().info(format!(
                    "Modelo alterado para {} (raciocínio: {}).",
                    agent.config().model,
                    effort_label(agent)
                ))
            }
        }
        "/esforco" | "/effort" => {
            if arg.is_empty() {
                let current = match agent.config().reasoning_effort {
                    Some(e) => e.as_str().to_string(),
                    None if agent.effective_effort().is_some() => {
                        "padrão do servidor (xhigh no S5)".to_string()
                    }
                    None => "padrão do modelo".to_string(),
                };
                CommandResult::default().plain(format!(
                    "Esforço de raciocínio: {current}\nOpções: none, minimal, low, medium, high, xhigh ou padrao (para voltar ao padrão do modelo).\nVale para modelos S5; o S5 usa xhigh quando nada é definido."
                ))
            } else if matches!(arg.to_lowercase().as_str(), "padrao" | "padrão" | "default") {
                agent.set_reasoning_effort(None);
                CommandResult::default().info(format!(
                    "Esforço de raciocínio: padrão do modelo ({}).",
                    effort_label(agent)
                ))
            } else if let Some(effort) = ReasoningEffort::parse(arg) {
                agent.set_reasoning_effort(Some(effort));
                CommandResult::default()
                    .info(format!("Esforço de raciocínio alterado para {}.", effort.as_str()))
            } else {
                CommandResult::default().error(format!(
                    "Esforço inválido: \"{arg}\". Use none, minimal, low, medium, high, xhigh ou padrao."
                ))
            }
        }
        "/raciocinio" | "/reasoning" => {
            let show = !agent.config().show_reasoning;
            agent.set_show_reasoning(show);
            CommandResult::default().info(if show {
                "Raciocínio visível: ligado (resumo no S5; texto puro no S5-nano)."
            } else {
                "Raciocínio visível: desligado."
            })
        }
        "/auto" => {
            let auto = !agent.auto_approve();
            agent.set_auto_approve(auto);
            CommandResult::default().info(if auto {
                "Modo automático ligado: write, edit, shell e acesso fora do projeto rodam sem confirmação."
            } else {
                "Modo automático desligado: write, edit, shell e acesso fora do projeto pedem confirmação."
            })
        }
        "/mouse" => match mouse_captured {
            None => CommandResult::default().info(
                "A captura do mouse só existe na interface em tela cheia. Aqui o terminal cuida da seleção e da cópia.",
            ),
            Some(true) => CommandResult {
                toggle_mouse: true,
                ..CommandResult::default().info(
                    "Captura do mouse desligada: arraste para selecionar e copiar normalmente. Use /mouse para religar a rolagem pela roda.",
                )
            },
            Some(false) => CommandResult {
                toggle_mouse: true,
                ..CommandResult::default().info(
                    "Captura do mouse ligada: a roda do mouse rola a conversa. Para copiar no Windows Terminal, use Shift + arrastar.",
                )
            },
        },
        "/limpar" | "/clear" => {
            agent.reset();
            CommandResult {
                cleared: true,
                ..CommandResult::default().info(format!(
                    "Conversa e estatísticas zeradas. Modelo: {}.",
                    agent.config().model
                ))
            }
        }
        "/nova" => {
            agent.reset();
            CommandResult {
                cleared: true,
                ..CommandResult::default().info("Conversa nova. A anterior continua salva.")
            }
        }
        "/sessoes" => session_command(agent, arg),
        "/custo" | "/stats" => CommandResult::default().plain(format_session_stats(agent, cwd)),
        other => CommandResult::default().error(format!(
            "Comando desconhecido: {other}. Use /ajuda para ver os comandos."
        )),
    }
}

fn session_command(agent: &mut Agent, arg: &str) -> CommandResult {
    let result = CommandResult::default();
    let entries = match agent.saved_sessions() {
        Ok(entries) => entries,
        Err(error) => return result.error(format!("Não foi possível listar as sessões: {error}")),
    };
    if entries.is_empty() {
        return result.info("Não há outras sessões disponíveis nesta pasta.");
    }
    if arg.is_empty() {
        return result.info(format!(
            "{}\nDigite /sessoes seguido do número para retomar.",
            format_session_entries(&entries),
        ));
    }
    match session_choice(arg, &entries).and_then(|entry| agent.resume(entry, false)) {
        Ok(()) => CommandResult {
            resumed: true,
            ..result.info("Sessão retomada. O custo acumulado foi restaurado.")
        },
        Err(error) => result.error(format!("Não foi possível retomar a sessão: {error}")),
    }
}

pub fn format_session_stats(agent: &Agent, _cwd: &Path) -> String {
    let stats = agent.stats();
    let usage = &stats.usage;
    let mut tokens = format!(
        "{} entrada{} · {} saída{}",
        format_int(usage.input_tokens),
        if usage.cached_tokens > 0 {
            format!(" ({} em cache)", format_int(usage.cached_tokens))
        } else {
            String::new()
        },
        format_int(usage.output_tokens),
        if usage.reasoning_tokens > 0 {
            format!(" ({} de raciocínio)", format_int(usage.reasoning_tokens))
        } else {
            String::new()
        }
    );
    if usage.total_tokens() == 0 {
        tokens = if stats.cost_known {
            "nenhum token usado ainda"
        } else {
            "nenhum token contabilizado"
        }
        .to_string();
    }
    format!(
        "Sessão atual\n  Modelo: {} (raciocínio: {})\n  Requisições ao modelo: {}\n  Tokens: {}\n  Custo estimado: {}{}",
        agent.config().model,
        effort_label(agent),
        stats.requests,
        tokens,
        format_brl(stats.cost_brl),
        if stats.cost_known {
            ""
        } else {
            PARTIAL_COST_NOTE
        }
    )
}

/// Resumo curto impresso no terminal normal ao encerrar a sessão (inclusive
/// quando a interface em tela cheia é fechada).
pub fn format_session_summary(agent: &Agent) -> String {
    format_session_summary_from(agent.stats())
}

/// Como `format_session_summary`, a partir das estatísticas já copiadas
/// (usado ao sair sem depender do agente, que pode estar ocupado numa thread).
pub fn format_session_summary_from(stats: &crate::agent::SessionStats) -> String {
    let usage = &stats.usage;
    if stats.cost_known && stats.requests == 0 && usage.total_tokens() == 0 {
        return "Sessão encerrada · nenhum token usado.".to_string();
    }
    let tokens = format!(
        "{} tokens ({} entrada · {} saída)",
        format_int(usage.total_tokens()),
        format_int(usage.input_tokens),
        format_int(usage.output_tokens),
    );
    format!(
        "Sessão encerrada · {} {} · {} · custo estimado {}{}",
        stats.requests,
        if stats.requests == 1 {
            "resposta"
        } else {
            "respostas"
        },
        tokens,
        format_brl(stats.cost_brl),
        if stats.cost_known {
            ""
        } else {
            PARTIAL_COST_NOTE
        }
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{AgentConfig, ScriptedClient};
    use std::path::PathBuf;
    use std::time::Duration;

    #[test]
    fn resumo_de_cancelamento_sem_usage_mostra_custo_parcial() {
        let summary = format_session_summary_from(&crate::agent::SessionStats {
            cost_known: false,
            ..crate::agent::SessionStats::new()
        });
        assert!(
            summary.contains("0 respostas") && summary.contains("parcial"),
            "{summary}"
        );
    }

    fn agent(model: &str) -> Agent {
        let cwd = PathBuf::from(".");
        let config = AgentConfig {
            model: model.to_string(),
            reasoning_effort: None,
            max_output_tokens: None,
            show_reasoning: false,
            auto_approve: false,
            cwd: cwd.clone(),
            shell_timeout: Duration::from_secs(5),
            instructions: String::new(),
            max_iterations: 2,
            compact_threshold_percent: crate::config::DEFAULT_COMPACT_THRESHOLD_PERCENT,
        };
        Agent::new(Box::new(ScriptedClient::new(vec![])), config)
    }

    #[test]
    fn modelo_e_esforco_mudam_a_configuracao() {
        let mut a = agent("S5");
        assert_eq!(effort_label(&a), "xhigh");
        let r = execute_command("/modelo sabia-4", &mut a, Path::new("."), None);
        assert_eq!(r.messages[0].level, MessageLevel::Info);
        assert_eq!(a.config().model, "sabia-4");
        assert_eq!(effort_label(&a), "não se aplica a este modelo");
        let r = execute_command("/esforco high", &mut a, Path::new("."), None);
        assert!(r.messages[0].text.contains("high"));
        let r = execute_command("/esforco invalido", &mut a, Path::new("."), None);
        assert_eq!(r.messages[0].level, MessageLevel::Error);
        let r = execute_command("/modelo a b", &mut a, Path::new("."), None);
        assert_eq!(r.messages[0].level, MessageLevel::Error);
    }

    #[test]
    fn sair_ajuda_limpar_e_desconhecido() {
        let mut a = agent("S5");
        assert!(execute_command("/sair", &mut a, Path::new("."), None).quit);
        assert!(execute_command("/exit", &mut a, Path::new("."), None).quit);
        let help = execute_command("/ajuda", &mut a, Path::new("."), None);
        assert!(help.messages[0].text.contains("/mouse"));
        assert!(help.messages[0].text.contains("Shift + arrastar"));
        assert!(
            help.messages[0].text.contains("Acesso:"),
            "{}",
            help.messages[0].text
        );
        assert!(
            help.messages[0]
                .text
                .contains("caminhos fora do projeto pedem confirmação"),
            "{}",
            help.messages[0].text
        );
        assert!(help.messages[0].text.contains("--auto"));
        let cleared = execute_command("/limpar", &mut a, Path::new("."), None);
        assert!(cleared.cleared);
        let unknown = execute_command("/nada", &mut a, Path::new("."), None);
        assert_eq!(unknown.messages[0].level, MessageLevel::Error);
    }

    #[test]
    fn mouse_alterna_apenas_na_tela_cheia() {
        let mut a = agent("S5");
        let plain = execute_command("/mouse", &mut a, Path::new("."), None);
        assert!(!plain.toggle_mouse);
        assert!(plain.messages[0].text.contains("tela cheia"));
        let on = execute_command("/mouse", &mut a, Path::new("."), Some(true));
        assert!(on.toggle_mouse);
        assert!(on.messages[0].text.contains("desligada"));
        let off = execute_command("/mouse", &mut a, Path::new("."), Some(false));
        assert!(off.toggle_mouse);
        assert!(off.messages[0].text.contains("ligada"));
    }

    #[test]
    fn auto_raciocinio_e_custo() {
        let mut a = agent("S5");
        assert!(!a.config().show_reasoning);
        execute_command("/raciocinio", &mut a, Path::new("."), None);
        assert!(a.config().show_reasoning);
        execute_command("/auto", &mut a, Path::new("."), None);
        assert!(a.auto_approve());
        let stats = execute_command("/custo", &mut a, Path::new("."), None);
        assert!(stats.messages[0].text.contains("nenhum token usado"));
        assert!(format_session_summary(&a).contains("nenhum token usado"));
    }
}
