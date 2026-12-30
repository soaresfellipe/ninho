use std::io::{self, BufRead, IsTerminal};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use rustyline::error::ReadlineError;

use ninho::agent::{Agent, AgentConfig};
use ninho::client::MaritacaClient;
use ninho::config::{self, Config, ConfigOverrides, ReasoningEffort};
use ninho::sanitize::sanitize_terminal;
use ninho::sessions::{SessionEntry, SessionStore, clean_old};
use ninho::ui::TerminalUi;
use ninho::usage::{format_brl, format_int};

const HELP_TEXT: &str = "\
Comandos:
  /ajuda              mostra esta ajuda
  /modelo [nome]      mostra os modelos disponíveis ou troca o modelo da sessão
  /esforco [nivel]    mostra ou define o esforço de raciocínio (none, minimal, low, medium, high, xhigh ou padrao)
  /raciocinio         mostra ou oculta o raciocínio do modelo
  /auto               liga ou desliga a aprovação automática de write, edit, shell e acesso fora do projeto
  /custo              mostra o uso de tokens e o custo estimado da sessão
  /limpar             apaga a conversa e as estatísticas da sessão
  /sair               encerra o ninho

Dicas:
  • Setas ↑/↓ navegam pelo histórico de comandos.
  • Ctrl+C cancela a linha atual; Ctrl+D ou /sair encerra.
  • Para liberar write, edit, shell e acesso fora do projeto sem confirmação, use /auto ou comece com -y.";

const MODELS_HELP: &str = "\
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

#[derive(Parser, Debug)]
#[command(
    name = "ninho",
    version,
    about = "Agente de código no terminal para os modelos da Maritaca AI",
    long_about = "ninho é um agente de código de terminal que usa os modelos da Maritaca AI \
                  (S5, S5-nano, S5-br-sp e Sabiá 4) para ler, editar e executar comandos no seu projeto."
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    /// Continua a última sessão disponível desta pasta
    #[arg(short = 'c', long = "continuar", conflicts_with = "resume_pick")]
    resume_latest: bool,

    /// Mostra as sessões desta pasta para escolher qual retomar
    #[arg(long = "retomar")]
    resume_pick: bool,

    /// Tarefa para executar e sair (modo não interativo)
    #[arg(short = 'p', long = "prompt", value_name = "TAREFA")]
    prompt: Option<String>,

    /// Modelo da Maritaca (S5, S5-br-sp, S5-nano, sabia-4-thinking, sabia-4, sabiazinho-4)
    #[arg(short = 'm', long, value_name = "MODELO")]
    model: Option<String>,

    /// Esforço de raciocínio: none, minimal, low, medium, high ou xhigh
    #[arg(long, value_name = "NIVEL")]
    effort: Option<String>,

    /// Aprova automaticamente write, edit, shell e acesso fora do projeto, sem pedir confirmação
    #[arg(short = 'y', long = "auto", alias = "yolo")]
    auto_approve: bool,

    /// Mostra o raciocínio do modelo (resumo no S5; texto puro no S5-nano)
    #[arg(long)]
    show_reasoning: bool,

    /// Limite máximo de tokens de saída por resposta
    #[arg(long, value_name = "N")]
    max_output_tokens: Option<u32>,

    /// URL base da API da Maritaca (padrão: https://chat.maritaca.ai/api)
    #[arg(long, value_name = "URL")]
    base_url: Option<String>,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Gerencia as sessões salvas no computador
    Sessoes {
        /// Remove as sessões inativas há mais de 30 dias
        #[arg(long = "limpar", required = true)]
        clean: bool,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let env = |key: &str| std::env::var(key).ok();
    let session_root = config::config_dir(&env).map(|path| path.join("sessoes"));
    if let Some(Command::Sessoes { clean: true }) = cli.command {
        return match session_root.as_deref().map(clean_old).transpose() {
            Ok(count) => {
                println!("Sessões antigas removidas: {}.", count.unwrap_or(0));
                ExitCode::SUCCESS
            }
            Err(e) => session_error(e),
        };
    }

    let overrides = ConfigOverrides {
        model: cli.model.clone(),
        effort: cli.effort.clone(),
        auto_approve: cli.auto_approve,
        show_reasoning: cli.show_reasoning,
        max_output_tokens: cli.max_output_tokens,
        base_url: cli.base_url.clone(),
    };
    let config = match config::resolve(overrides, &env) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("erro: {}", sanitize_terminal(&e.to_string()));
            return ExitCode::from(2);
        }
    };

    if let Err(message) = check_api_key(&config, &env) {
        eprintln!("{message}");
        return ExitCode::from(1);
    }

    let client = match MaritacaClient::from_config(&config) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("erro: {}", sanitize_terminal(&e.to_string()));
            return ExitCode::from(1);
        }
    };
    let agent_config = AgentConfig::from_config(&config, cwd.clone());
    let mut agent = Agent::new(Box::new(client), agent_config);
    if let Some(root) = session_root {
        match SessionStore::new(root, &cwd, config.api_key) {
            Ok(store) => agent.set_session_store(store),
            Err(e) => return session_error(e),
        }
    }
    if cli.resume_latest || cli.resume_pick {
        let entries = match agent.saved_sessions() {
            Ok(entries) => entries,
            Err(e) => return session_error(e),
        };
        if entries.is_empty() {
            return session_error("não há sessões disponíveis nesta pasta.");
        }
        let entry = if cli.resume_pick {
            match pick_session(&entries) {
                Ok(Some(entry)) => entry,
                Ok(None) => return ExitCode::SUCCESS,
                Err(e) => return session_error(e),
            }
        } else {
            &entries[0]
        };
        if let Err(e) = agent.resume(entry, cli.model.is_some()) {
            return session_error(e);
        }
    }

    if let Some(prompt) = cli.prompt {
        if prompt.trim().is_empty() {
            eprintln!("erro: a tarefa passada em -p/--prompt não pode ser vazia.");
            return ExitCode::from(2);
        }
        let mut ui = TerminalUi::non_interactive(agent.config().show_reasoning);
        return match agent.run_turn(&prompt, &mut ui) {
            Ok(result) => {
                if result.text.trim().is_empty() {
                    ui.error("a resposta final do modelo veio vazia (sem texto).");
                    ExitCode::from(1)
                } else {
                    ExitCode::SUCCESS
                }
            }
            Err(e) => {
                ui.error(&e.to_string());
                ExitCode::from(1)
            }
        };
    }

    interactive(&mut agent, &env, &cwd)
}

