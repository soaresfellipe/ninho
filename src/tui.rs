//! Laço da interface em tela cheia (alternate screen) com ratatui:
//! configura e restaura o terminal (inclusive em panic), lê teclado, mouse e
//! colagem, roda cada turno do agente em uma thread de trabalho e imprime o
//! resumo da sessão no terminal normal ao sair.

use std::io::{self, Stdout};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use crossterm::event::{
    self, DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture,
    Event,
};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;

use crate::agent::{Agent, ApprovalDecision, SessionStats, Ui};
use crate::app::{Action, App, UiEvent, welcome_from_agent};
use crate::client::CancelToken;
use crate::commands::{self, format_session_summary_from};
use crate::input::{load_history, save_history};
use crate::theme::{Glyphs, Palette, color_depth, unicode_enabled};
use crate::tools::{ToolCallInfo, ToolOutcome};
use crate::usage::TokenUsage;

/// Resumo atualizado a cada mudança de uso, para o gancho de panic conseguir
/// imprimir o resumo da sessão depois de restaurar o terminal.
static LAST_SUMMARY: Mutex<String> = Mutex::new(String::new());

pub struct TuiOutcome {
    pub summary: String,
    pub error: Option<String>,
}

fn update_summary(session: &SessionStats) {
    if let Ok(mut guard) = LAST_SUMMARY.lock() {
        *guard = format_session_summary_from(session);
    }
}

fn current_summary() -> String {
    LAST_SUMMARY
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "Sessão encerrada.".to_string())
}

/// Sai do modo tela cheia e devolve o terminal ao estado normal. É idempotente
/// e ignora erros (usada também no panic e no Drop do guarda).
pub fn restore_terminal() {
    let mut stdout = io::stdout();
    let _ = execute!(
        stdout,
        LeaveAlternateScreen,
        DisableBracketedPaste,
        DisableMouseCapture,
        crossterm::cursor::Show
    );
    let _ = disable_raw_mode();
}

struct TerminalGuard {
    restored: bool,
}

impl TerminalGuard {
    fn restore(&mut self) {
        if !self.restored {
            restore_terminal();
            self.restored = true;
        }
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        self.restore();
    }
}

fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore_terminal();
        default_hook(info);
        let summary = current_summary();
        if !summary.is_empty() {
            eprintln!("{summary}");
        }
    }));
}

fn setup_terminal() -> io::Result<(Terminal<CrosstermBackend<Stdout>>, TerminalGuard)> {
    enable_raw_mode()?;
    let mut stdout = io::stdout();
    if let Err(e) = execute!(
        stdout,
        EnterAlternateScreen,
        EnableBracketedPaste,
        EnableMouseCapture,
        crossterm::cursor::Hide
    ) {
        let _ = disable_raw_mode();
        return Err(e);
    }
    let guard = TerminalGuard { restored: false };
    let terminal = Terminal::new(CrosstermBackend::new(stdout))?;
    Ok((terminal, guard))
}

struct TuiUi {
    tx: mpsc::Sender<UiEvent>,
    cancel: CancelToken,
    show_reasoning: bool,
}

impl Ui for TuiUi {
    fn can_prompt(&self) -> bool {
        true
    }

    fn on_request_start(&mut self) -> CancelToken {
        let _ = self.tx.send(UiEvent::RequestStart);
        self.cancel.clone()
    }

    fn on_text_delta(&mut self, text: &str) {
        let _ = self.tx.send(UiEvent::TextDelta(text.to_string()));
    }

    fn on_reasoning_delta(&mut self, text: &str) {
        if self.show_reasoning {
            let _ = self.tx.send(UiEvent::ReasoningDelta(text.to_string()));
        }
    }

    fn on_step_end(&mut self) {
        let _ = self.tx.send(UiEvent::StepEnd);
    }

    fn on_tool_call(&mut self, _description: &str) {}

