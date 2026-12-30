//! Apresentação no terminal: streaming de texto, raciocínio, ferramentas,
//! confirmações e uso de tokens/custo.

use std::io::{IsTerminal, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crate::agent::{ApprovalDecision, PARTIAL_COST_NOTE, SessionStats, Ui};
use crate::client::CancelToken;
use crate::sanitize::sanitize_terminal;
use crate::tools::ToolOutcome;
use crate::usage::{format_brl, format_int};

const RESET: &str = "\x1b[0m";
const BOLD: &str = "\x1b[1m";
const DIM: &str = "\x1b[2m";
const ITALIC: &str = "\x1b[3m";
const CYAN: &str = "\x1b[36m";
const GREEN: &str = "\x1b[32m";
const RED: &str = "\x1b[31m";
const YELLOW: &str = "\x1b[33m";
const MAGENTA: &str = "\x1b[35m";

fn colors_enabled_for(tty: bool, env: &dyn Fn(&str) -> Option<String>) -> bool {
    if !tty {
        return false;
    }
    if env("NO_COLOR").is_some_and(|v| !v.is_empty()) {
        return false;
    }
    if env("TERM").is_some_and(|v| v == "dumb") {
        return false;
    }
    true
}

fn style(enabled: bool, code: &str, text: &str) -> String {
    if enabled {
        format!("{code}{text}{RESET}")
    } else {
        text.to_string()
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let head: String = s.chars().take(max).collect();
        format!("{head}…")
    }
}

struct Spinner {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    active: bool,
}

impl Spinner {
    fn start(label: &'static str, to_stderr: bool, enabled: bool) -> Self {
        if !enabled {
            return Self {
                stop: Arc::new(AtomicBool::new(true)),
                handle: None,
                active: false,
            };
        }
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            let frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
            let mut i = 0usize;
            while !stop_clone.load(Ordering::Relaxed) {
                let frame = frames[i % frames.len()];
                if to_stderr {
                    eprint!("\r\x1b[2K{frame} {label}");
                    let _ = std::io::stderr().flush();
                } else {
                    print!("\r\x1b[2K{frame} {label}");
                    let _ = std::io::stdout().flush();
                }
                i += 1;
                thread::sleep(Duration::from_millis(90));
            }
        });
        Self {
            stop,
            handle: Some(handle),
            active: true,
        }
    }

    fn stop(&mut self) {
        if let Some(handle) = self.handle.take() {
            self.stop.store(true, Ordering::Relaxed);
            let _ = handle.join();
            if self.active {
                print!("\r\x1b[2K");
                let _ = std::io::stdout().flush();
            }
        }
    }
}

impl Drop for Spinner {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutputMode {
    Idle,
    Reasoning,
    Text,
}

pub struct TerminalUi {
    text_out: Box<dyn Write + Send>,
    status_out: Box<dyn Write + Send>,
    text_color: bool,
    status_color: bool,
    spinner_enabled: bool,
    interactive: bool,
    can_prompt: bool,
    show_reasoning: bool,
    mode: OutputMode,
    spinner: Option<Spinner>,
    last_session_cost: f64,
}

impl TerminalUi {
    pub fn interactive(show_reasoning: bool) -> Self {
        let stdout_tty = std::io::stdout().is_terminal();
        let color = colors_enabled_for(stdout_tty, &|k| std::env::var(k).ok());
        Self {
            text_out: Box::new(std::io::stdout()),
            status_out: Box::new(std::io::stdout()),
            text_color: color,
            status_color: color,
            spinner_enabled: stdout_tty && color,
            interactive: true,
            can_prompt: true,
            show_reasoning,
            mode: OutputMode::Idle,
            spinner: None,
            last_session_cost: 0.0,
        }
    }

    pub fn non_interactive(show_reasoning: bool) -> Self {
        let stdin_tty = std::io::stdin().is_terminal();
        let stdout_tty = std::io::stdout().is_terminal();
        let stderr_tty = std::io::stderr().is_terminal();
        Self {
            text_out: Box::new(std::io::stdout()),
            status_out: Box::new(std::io::stderr()),
            text_color: colors_enabled_for(stdout_tty, &|k| std::env::var(k).ok()),
            status_color: colors_enabled_for(stderr_tty, &|k| std::env::var(k).ok()),
            spinner_enabled: false,
            interactive: false,
            can_prompt: stdin_tty,
            show_reasoning,
            mode: OutputMode::Idle,
            spinner: None,
            last_session_cost: 0.0,
        }
    }