fn session_error(error: impl std::fmt::Display) -> ExitCode {
    eprintln!("erro de sessão: {}", sanitize_terminal(&error.to_string()));
    ExitCode::from(1)
}

fn pick_session(entries: &[SessionEntry]) -> io::Result<Option<&SessionEntry>> {
    eprintln!("Sessões desta pasta (mais recente primeiro):");
    for (index, entry) in entries.iter().enumerate() {
        eprintln!("  {}. {}", index + 1, sanitize_terminal(&entry.preview));
    }
    eprintln!("Digite o número da sessão (Enter cancela):");
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    let choice = line.trim();
    if choice.is_empty() {
        return Ok(None);
    }
    choice
        .parse::<usize>()
        .ok()
        .and_then(|number| number.checked_sub(1))
        .and_then(|index| entries.get(index))
        .map(Some)
        .ok_or_else(|| io::Error::other("número de sessão inválido."))
}

fn check_api_key(config: &Config, env: &dyn Fn(&str) -> Option<String>) -> Result<(), String> {
    if config.api_key.is_some() {
        return Ok(());
    }
    let config_path = config::primary_config_path(env)
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "~/.config/ninho/config.toml".to_string());
    Err(format!(
        "erro: chave da API não encontrada.\n\n\
         Defina a variável de ambiente MARITACA_API_KEY. No PowerShell, para o seu usuário:\n  \
         [Environment]::SetEnvironmentVariable('MARITACA_API_KEY', '<sua-chave>', 'User')\n\
         e abra um novo terminal.\n\n\
         Ou coloque no arquivo de configuração (ex.: api_key = \"...\"):\n  {config_path}\n\n\
         Crie sua chave em https://plataforma.maritaca.ai/chaves-de-api."
    ))
}

fn effort_label(agent: &Agent) -> &'static str {
    match agent.effective_effort() {
        Some(e) => e.as_str(),
        None => "não se aplica a este modelo",
    }
}

fn print_banner(ui: &mut TerminalUi, agent: &Agent, cwd: &Path) {
    ui.print_banner(
        &agent.config().model,
        effort_label(agent),
        cwd,
        agent.auto_approve(),
        agent.config().show_reasoning,
    );
}

fn interactive(agent: &mut Agent, env: &dyn Fn(&str) -> Option<String>, cwd: &Path) -> ExitCode {
    let mut ui = TerminalUi::interactive(agent.config().show_reasoning);
    print_banner(&mut ui, agent, cwd);
    let history_path = config::history_path(env);
    if let Some(path) = &history_path
        && let Some(parent) = path.parent()
    {
        let _ = std::fs::create_dir_all(parent);
    }

    if !std::io::stdin().is_terminal() {
        // Entrada por pipe: cada linha vira uma tarefa, sem edição de linha.
        ui.set_interactive(false);
        ui.set_can_prompt(false);
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !process_input(trimmed, agent, &mut ui, cwd) {
                break;
            }
        }
        return ExitCode::SUCCESS;
    }

    let mut editor = match rustyline::DefaultEditor::new() {
        Ok(e) => e,
        Err(e) => {
            ui.error(&format!("não foi possível iniciar o editor de linha: {e}"));
            return ExitCode::from(1);
        }
    };
    if let Some(path) = &history_path {
        let _ = editor.load_history(path);
    }
    let prompt = ui.prompt();
    loop {
        match editor.readline(&prompt) {
            Ok(line) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let _ = editor.add_history_entry(trimmed);
                if !process_input(trimmed, agent, &mut ui, cwd) {
                    break;
                }
            }
            Err(ReadlineError::Interrupted) => {
                ui.info("(Ctrl+C: linha cancelada. Use /sair ou Ctrl+D para encerrar.)");
            }
            Err(ReadlineError::Eof) => {
                println!();
                ui.info("Até logo!");
                break;
            }
            Err(e) => {
                ui.error(&format!("erro de leitura do terminal: {e}"));
                break;
            }
        }
    }
    if let Some(path) = &history_path {
        let _ = editor.save_history(path);
    }
    ExitCode::SUCCESS
}