    fn on_tool_call_info(&mut self, info: &ToolCallInfo) {
        let _ = self.tx.send(UiEvent::ToolCall(info.clone()));
    }

    fn on_tool_result(&mut self, _name: &str, _outcome: &ToolOutcome) {}

    fn on_tool_result_info(&mut self, info: &ToolCallInfo, outcome: &ToolOutcome) {
        let _ = self
            .tx
            .send(UiEvent::ToolResult(info.clone(), outcome.clone()));
    }

    fn approve(&mut self, _name: &str, description: &str, preview: &str) -> ApprovalDecision {
        let (responder, receiver) = mpsc::sync_channel(1);
        if self
            .tx
            .send(UiEvent::Approval {
                description: description.to_string(),
                preview: preview.to_string(),
                responder,
            })
            .is_err()
        {
            return ApprovalDecision::Deny;
        }
        receiver.recv().unwrap_or(ApprovalDecision::Deny)
    }

    fn on_usage(&mut self, _usage: &TokenUsage, session: &SessionStats) {
        let _ = self.tx.send(UiEvent::Usage {
            usage: session.usage,
            session: session.clone(),
        });
    }

    fn on_incomplete(&mut self) {
        let _ = self.tx.send(UiEvent::Incomplete);
    }

    fn on_notice(&mut self, message: &str) {
        let _ = self.tx.send(UiEvent::Notice(message.to_owned()));
    }
}

/// Executa a interface em tela cheia até o usuário sair. Sempre restaura o
/// terminal e devolve o resumo da sessão para o chamador imprimir.
pub fn run_tui(
    agent: Arc<Mutex<Agent>>,
    cwd: &std::path::Path,
    history_path: Option<PathBuf>,
    env: &dyn Fn(&str) -> Option<String>,
) -> TuiOutcome {
    let depth = color_depth(true, env);
    let unicode = unicode_enabled(env);
    let palette = Palette::new(depth);
    let glyphs = Glyphs::new(unicode);
    let welcome = {
        let guard = agent.lock().unwrap_or_else(|e| e.into_inner());
        welcome_from_agent(&guard, cwd)
    };
    let history = history_path
        .as_ref()
        .map(|p| load_history(p))
        .unwrap_or_default();
    let (ui_tx, ui_rx) = mpsc::channel::<UiEvent>();
    let mut app = App::new(palette, glyphs, welcome, history, cwd.to_path_buf());
    {
        let guard = agent.lock().unwrap_or_else(|e| e.into_inner());
        app.restore_session(&guard);
    }
    update_summary(&app.session);
    install_panic_hook();

    let (mut terminal, mut guard) = match setup_terminal() {
        Ok(pair) => pair,
        Err(e) => {
            return TuiOutcome {
                summary: format_session_summary_from(&app.session),
                error: Some(format!("não foi possível iniciar a tela cheia: {e}")),
            };
        }
    };

    let run_result = event_loop(
        &mut terminal,
        &mut app,
        &agent,
        &ui_tx,
        &ui_rx,
        &history_path,
    );
    drop(terminal);
    guard.restore();
    if let Some(path) = &history_path {
        let _ = save_history(path, app.input.history());
    }
    update_summary(&app.session);
    TuiOutcome {
        summary: current_summary(),
        error: run_result.err().map(|e| e.to_string()),
    }
}