    /// Construtor para testes, com saídas capturáveis.
    #[cfg(test)]
    fn with_sinks(
        text_out: Box<dyn Write + Send>,
        status_out: Box<dyn Write + Send>,
        interactive: bool,
        can_prompt: bool,
        color: bool,
    ) -> Self {
        Self {
            text_out,
            status_out,
            text_color: color,
            status_color: color,
            spinner_enabled: false,
            interactive,
            can_prompt,
            show_reasoning: true,
            mode: OutputMode::Idle,
            spinner: None,
            last_session_cost: 0.0,
        }
    }

    pub fn show_reasoning(&self) -> bool {
        self.show_reasoning
    }

    pub fn set_show_reasoning(&mut self, show: bool) {
        self.show_reasoning = show;
    }

    pub fn set_interactive(&mut self, interactive: bool) {
        self.interactive = interactive;
    }

    pub fn set_can_prompt(&mut self, can_prompt: bool) {
        self.can_prompt = can_prompt;
    }

    pub fn reset_cost_tracking(&mut self) {
        self.last_session_cost = 0.0;
    }

    /// Texto do prompt interativo, com cor quando o terminal permite.
    pub fn prompt(&self) -> String {
        if self.text_color {
            format!("{BOLD}{CYAN}›{RESET} ")
        } else {
            "› ".to_string()
        }
    }

    /// Escreve no fluxo de status sem estilização (ajuda, listas).
    pub fn plain(&mut self, msg: &str) {
        self.finish_line();
        let clean = sanitize_terminal(msg);
        self.write_status_line(&clean);
    }

    fn stop_spinner(&mut self) {
        if let Some(mut spinner) = self.spinner.take() {
            spinner.stop();
        }
    }

    /// Encerra a linha atual (se houver texto ou raciocínio em andamento).
    fn finish_line(&mut self) {
        if self.mode != OutputMode::Idle {
            if self.mode == OutputMode::Reasoning && !self.interactive {
                // Fora do modo interativo o raciocínio vai para o stderr.
                let _ = self.status_out.write_all(b"\n");
                let _ = self.status_out.flush();
            } else {
                let _ = self.text_out.write_all(b"\n");
                let _ = self.text_out.flush();
            }
            self.mode = OutputMode::Idle;
        }
    }

    fn write_status_line(&mut self, line: &str) {
        let _ = self.status_out.write_all(line.as_bytes());
        let _ = self.status_out.write_all(b"\n");
        let _ = self.status_out.flush();
    }

    /// Mensagem informativa (dica, comando executado, etc.).
    pub fn info(&mut self, msg: &str) {
        self.finish_line();
        let clean = sanitize_terminal(msg);
        let styled = style(self.status_color, DIM, &clean);
        self.write_status_line(&styled);
    }

    /// Mensagem de erro.
    pub fn error(&mut self, msg: &str) {
        self.finish_line();
        let clean = sanitize_terminal(msg);
        let prefix = style(self.status_color, &format!("{BOLD}{RED}"), "erro:");
        let body = style(self.status_color, RED, &clean);
        self.write_status_line(&format!("{prefix} {body}"));
    }

    pub fn print_banner(
        &mut self,
        model: &str,
        effort_label: &str,
        cwd: &Path,
        auto_approve: bool,
        show_reasoning: bool,
    ) {
        let c = self.status_color;
        let model = sanitize_terminal(model);
        let effort_label = sanitize_terminal(effort_label);
        let cwd_display = sanitize_terminal(&cwd.display().to_string());
        let title = style(c, &format!("{BOLD}{CYAN}"), "ninho");
        let subtitle = style(c, DIM, "agente de código para modelos Maritaca AI");
        self.write_status_line(&format!("{title} · {subtitle}"));
        let auto_label = if auto_approve {
            "ligado (-y)"
        } else {
            "desligado"
        };
        let reasoning_label = if show_reasoning {
            "mostrando"
        } else {
            "oculto"
        };
        self.write_status_line(&format!(
            "{} {} · {} {} · {} {} · {} {}",
            style(c, DIM, "modelo:"),
            style(c, &format!("{BOLD}{GREEN}"), &model),
            style(c, DIM, "raciocínio:"),
            style(c, &format!("{BOLD}{MAGENTA}"), &effort_label),
            style(c, DIM, "auto:"),
            style(c, &format!("{BOLD}{YELLOW}"), auto_label),
            style(c, DIM, "raciocínio visível:"),
            style(c, &format!("{BOLD}{YELLOW}"), reasoning_label),
        ));
        self.write_status_line(&format!("{} {}", style(c, DIM, "diretório:"), cwd_display));
        self.write_status_line(&style(
            c,
            DIM,
            "Digite a tarefa ou /ajuda para ver os comandos. Ctrl+C cancela a linha; Ctrl+D ou /sair encerra.",
        ));
    }
}

impl Ui for TerminalUi {
    fn can_prompt(&self) -> bool {
        self.can_prompt
    }