/// Trata uma linha digitada. Retorna `false` quando o usuário pediu para sair.
fn process_input(line: &str, agent: &mut Agent, ui: &mut TerminalUi, cwd: &Path) -> bool {
    if line.starts_with('/') {
        return handle_command(line, agent, ui, cwd);
    }
    if let Err(e) = agent.run_turn(line, ui) {
        ui.error(&e.to_string());
    }
    ui.plain("");
    true
}

fn handle_command(line: &str, agent: &mut Agent, ui: &mut TerminalUi, cwd: &Path) -> bool {
    let mut parts = line.splitn(2, char::is_whitespace);
    let command = parts.next().unwrap_or("");
    let arg = parts.next().unwrap_or("").trim();
    match command {
        "/sair" | "/exit" | "/quit" => {
            ui.info("Até logo!");
            return false;
        }
        "/ajuda" | "/help" | "/?" => ui.plain(HELP_TEXT),
        "/modelo" | "/model" => {
            if arg.is_empty() {
                ui.plain(&format!(
                    "Modelo atual: {} (raciocínio: {})\n\n{MODELS_HELP}",
                    agent.config().model,
                    effort_label(agent)
                ));
            } else {
                if arg.split_whitespace().count() > 1 {
                    ui.error(&format!(
                        "Informe apenas o nome do modelo, sem espaços (ex.: /modelo S5-nano). Recebido: \"{arg}\"."
                    ));
                    return true;
                }
                agent.set_model(arg);
                ui.info(&format!(
                    "Modelo alterado para {} (raciocínio: {}).",
                    agent.config().model,
                    effort_label(agent)
                ));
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
                ui.plain(&format!(
                    "Esforço de raciocínio: {current}\nOpções: none, minimal, low, medium, high, xhigh ou padrao (para voltar ao padrão do modelo).\nVale para modelos S5; o S5 usa xhigh quando nada é definido."
                ));
            } else if matches!(arg.to_lowercase().as_str(), "padrao" | "padrão" | "default") {
                agent.set_reasoning_effort(None);
                ui.info(&format!(
                    "Esforço de raciocínio: padrão do modelo ({}).",
                    effort_label(agent)
                ));
            } else if let Some(effort) = ReasoningEffort::parse(arg) {
                agent.set_reasoning_effort(Some(effort));
                ui.info(&format!(
                    "Esforço de raciocínio alterado para {}.",
                    effort.as_str()
                ));
            } else {
                ui.error(&format!(
                    "Esforço inválido: \"{arg}\". Use none, minimal, low, medium, high, xhigh ou padrao."
                ));
            }
        }
        "/raciocinio" | "/reasoning" => {
            let show = !agent.config().show_reasoning;
            agent.set_show_reasoning(show);
            ui.set_show_reasoning(show);
            ui.info(if show {
                "Raciocínio visível: ligado (resumo no S5; texto puro no S5-nano)."
            } else {
                "Raciocínio visível: desligado."
            });
        }
        "/auto" => {
            let auto = !agent.auto_approve();
            agent.set_auto_approve(auto);
            ui.info(if auto {
                "Modo automático ligado: write, edit, shell e acesso fora do projeto rodam sem confirmação."
            } else {
                "Modo automático desligado: write, edit, shell e acesso fora do projeto pedem confirmação."
            });
        }
        "/limpar" | "/clear" => {
            agent.reset();
            ui.reset_cost_tracking();
            ui.info(&format!(
                "Conversa e estatísticas zeradas. Modelo: {}.",
                agent.config().model
            ));
        }
        "/custo" | "/stats" => {
            ui.plain(&format_session_stats(agent, cwd));
        }
        other => {
            ui.error(&format!(
                "Comando desconhecido: {other}. Use /ajuda para ver os comandos."
            ));
        }
    }
    true
}

fn format_session_stats(agent: &Agent, _cwd: &Path) -> String {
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
        tokens = "nenhum token usado ainda".to_string();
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
            " (parcial: modelo sem preço tabelado)"
        }
    )
}
