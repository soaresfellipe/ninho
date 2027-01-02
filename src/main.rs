use std::io::{self, BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use clap::{Parser, Subcommand};

use ninho::agent::{Agent, AgentConfig, AgentError};
use ninho::client::{LlmClient, MaritacaClient};
use ninho::commands::{self, MessageLevel};
use ninho::config::{self, Config, ConfigOverrides};
use ninho::diagnostico::{self, ClienteComLog, Evento, Log};
use ninho::sanitize::sanitize_terminal;
use ninho::sessions::{
    SessionEntry, SessionStore, clean_old, conversation_messages, format_session_entries,
    session_choice,
};
use ninho::tui;
use ninho::ui::TerminalUi;

mod update;

#[derive(Parser, Debug)]
#[command(
    name = "ninho",
    version,
    args_conflicts_with_subcommands = true,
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

    /// Arquivo local de diagnóstico JSONL (alternativa: NINHO_LOG)
    #[arg(long, global = true, value_name = "ARQUIVO")]
    log: Option<PathBuf>,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Gerencia as sessões salvas no computador
    Sessoes {
        /// Remove as sessões inativas há mais de 30 dias
        #[arg(long = "limpar", required = true)]
        clean: bool,
    },
    /// Gera um rascunho de issue para revisão, sem enviar nada
    RelatarErro,

    /// Atualiza o ninho para a versão mais recente do GitHub Releases
    Atualizar,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    if matches!(cli.comando, Some(Comando::Atualizar)) {
        return match update::run() {
            Ok(message) => {
                println!("{message}");
                ExitCode::SUCCESS
            }
            Err(error) => {
                eprintln!(
                    "erro ao atualizar: {}",
                    sanitize_terminal(&error.to_string())
                );
                ExitCode::FAILURE
            }
        };
    }
    let log_path = cli.log.clone().or_else(|| {
        std::env::var_os("NINHO_LOG")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    });
    if matches!(cli.command, Some(Command::RelatarErro)) {
        return match diagnostico::rascunho(log_path.as_deref()) {
            Ok(texto) => {
                print!("{texto}");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("erro ao ler o log de diagnóstico: {e}");
                ExitCode::from(2)
            }
        };
    }
    let log = match log_path.as_deref().map(Log::novo).transpose() {
        Ok(log) => log,
        Err(e) => {
            eprintln!("erro ao criar o log de diagnóstico: {e}");
            return ExitCode::from(2);
        }
    };
    let status = executar(cli, log.as_ref());
    if let Some(aviso) = log.as_ref().and_then(Log::aviso) {
        eprintln!("aviso: {aviso}");
    }
    status
}