    fn on_request_start(&mut self) -> CancelToken {
        self.finish_line();
        let enabled = self.spinner_enabled && self.interactive;
        self.spinner = Some(Spinner::start("pensando…", !self.interactive, enabled));
        CancelToken::new()
    }

    fn on_text_delta(&mut self, text: &str) {
        self.stop_spinner();
        if self.mode != OutputMode::Text {
            // Ao trocar de raciocínio para texto, encerra a linha de raciocínio
            // no mesmo fluxo em que ela foi escrita (stdout no interativo,
            // stderr no não interativo) antes de começar o texto.
            if self.mode == OutputMode::Reasoning {
                if self.interactive {
                    let _ = self.text_out.write_all(b"\n");
                    let _ = self.text_out.flush();
                } else {
                    let _ = self.status_out.write_all(b"\n");
                    let _ = self.status_out.flush();
                }
            }
            self.mode = OutputMode::Text;
        }
        let clean = sanitize_terminal(text);
        let _ = self.text_out.write_all(clean.as_bytes());
        let _ = self.text_out.flush();
    }

    fn on_reasoning_delta(&mut self, text: &str) {
        if !self.show_reasoning {
            return;
        }
        self.stop_spinner();
        if self.mode != OutputMode::Reasoning {
            if self.mode == OutputMode::Text {
                // O texto vai para text_out; encerra a linha antes do raciocínio.
                let _ = self.text_out.write_all(b"\n");
                let _ = self.text_out.flush();
            }
            self.mode = OutputMode::Reasoning;
            let prefix = style(self.status_color, &format!("{DIM}{ITALIC}"), "· pensando: ");
            let _ = self.status_out.write_all(prefix.as_bytes());
        }
        let clean = sanitize_terminal(text);
        let styled = style(self.status_color, &format!("{DIM}{ITALIC}"), &clean);
        let _ = self.status_out.write_all(styled.as_bytes());
        let _ = self.status_out.flush();
    }

    fn on_step_end(&mut self) {
        self.stop_spinner();
        self.finish_line();
    }

    fn on_tool_call(&mut self, description: &str) {
        self.finish_line();
        let clean = sanitize_terminal(description);
        let dot = style(self.status_color, &format!("{BOLD}{CYAN}"), "●");
        let text = style(self.status_color, BOLD, &clean);
        let _ = self.status_out.write_all(b"\n");
        self.write_status_line(&format!("{dot} {text}"));
    }

    fn on_tool_result(&mut self, name: &str, outcome: &ToolOutcome) {
        let lines = summarize_tool_result(name, outcome);
        let color = if outcome.success { GREEN } else { RED };
        for (i, line) in lines.iter().enumerate() {
            let prefix = if i == 0 { "  ⎿ " } else { "    " };
            let styled = style(self.status_color, &format!("{DIM}{color}"), line);
            self.write_status_line(&format!("{prefix}{styled}"));
        }
    }