fn event_loop(
    terminal: &mut Terminal<CrosstermBackend<Stdout>>,
    app: &mut App,
    agent: &Arc<Mutex<Agent>>,
    ui_tx: &mpsc::Sender<UiEvent>,
    ui_rx: &mpsc::Receiver<UiEvent>,
    history_path: &Option<PathBuf>,
) -> io::Result<()> {
    let _ = history_path;
    let mut dialog_open = false;
    let mut force_clear = false;
    loop {
        // Eventos da thread do agente.
        while let Ok(event) = ui_rx.try_recv() {
            let finished = matches!(
                event,
                UiEvent::TurnFinished(_) | UiEvent::CompactionFinished(_)
            );
            let was_usage = matches!(event, UiEvent::Usage { .. });
            app.apply_ui_event(event);
            if finished {
                force_clear = true;
            }
            if finished || was_usage {
                if finished && let Ok(guard) = agent.try_lock() {
                    app.sync_from_agent(&guard);
                }
                update_summary(&app.session);
            }
        }

        // Pedidos gerados pela interface (enviar turno ou comando).
        for action in app.take_actions() {
            match action {
                Action::Command(line) => {
                    let result = {
                        let mut guard = agent.lock().unwrap_or_else(|e| e.into_inner());
                        let cwd = guard.config().cwd.clone();
                        let result = commands::execute_command(
                            &line,
                            &mut guard,
                            &cwd,
                            Some(app.mouse_captured),
                        );
                        if result.resumed {
                            app.restore_session(&guard);
                        }
                        result
                    };
                    if result.toggle_mouse {
                        let new_state = !app.mouse_captured;
                        let mut out = io::stdout();
                        let _ = if new_state {
                            execute!(out, EnableMouseCapture)
                        } else {
                            execute!(out, DisableMouseCapture)
                        };
                        app.set_mouse_captured(new_state);
                    }
                    app.apply_command_result(result);
                    if let Ok(guard) = agent.try_lock() {
                        app.sync_from_agent(&guard);
                    }
                    update_summary(&app.session);
                }
                Action::SubmitTurn(ref prompt) | Action::Compact(ref prompt) => {
                    if app.turn_active() {
                        continue;
                    }
                    let compact = matches!(action, Action::Compact(_));
                    let prompt = prompt.clone();
                    let cancel = CancelToken::new();
                    app.start_turn(cancel.clone());
                    let ui = TuiUi {
                        tx: ui_tx.clone(),
                        cancel,
                        show_reasoning: app.welcome.show_reasoning,
                    };
                    let agent = Arc::clone(agent);
                    let tx = ui_tx.clone();
                    let spawned = thread::Builder::new()
                        .name("ninho-agent".to_string())
                        .spawn(move || {
                            let mut ui = ui;
                            let event = {
                                let mut guard = agent.lock().unwrap_or_else(|e| e.into_inner());
                                if compact {
                                    UiEvent::CompactionFinished(guard.compact(&prompt, &mut ui))
                                } else {
                                    UiEvent::TurnFinished(guard.run_turn(&prompt, &mut ui))
                                }
                            };
                            let _ = tx.send(event);
                        });
                    if let Err(e) = spawned {
                        app.apply_ui_event(UiEvent::TurnFinished(Err(
                            crate::agent::AgentError::Client(crate::client::ClientError::Protocol(
                                format!("não foi possível iniciar a thread do agente: {e}"),
                            )),
                        )));
                    }
                }
            }
        }

        app.on_tick();
        // Ao abrir ou fechar o diálogo o layout muda bastante; limpar a tela evita
        // células órfãs do quadro anterior no ConPTY do Windows.
        let now_dialog = app.dialog_open();
        if now_dialog != dialog_open || std::mem::take(&mut force_clear) {
            dialog_open = now_dialog;
            // Em tela cheia, resize limpa e invalida o buffer sem o relatório
            // de posição do cursor exigido por Terminal::clear.
            terminal.resize(terminal.size()?.into())?;
        }
        terminal.draw(|frame| app.render(frame))?;
        if app.should_quit() {
            return Ok(());
        }
        let timeout = if app.turn_active() {
            Duration::from_millis(80)
        } else {
            Duration::from_millis(250)
        };
        if event::poll(timeout)? {
            match event::read()? {
                Event::Key(key) => app.handle_key(key),
                Event::Mouse(mouse) => app.handle_mouse(mouse),
                Event::Paste(text) => app.handle_paste(&text),
                Event::Resize(_, _) => {}
                _ => {}
            }
        }
    }
}