fn executar(cli: Cli, log: Option<&Log>) -> ExitCode {
    let registrar = |evento| {
        if let Some(log) = log {
            log.registrar(evento);
        }
    };
    registrar(Evento::Inicio);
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
            registrar(Evento::ConfiguracaoInvalida);
            eprintln!("erro: {}", sanitize_terminal(&e.to_string()));
            return ExitCode::from(2);
        }
    };

    if let Err(message) = check_api_key(&config, &env) {
        registrar(Evento::ChaveAusente);
        eprintln!("{message}");
        return ExitCode::from(1);
    }

    let client = match MaritacaClient::from_config(&config) {
        Ok(c) => c,
        Err(e) => {
            registrar(Evento::FalhaDeRede);
            eprintln!("erro: {}", sanitize_terminal(&e.to_string()));
            return ExitCode::from(1);
        }
    };
    let agent_config = AgentConfig::from_config(&config, cwd.clone());
    let client: Box<dyn LlmClient> = match log {
        Some(log) => Box::new(ClienteComLog(client, log.clone())),
        None => Box::new(client),
    };
    let mut agent = Agent::new(client, agent_config);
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
            eprintln!("aviso: não há sessões salvas nesta pasta; começando uma conversa nova.");
        } else {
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
    }

    if let Some(prompt) = cli.prompt {
        if prompt.trim().is_empty() {
            registrar(Evento::PromptVazio);
            eprintln!("erro: a tarefa passada em -p/--prompt não pode ser vazia.");
            return ExitCode::from(2);
        }
        let mut ui = TerminalUi::non_interactive(agent.config().show_reasoning);
        return match agent.run_turn(&prompt, &mut ui) {
            Ok(result) => {
                if result.text.trim().is_empty() {
                    registrar(Evento::RespostaVazia);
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

    interactive(agent, &env, &cwd)
}

fn session_error(error: impl std::fmt::Display) -> ExitCode {
    eprintln!("erro de sessão: {}", sanitize_terminal(&error.to_string()));
    ExitCode::from(1)
}

fn pick_session(entries: &[SessionEntry]) -> io::Result<Option<&SessionEntry>> {
    eprintln!("{}", format_session_entries(entries));
    eprintln!("Digite o número da sessão (Enter cancela):");
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    let choice = line.trim();
    if choice.is_empty() {
        return Ok(None);
    }
    session_choice(choice, entries).map(Some)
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

fn print_banner(ui: &mut TerminalUi, agent: &Agent, cwd: &Path) {
    ui.print_banner(
        &agent.config().model,
        commands::effort_label(agent),
        cwd,
        agent.auto_approve(),
        agent.config().show_reasoning,
    );
}

fn interactive(agent: Agent, env: &dyn Fn(&str) -> Option<String>, cwd: &Path) -> ExitCode {
    let stdin_tty = std::io::stdin().is_terminal();
    let stdout_tty = std::io::stdout().is_terminal();
    let dumb = env("TERM").is_some_and(|v| v.eq_ignore_ascii_case("dumb"));
    let plain_forced = env("NINHO_PLAIN").is_some_and(|v| !v.is_empty() && v != "0");
    if stdin_tty && stdout_tty && !dumb && !plain_forced {
        let history_path = config::history_path(env);
        let shared = Arc::new(Mutex::new(agent));
        let outcome = tui::run_tui(shared, cwd, history_path, env);
        println!("{}", outcome.summary);
        if let Some(error) = outcome.error {
            eprintln!("erro: {}", sanitize_terminal(&error));
            return ExitCode::from(1);
        }
        return ExitCode::SUCCESS;
    }
    interactive_text(agent, cwd, stdin_tty)
}

/// Modo texto: entrada por pipe (cada linha vira uma tarefa, sem edição) ou
/// terminal sem tela cheia (`TERM=dumb`, `NINHO_PLAIN=1` ou saída redirecionada).
fn interactive_text(mut agent: Agent, cwd: &Path, stdin_tty: bool) -> ExitCode {
    let mut ui = TerminalUi::interactive(agent.config().show_reasoning);
    print_banner(&mut ui, &agent, cwd);
    show_restored_session(&agent, &mut ui);
    if !stdin_tty {
        ui.set_interactive(false);
        ui.set_can_prompt(false);
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !process_input(trimmed, &mut agent, &mut ui, cwd) {
                break;
            }
        }
        return ExitCode::SUCCESS;
    }
    let stdin = std::io::stdin();
    loop {
        print!("{}", ui.prompt());
        let _ = std::io::stdout().flush();
        let mut line = String::new();
        match stdin.read_line(&mut line) {
            Ok(0) => {
                println!();
                ui.info("Até logo!");
                break;
            }
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if !process_input(trimmed, &mut agent, &mut ui, cwd) {
                    break;
                }
            }
            Err(e) => {
                ui.error(&format!("erro de leitura do terminal: {e}"));
                break;
            }
        }
    }
    ExitCode::SUCCESS
}

/// Trata uma linha digitada no modo texto. Retorna `false` quando o usuário
/// pediu para sair.
fn process_input(line: &str, agent: &mut Agent, ui: &mut TerminalUi, cwd: &Path) -> bool {
    if line.starts_with('/') {
        let result = commands::execute_command(line, agent, cwd, None);
        if result.resumed {
            show_restored_session(agent, ui);
        }
        for message in result.messages {
            match message.level {
                MessageLevel::Info => ui.info(&message.text),
                MessageLevel::Plain => ui.plain(&message.text),
                MessageLevel::Error => ui.error(&message.text),
            }
        }
        if result.cleared {
            ui.reset_cost_tracking();
        }
        return !result.quit;
    }
    if let Err(e) = agent.run_turn(line, ui)
        && !matches!(e, AgentError::Cancelled)
    {
        ui.error(&e.to_string());
    }
    ui.plain("");
    true
}

fn show_restored_session(agent: &Agent, ui: &mut TerminalUi) {
    if agent.history().is_empty() && agent.stats().requests == 0 {
        return;
    }
    for (is_user, text) in conversation_messages(agent.history()) {
        let speaker = if is_user { "Você" } else { "ninho" };
        ui.plain(&format!("{speaker}:\n{text}"));
    }
    ui.info(&format!(
        "Custo acumulado: {}{}",
        ninho::usage::format_brl(agent.stats().cost_brl),
        if agent.stats().cost_known {
            ""
        } else {
            ninho::agent::PARTIAL_COST_NOTE
        }
    ));
}