    fn approve(&mut self, _name: &str, description: &str, preview: &str) -> ApprovalDecision {
        self.finish_line();
        let c = self.status_color;
        let description = sanitize_terminal(description);
        let header = style(
            c,
            &format!("{BOLD}{YELLOW}"),
            &format!("┌─ confirmação: {description}"),
        );
        self.write_status_line(&header);
        for line in preview.lines() {
            let clean = sanitize_terminal(line);
            let body = style(c, DIM, &clean);
            self.write_status_line(&format!("{} {body}", style(c, DIM, "│")));
        }
        self.write_status_line(&style(c, DIM, "└─"));
        let prompt = format!(
            "{} {}{}{} ",
            style(c, &format!("{BOLD}{YELLOW}"), "Permitir?"),
            style(c, DIM, "[s] sim · [n] não · [a] sempre nesta sessão ›"),
            "",
            ""
        );
        let _ = self.status_out.write_all(prompt.as_bytes());
        let _ = self.status_out.flush();
        let mut answer = String::new();
        let read = std::io::stdin().read_line(&mut answer);
        let decision = match read {
            Ok(0) | Err(_) => ApprovalDecision::Deny,
            Ok(_) => match answer.trim().to_lowercase().as_str() {
                "s" | "sim" | "y" | "yes" => ApprovalDecision::Allow,
                "a" | "sempre" | "all" | "always" => ApprovalDecision::AlwaysAllow,
                _ => ApprovalDecision::Deny,
            },
        };
        let feedback = match decision {
            ApprovalDecision::Allow => style(c, GREEN, "  permitido"),
            ApprovalDecision::AlwaysAllow => style(
                c,
                GREEN,
                "  permitido; write, edit, shell e acesso fora do projeto liberados nesta sessão",
            ),
            ApprovalDecision::Deny => style(c, RED, "  negado"),
        };
        self.write_status_line(&feedback);
        decision
    }

    fn on_usage(&mut self, usage: &crate::usage::TokenUsage, session: &SessionStats) {
        let round_cost = (session.cost_brl - self.last_session_cost).max(0.0);
        self.last_session_cost = session.cost_brl;
        let line = format_usage_line(usage, session, round_cost);
        let styled = style(self.status_color, DIM, &format!("  · {line}"));
        self.write_status_line(&styled);
    }

    fn on_incomplete(&mut self) {
        let msg = style(
            self.status_color,
            YELLOW,
            "  ! a resposta terminou incompleta (limite de tokens atingido?). Tente aumentar max_output_tokens ou reduzir o reasoning_effort.",
        );
        self.write_status_line(&msg);
    }

    fn on_notice(&mut self, message: &str) {
        self.info(message);
    }
}

/// Primeiras linhas do resultado de uma ferramenta para exibir no terminal.
/// O conteúdo vem de arquivos e comandos, então é higienizado antes de ir à tela.
pub fn summarize_tool_result(name: &str, outcome: &ToolOutcome) -> Vec<String> {
    let sanitized = sanitize_terminal(&outcome.content);
    let content = sanitized.trim();
    if content.is_empty() {
        return vec![if outcome.success {
            "(ok)".to_string()
        } else {
            "(erro)".to_string()
        }];
    }
    if outcome.success {
        let first = content.lines().next().unwrap_or("").trim();
        if name == "read" && first.contains('|') {
            let count = content.lines().filter(|l| l.contains('|')).count();
            return vec![format!("{count} linhas lidas")];
        }
        if name == "shell" {
            let last = content.lines().last().unwrap_or("").trim();
            if last.starts_with("[código") || last.starts_with("[tempo") {
                return vec![format!("{} · {last}", truncate_chars(first, 90))];
            }
        }
        vec![truncate_chars(first, 110)]
    } else {
        content
            .lines()
            .take(3)
            .map(|l| truncate_chars(l.trim_end(), 130))
            .collect()
    }
}

/// Linha de uso de tokens e custo de uma resposta do modelo, com o acumulado da sessão.
pub fn format_usage_line(
    usage: &crate::usage::TokenUsage,
    session: &SessionStats,
    round_cost: f64,
) -> String {
    let mut input = format!("{} entrada", format_int(usage.input_tokens));
    if usage.cached_tokens > 0 {
        input.push_str(&format!(" ({} em cache)", format_int(usage.cached_tokens)));
    }
    let mut output = format!("{} saída", format_int(usage.output_tokens));
    if usage.reasoning_tokens > 0 {
        output.push_str(&format!(
            " ({} de raciocínio)",
            format_int(usage.reasoning_tokens)
        ));
    }
    let mut line = format!(
        "tokens: {input} · {output} · {} nesta resposta · sessão: {}",
        format_brl(round_cost),
        format_brl(session.cost_brl)
    );
    if !session.cost_known {
        line.push_str(PARTIAL_COST_NOTE);
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::TokenUsage;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);

    impl Write for Sink {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Sink {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
        }
    }

    #[test]
    fn resumo_de_resultado_por_ferramenta() {
        let ok = ToolOutcome::ok("Arquivo criado: a.txt (5 bytes, 1 linhas).");
        assert_eq!(
            summarize_tool_result("write", &ok),
            vec!["Arquivo criado: a.txt (5 bytes, 1 linhas)."]
        );

        let read = ToolOutcome::ok("     1| a\n     2| b\n     3| c");
        assert_eq!(summarize_tool_result("read", &read), vec!["3 linhas lidas"]);

        let shell = ToolOutcome::ok("ola\n[código de saída: 0]");
        assert_eq!(
            summarize_tool_result("shell", &shell),
            vec!["ola · [código de saída: 0]"]
        );

        let err = ToolOutcome::err("linha 1\nlinha 2\nlinha 3\nlinha 4");
        assert_eq!(summarize_tool_result("edit", &err).len(), 3);
    }

    #[test]
    fn linha_de_uso_mostra_tokens_e_reais() {
        let usage = TokenUsage {
            input_tokens: 1_234,
            cached_tokens: 34,
            output_tokens: 567,
            reasoning_tokens: 300,
        };
        let session = SessionStats {
            usage,
            cost_brl: 0.0102,
            cost_known: true,
            requests: 1,
        };
        let line = format_usage_line(&usage, &session, 0.0034);
        assert!(line.contains("1.234 entrada (34 em cache)"), "{line}");
        assert!(line.contains("567 saída (300 de raciocínio)"), "{line}");
        assert!(line.contains("R$ 0,0034 nesta resposta"), "{line}");
        assert!(line.contains("sessão: R$ 0,0102"), "{line}");
        assert!(!line.contains("parcial"));

        let session = SessionStats {
            usage,
            cost_brl: 0.0,
            cost_known: false,
            requests: 1,
        };
        let line = format_usage_line(&usage, &session, 0.0);
        assert!(line.contains("parcial"));
    }

    #[test]
    fn streaming_de_texto_e_raciocinio_sem_cores() {
        let text = Sink::default();
        let status = Sink::default();
        let mut ui = TerminalUi::with_sinks(
            Box::new(text.clone()),
            Box::new(status.clone()),
            false,
            true,
            false,
        );
        ui.on_reasoning_delta("analisando ");
        ui.on_reasoning_delta("o pedido");
        ui.on_text_delta("Olá, ");
        ui.on_text_delta("mundo!");
        ui.on_step_end();
        ui.on_tool_call("read a.txt");
        ui.on_tool_result("read", &ToolOutcome::ok("     1| oi"));
        ui.on_usage(
            &TokenUsage {
                input_tokens: 10,
                cached_tokens: 0,
                output_tokens: 5,
                reasoning_tokens: 2,
            },
            &SessionStats {
                usage: TokenUsage::default(),
                cost_brl: 0.0001,
                cost_known: true,
                requests: 1,
            },
        );
        assert_eq!(text.text(), "Olá, mundo!\n");
        let s = status.text();
        assert!(s.contains("· pensando: analisando o pedido"), "{s}");
        assert!(s.contains("● read a.txt"), "{s}");
        assert!(s.contains("⎿ 1 linhas lidas"), "{s}");
        assert!(
            s.contains("tokens: 10 entrada · 5 saída (2 de raciocínio)"),
            "{s}"
        );
    }

    #[test]
    fn raciocinio_oculto_nao_e_impresso() {
        let text = Sink::default();
        let status = Sink::default();
        let mut ui = TerminalUi::with_sinks(
            Box::new(text.clone()),
            Box::new(status.clone()),
            true,
            true,
            false,
        );
        ui.set_show_reasoning(false);
        ui.on_reasoning_delta("segredo");
        ui.on_text_delta("resposta");
        ui.on_step_end();
        assert!(status.text().is_empty());
        assert_eq!(text.text(), "resposta\n");
    }

    #[test]
    fn cores_so_quando_terminal_e_permitido() {
        assert!(!colors_enabled_for(false, &|_| None));
        assert!(colors_enabled_for(true, &|_| None));
        assert!(!colors_enabled_for(true, &|k| (k == "NO_COLOR").then(|| "1".to_string())));
        assert!(!colors_enabled_for(true, &|k| (k == "TERM").then(|| "dumb".to_string())));
    }

    #[test]
    fn resumo_de_erro_mostra_ate_tres_linhas() {
        let err = ToolOutcome::err("a\nb\nc\nd");
        assert_eq!(summarize_tool_result("shell", &err), vec!["a", "b", "c"]);
    }

    fn usage_sample() -> (TokenUsage, SessionStats) {
        (
            TokenUsage {
                input_tokens: 10,
                cached_tokens: 0,
                output_tokens: 5,
                reasoning_tokens: 2,
            },
            SessionStats {
                usage: TokenUsage::default(),
                cost_brl: 0.0001,
                cost_known: true,
                requests: 1,
            },
        )
    }

    #[test]
    fn raciocinio_com_texto_em_modo_nao_interativo_termina_a_linha_no_stderr() {
        let text = Sink::default();
        let status = Sink::default();
        let mut ui = TerminalUi::with_sinks(
            Box::new(text.clone()),
            Box::new(status.clone()),
            false,
            true,
            false,
        );
        ui.on_reasoning_delta("analisando o pedido");
        ui.on_text_delta("resposta");
        ui.on_step_end();
        let (usage, session) = usage_sample();
        ui.on_usage(&usage, &session);

        assert_eq!(text.text(), "resposta\n");
        let s = status.text();
        assert!(
            s.contains("· pensando: analisando o pedido\n"),
            "linha de raciocínio deve ser encerrada antes do uso: {s:?}"
        );
        assert!(
            s.contains("\n  · tokens:"),
            "linha de uso deve começar em linha própria: {s:?}"
        );
        assert!(!s.contains("analisando o pedido  · tokens"), "{s:?}");
    }

    #[test]
    fn raciocinio_sem_texto_em_modo_nao_interativo_termina_a_linha() {
        let text = Sink::default();
        let status = Sink::default();
        let mut ui = TerminalUi::with_sinks(
            Box::new(text.clone()),
            Box::new(status.clone()),
            false,
            true,
            false,
        );
        ui.on_reasoning_delta("só pensou");
        ui.on_step_end();
        let (usage, session) = usage_sample();
        ui.on_usage(&usage, &session);

        assert!(text.text().is_empty());
        let s = status.text();
        assert!(
            s.contains("· pensando: só pensou\n  · tokens:"),
            "uso deve vir em linha separada: {s:?}"
        );
    }

    #[test]
    fn saida_de_modelo_e_ferramentas_e_sanitizada() {
        let text = Sink::default();
        let status = Sink::default();
        let mut ui = TerminalUi::with_sinks(
            Box::new(text.clone()),
            Box::new(status.clone()),
            false,
            true,
            false,
        );
        ui.on_reasoning_delta("\x1b[2Jpensou\x1b[0m");
        ui.on_text_delta("\x1b[31mvermelho\x1b[0m \x1b]0;t\x07ok");
        ui.on_step_end();
        ui.on_tool_call("shell \x1b[31mecho oi\x1b[0m");
        ui.on_tool_result("shell", &ToolOutcome::ok("\x1b[32msaida\x1b[0m\u{0007}"));
        ui.error("\x1b[31merro feio\x1b[0m");
        ui.info("info \x1b[1Bnormal");

        let t = text.text();
        assert!(!t.contains('\x1b'), "{t:?}");
        assert!(t.contains("vermelho ok"), "{t:?}");
        let s = status.text();
        assert!(!s.contains('\x1b'), "{s:?}");
        assert!(!s.contains('\u{0007}'), "{s:?}");
        assert!(s.contains("· pensando: pensou\n"), "{s:?}");
        assert!(s.contains("● shell echo oi"), "{s:?}");
        assert!(s.contains("saida"), "{s:?}");
        assert!(s.contains("erro: erro feio"), "{s:?}");
        assert!(s.contains("info normal"), "{s:?}");
    }

    #[test]
    fn estilo_proprio_permanece_mas_escape_do_conteudo_some() {
        let text = Sink::default();
        let status = Sink::default();
        let mut ui = TerminalUi::with_sinks(
            Box::new(text.clone()),
            Box::new(status.clone()),
            false,
            true,
            true,
        );
        ui.on_tool_call("read a\u{1b}[31m.txt");
        let s = status.text();
        assert!(s.contains("\x1b[1m"), "negrito do próprio ui: {s:?}");
        assert!(!s.contains("31m"), "escape do conteúdo deve sumir: {s:?}");
        assert!(s.contains("read a.txt"), "{s:?}");
    }
}
