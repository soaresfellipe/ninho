//! Estado e desenho da interface em tela cheia (alternate screen): conversa
//! com rolagem própria, caixa de entrada fixa embaixo, rodapé com modelo,
//! esforço, tokens e custo, lista de autocompletar e diálogo de confirmação.
//!
//! `App` é independente do terminal: recebe eventos de UI e teclas, e desenha
//! em um `ratatui::buffer::Buffer`. O laço de terminal fica em `tui.rs`.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEvent, MouseEventKind};
use ratatui::buffer::Buffer;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{Block, Paragraph, Widget};

use crate::agent::{Agent, AgentError, ApprovalDecision, SessionStats, TurnResult};
use crate::client::CancelToken;
use crate::commands::{MessageLevel, NOTHING_TO_COMPACT, compaction_instructions, execute_command};
use crate::complete::{self, MenuItem, MenuState, TriggerKind};
use crate::input::InputState;
use crate::sanitize::sanitize_terminal;
use crate::sessions::conversation_messages;
use crate::textutil::{spans_of, spans_width, truncate_spans};
use crate::theme::{Glyphs, Palette};
use crate::tools::{ToolCallInfo, ToolOutcome};
use crate::transcript::{
    BlockKind, NoticeLevel, ToolDecision, Transcript, WelcomeInfo, approval_option_text,
    approval_title,
};
use crate::usage::{TokenUsage, format_brl, format_int};

/// Eventos enviados pela thread do agente para a interface.
pub enum UiEvent {
    RequestStart,
    TextDelta(String),
    ReasoningDelta(String),
    StepEnd,
    ToolCall(ToolCallInfo),
    ToolResult(ToolCallInfo, ToolOutcome),
    Approval {
        description: String,
        preview: String,
        responder: mpsc::SyncSender<ApprovalDecision>,
    },
    Usage {
        usage: TokenUsage,
        session: SessionStats,
    },
    Incomplete,
    Notice(String),
    CompactionFinished(Result<bool, AgentError>),
    TurnFinished(Result<TurnResult, AgentError>),
}

/// Pedidos da interface para o laço do terminal executar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    SubmitTurn(String),
    Compact(String),
    Command(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Thinking,
    Writing,
    Tool,
}

struct ActiveTurn {
    cancel: CancelToken,
    started: Instant,
    phase: Phase,
}

struct Dialog {
    description: String,
    selected: usize,
    responder: mpsc::SyncSender<ApprovalDecision>,
}

#[derive(Debug, Default)]
struct ScrollState {
    top: usize,
    follow: bool,
    total_lines: usize,
    view_height: usize,
}

pub struct App {
    pub transcript: Transcript,
    pub input: InputState,
    pub palette: Palette,
    pub glyphs: Glyphs,
    pub welcome: WelcomeInfo,
    pub session: SessionStats,
    pub menu: Option<MenuState>,
    pub mouse_captured: bool,
    cwd: PathBuf,
    files: Option<Vec<String>>,
    dialog: Option<Dialog>,
    active_turn: Option<ActiveTurn>,
    scroll: ScrollState,
    input_index: Option<usize>,
    reasoning_index: Option<usize>,
    tool_index: Option<usize>,
    input_text_width: usize,
    spinner_tick: usize,
    last_ctrl_c: Option<Instant>,
    status_message: Option<String>,
    status_until: Option<Instant>,
    actions: Vec<Action>,
    should_quit: bool,
}

pub fn welcome_from_agent(agent: &Agent, cwd: &Path) -> WelcomeInfo {
    WelcomeInfo {
        version: sanitize_terminal(env!("CARGO_PKG_VERSION")),
        model: sanitize_terminal(&agent.config().model),
        effort: agent
            .effective_effort()
            .map(|e| sanitize_terminal(e.as_str())),
        cwd: sanitize_terminal(&cwd.display().to_string()),
        auto_approve: agent.auto_approve(),
        show_reasoning: agent.config().show_reasoning,
    }
}

impl App {
    pub fn new(
        palette: Palette,
        glyphs: Glyphs,
        welcome: WelcomeInfo,
        history: Vec<String>,
        cwd: PathBuf,
    ) -> Self {
        let mut input = InputState::new();
        input.set_history(history);
        Self {
            transcript: Transcript::new(welcome.clone()),
            input,
            palette,
            glyphs,
            welcome,
            session: SessionStats::new(),
            menu: None,
            mouse_captured: true,
            cwd,
            files: None,
            dialog: None,
            active_turn: None,
            scroll: ScrollState {
                top: 0,
                follow: true,
                total_lines: 0,
                view_height: 0,
            },
            input_index: None,
            reasoning_index: None,
            tool_index: None,
            input_text_width: 60,
            spinner_tick: 0,
            last_ctrl_c: None,
            status_message: None,
            status_until: None,
            actions: Vec::new(),
            should_quit: false,
        }
    }

    pub fn should_quit(&self) -> bool {
        self.should_quit
    }

    pub fn turn_active(&self) -> bool {
        self.active_turn.is_some()
    }

    pub fn dialog_open(&self) -> bool {
        self.dialog.is_some()
    }

    pub fn take_actions(&mut self) -> Vec<Action> {
        std::mem::take(&mut self.actions)
    }

    pub fn set_mouse_captured(&mut self, captured: bool) {
        self.mouse_captured = captured;
    }

    /// Atualiza modelo, esforço, modo automático e estatísticas a partir do agente.
    pub fn sync_from_agent(&mut self, agent: &Agent) {
        self.session = agent.stats().clone();
        let info = welcome_from_agent(agent, &self.cwd);
        if info != self.welcome {
            self.welcome = info.clone();
            self.transcript.update(0, |kind| {
                if let BlockKind::Welcome(w) = kind {
                    *w = info;
                }
            });
        }
    }

    pub fn reset_transcript(&mut self) {
        self.transcript.reset_to_welcome(self.welcome.clone());
        self.scroll.top = 0;
        self.scroll.follow = true;
        self.input_index = None;
        self.reasoning_index = None;
        self.tool_index = None;
    }

    pub fn restore_session(&mut self, agent: &Agent) {
        self.sync_from_agent(agent);
        self.reset_transcript();
        for (is_user, text) in conversation_messages(agent.restored_history()) {
            self.transcript.push(if is_user {
                BlockKind::User(text)
            } else {
                BlockKind::Assistant {
                    text,
                    streaming: false,
                    cancelled: false,
                }
            });
        }
    }

    pub fn start_turn(&mut self, cancel: CancelToken) {
        self.active_turn = Some(ActiveTurn {
            cancel,
            started: Instant::now(),
            phase: Phase::Thinking,
        });
        self.input_index = None;
        self.reasoning_index = None;
        self.tool_index = None;
        self.menu = None;
        self.scroll.follow = true;
    }

    fn set_status(&mut self, message: impl Into<String>) {
        self.status_message = Some(message.into());
        self.status_until = Some(Instant::now() + Duration::from_secs(3));
    }

    fn clear_status(&mut self) {
        self.status_message = None;
        self.status_until = None;
    }

    pub fn on_tick(&mut self) {
        let now = Instant::now();
        if let Some(turn) = &self.active_turn {
            self.spinner_tick = (turn.started.elapsed().as_millis() / 90) as usize;
        }
        if let Some(t) = self.last_ctrl_c
            && now.duration_since(t) > Duration::from_secs(2)
        {
            self.last_ctrl_c = None;
        }
        if let Some(until) = self.status_until
            && now >= until
        {
            self.clear_status();
        }
    }

    // --- rolagem ---

    pub fn scroll_up_lines(&mut self, n: usize) {
        self.scroll.top = self.scroll.top.saturating_sub(n);
        self.scroll.follow = false;
    }

    pub fn scroll_down_lines(&mut self, n: usize) {
        let max_top = self
            .scroll
            .total_lines
            .saturating_sub(self.scroll.view_height);
        self.scroll.top = (self.scroll.top + n).min(max_top);
        if self.scroll.top >= max_top {
            self.scroll.follow = true;
        }
    }

    pub fn scroll_to_bottom(&mut self) {
        self.scroll.follow = true;
    }

    pub fn scroll_to_top(&mut self) {
        self.scroll.top = 0;
        self.scroll.follow = false;
    }

    // --- eventos da thread do agente ---

    pub fn apply_ui_event(&mut self, event: UiEvent) {
        match event {
            UiEvent::RequestStart => {
                if let Some(turn) = &mut self.active_turn {
                    turn.phase = Phase::Thinking;
                }
                self.input_index = None;
                self.reasoning_index = None;
                self.tool_index = None;
            }
            UiEvent::TextDelta(text) => {
                if let Some(turn) = &mut self.active_turn
                    && turn.phase == Phase::Thinking
                {
                    turn.phase = Phase::Writing;
                }
                if let Some(idx) = self.reasoning_index {
                    self.transcript.update(idx, |kind| {
                        if let BlockKind::Reasoning { streaming, .. } = kind {
                            *streaming = false;
                        }
                    });
                }
                let idx = match self.input_index {
                    Some(idx) => idx,
                    None => {
                        let idx = self.transcript.push(BlockKind::Assistant {
                            text: String::new(),
                            streaming: true,
                            cancelled: false,
                        });
                        self.input_index = Some(idx);
                        idx
                    }
                };
                self.transcript.update(idx, |kind| {
                    if let BlockKind::Assistant { text: t, .. } = kind {
                        t.push_str(&text);
                    }
                });
            }
            UiEvent::ReasoningDelta(text) => {
                if let Some(turn) = &mut self.active_turn
                    && turn.phase == Phase::Thinking
                {
                    turn.phase = Phase::Writing;
                }
                let idx = match self.reasoning_index {
                    Some(idx) => idx,
                    None => {
                        let idx = self.transcript.push(BlockKind::Reasoning {
                            text: String::new(),
                            streaming: true,
                        });
                        self.reasoning_index = Some(idx);
                        idx
                    }
                };
                self.transcript.update(idx, |kind| {
                    if let BlockKind::Reasoning { text: t, .. } = kind {
                        t.push_str(&text);
                    }
                });
            }
            UiEvent::StepEnd => {
                self.finalize_streaming_blocks();
            }
            UiEvent::ToolCall(info) => {
                if let Some(turn) = &mut self.active_turn {
                    turn.phase = Phase::Tool;
                }
                let idx = self.transcript.push(BlockKind::Tool {
                    info,
                    preview: None,
                    decision: None,
                    outcome: None,
                    approval_pending: false,
                });
                self.tool_index = Some(idx);
            }
            UiEvent::ToolResult(info, outcome) => {
                if let Some(turn) = &mut self.active_turn {
                    turn.phase = Phase::Thinking;
                }
                if let Some(idx) = self.tool_index {
                    self.transcript.update(idx, |kind| {
                        if let BlockKind::Tool {
                            outcome: o,
                            approval_pending,
                            ..
                        } = kind
                        {
                            *o = Some(outcome);
                            *approval_pending = false;
                        }
                    });
                } else {
                    self.transcript.push(BlockKind::Tool {
                        info,
                        preview: None,
                        decision: None,
                        outcome: Some(outcome),
                        approval_pending: false,
                    });
                }
            }
            UiEvent::Approval {
                description,
                preview,
                responder,
            } => {
                if let Some(idx) = self.tool_index {
                    let preview = preview.clone();
                    self.transcript.update(idx, |kind| {
                        if let BlockKind::Tool {
                            preview: p,
                            approval_pending,
                            ..
                        } = kind
                        {
                            *p = Some(preview);
                            *approval_pending = true;
                        }
                    });
                }
                self.dialog = Some(Dialog {
                    description: sanitize_terminal(&description),
                    selected: 0,
                    responder,
                });
                self.scroll.follow = true;
            }
            UiEvent::Usage { session, .. } => {
                self.session = session;
            }
            UiEvent::Incomplete => {
                self.transcript.push(BlockKind::Notice {
                    level: NoticeLevel::Info,
                    text: "a resposta terminou incompleta (limite de tokens atingido?). Tente aumentar \
                           max_output_tokens ou reduzir o reasoning_effort."
                        .to_string(),
                });
            }
            UiEvent::Notice(text) => {
                self.transcript.push(BlockKind::Notice {
                    level: NoticeLevel::Info,
                    text,
                });
            }
            UiEvent::CompactionFinished(result) => {
                self.active_turn = None;
                let notice = match result {
                    Ok(true) => None,
                    Ok(false) => Some((NoticeLevel::Info, NOTHING_TO_COMPACT.to_owned())),
                    Err(AgentError::Cancelled) => {
                        Some((NoticeLevel::Info, "Compactação cancelada.".to_owned()))
                    }
                    Err(error) => Some((NoticeLevel::Error, error.to_string())),
                };
                if let Some((level, text)) = notice {
                    self.transcript.push(BlockKind::Notice { level, text });
                }
            }
            UiEvent::TurnFinished(result) => self.finish_turn(result),
        }
    }

    fn finalize_streaming_blocks(&mut self) {
        if let Some(idx) = self.input_index {
            self.transcript.update(idx, |kind| {
                if let BlockKind::Assistant { streaming, .. } = kind {
                    *streaming = false;
                }
            });
        }
        if let Some(idx) = self.reasoning_index {
            self.transcript.update(idx, |kind| {
                if let BlockKind::Reasoning { streaming, .. } = kind {
                    *streaming = false;
                }
            });
        }
        self.input_index = None;
        self.reasoning_index = None;
    }

    fn finish_turn(&mut self, result: Result<TurnResult, AgentError>) {
        match result {
            Err(AgentError::Cancelled) => {
                if let Some(idx) = self.input_index.take() {
                    self.transcript.update(idx, |kind| {
                        if let BlockKind::Assistant {
                            streaming,
                            cancelled,
                            ..
                        } = kind
                        {
                            *streaming = false;
                            *cancelled = true;
                        }
                    });
                } else {
                    self.transcript.push(BlockKind::Assistant {
                        text: String::new(),
                        streaming: false,
                        cancelled: true,
                    });
                }
                if let Some(idx) = self.reasoning_index.take() {
                    self.transcript.update(idx, |kind| {
                        if let BlockKind::Reasoning { streaming, .. } = kind {
                            *streaming = false;
                        }
                    });
                }
            }
            Err(err) => {
                self.finalize_streaming_blocks();
                self.transcript.push(BlockKind::Notice {
                    level: NoticeLevel::Error,
                    text: err.to_string(),
                });
            }
            Ok(turn) => {
                self.finalize_streaming_blocks();
                if turn.text.trim().is_empty() {
                    self.transcript.push(BlockKind::Notice {
                        level: NoticeLevel::Info,
                        text: "O modelo não retornou texto nesta resposta.".to_string(),
                    });
                }
            }
        }
        if self.dialog.is_some() {
            self.resolve_dialog(ApprovalDecision::Deny);
        }
        self.active_turn = None;
        self.tool_index = None;
    }

    // --- teclado ---

    pub fn handle_key(&mut self, key: KeyEvent) {
        if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
            return;
        }
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        let shift = key.modifiers.contains(KeyModifiers::SHIFT);

        if self.dialog.is_some() && !(ctrl && matches!(key.code, KeyCode::Char('c'))) {
            self.handle_dialog_key(&key);
            return;
        }
        if ctrl && matches!(key.code, KeyCode::Char('c') | KeyCode::Char('C')) {
            self.handle_ctrl_c();
            return;
        }
        self.last_ctrl_c = None;
        self.clear_status();
        if ctrl && matches!(key.code, KeyCode::Char('d') | KeyCode::Char('D')) {
            if self.input.text().is_empty() && self.active_turn.is_none() {
                self.should_quit = true;
            } else {
                self.input.delete();
                self.update_menu();
            }
            return;
        }
        match key.code {
            KeyCode::Esc => {
                if self.menu.take().is_some() {
                    return;
                }
                if let Some(turn) = &self.active_turn {
                    turn.cancel.cancel();
                    self.set_status("Cancelando…");
                    return;
                }
                if !self.input.is_empty() {
                    self.input.clear();
                    self.set_status("Entrada limpa.");
                }
            }
            KeyCode::PageUp => {
                let page = self.scroll.view_height.max(2).saturating_sub(1);
                self.scroll_up_lines(page);
            }
            KeyCode::PageDown => {
                let page = self.scroll.view_height.max(2).saturating_sub(1);
                self.scroll_down_lines(page);
            }
            KeyCode::Home if ctrl => self.scroll_to_top(),
            KeyCode::End if ctrl => self.scroll_to_bottom(),
            KeyCode::Up => {
                if let Some(menu) = &mut self.menu {
                    menu.move_selection(-1);
                } else if !self.input.move_up(self.input_text_width) && !self.input.has_newline() {
                    self.input.history_prev();
                }
                self.update_menu();
            }
            KeyCode::Down => {
                if let Some(menu) = &mut self.menu {
                    menu.move_selection(1);
                } else if !self.input.move_down(self.input_text_width) && !self.input.has_newline()
                {
                    self.input.history_next();
                }
                self.update_menu();
            }
            KeyCode::BackTab => {
                if let Some(menu) = &mut self.menu {
                    menu.move_selection(-1);
                }
            }
            KeyCode::Tab => {
                if let Some(menu) = self.menu.clone()
                    && let Some(item) = menu.selected_item().cloned()
                {
                    let replacement = match item {
                        MenuItem::Command {
                            name, takes_args, ..
                        } => {
                            if takes_args {
                                format!("{name} ")
                            } else {
                                name
                            }
                        }
                        MenuItem::File { path } => format!("@{path} "),
                    };
                    let (text, cursor) =
                        complete::apply_completion(self.input.text(), &menu.trigger, &replacement);
                    self.set_input(&text, cursor);
                    self.update_menu();
                }
            }
            KeyCode::Enter => self.handle_enter(alt, shift),
            KeyCode::Char('j') | KeyCode::Char('J') if ctrl => {
                self.input.insert_char('\n');
                self.update_menu();
            }
            KeyCode::Char('a') | KeyCode::Char('A') if ctrl => {
                self.input.move_line_start();
            }
            KeyCode::Char('e') | KeyCode::Char('E') if ctrl => {
                self.input.move_line_end();
            }
            KeyCode::Char('u') | KeyCode::Char('U') if ctrl => {
                self.input.kill_to_line_start();
                self.update_menu();
            }
            KeyCode::Char('k') | KeyCode::Char('K') if ctrl => {
                self.input.kill_to_line_end();
                self.update_menu();
            }
            KeyCode::Char('w') | KeyCode::Char('W') if ctrl => {
                self.input.kill_word_before();
                self.update_menu();
            }
            KeyCode::Char('l') | KeyCode::Char('L') if ctrl => {}
            KeyCode::Char('v') | KeyCode::Char('V') if ctrl => {}
            KeyCode::Char(c) if !ctrl && !alt => {
                self.input.insert_char(c);
                self.update_menu();
            }
            KeyCode::Backspace => {
                self.input.backspace();
                self.update_menu();
            }
            KeyCode::Delete => {
                self.input.delete();
                self.update_menu();
            }
            KeyCode::Left => {
                if ctrl {
                    self.input.move_word_left();
                } else {
                    self.input.move_left();
                }
            }
            KeyCode::Right => {
                if ctrl {
                    self.input.move_word_right();
                } else {
                    self.input.move_right();
                }
            }
            KeyCode::Home => {
                self.input.move_line_start();
            }
            KeyCode::End => {
                self.input.move_line_end();
            }
            _ => {}
        }
    }

    fn handle_ctrl_c(&mut self) {
        if self.dialog.is_some() {
            self.resolve_dialog(ApprovalDecision::Deny);
        }
        let now = Instant::now();
        if let Some(last) = self.last_ctrl_c
            && now.duration_since(last) <= Duration::from_secs(2)
        {
            self.should_quit = true;
            return;
        }
        self.last_ctrl_c = Some(now);
        if let Some(turn) = &self.active_turn {
            turn.cancel.cancel();
            self.set_status("Resposta cancelada. Ctrl+C de novo para sair.");
        } else if !self.input.is_empty() {
            self.input.clear();
            self.menu = None;
            self.set_status("Entrada limpa. Ctrl+C de novo para sair.");
        } else {
            self.set_status("Ctrl+C de novo para sair.");
        }
    }

    fn handle_enter(&mut self, alt: bool, shift: bool) {
        if alt || shift {
            self.input.insert_char('\n');
            self.update_menu();
            return;
        }
        if let Some(menu) = self.menu.clone()
            && let Some(item) = menu.selected_item().cloned()
        {
            match item {
                MenuItem::Command {
                    name, takes_args, ..
                } => {
                    // Só executa direto quando o comando é a entrada inteira. No
                    // meio de uma frase, Enter apenas aceita o autocompletar,
                    // preservando o texto e sem executar nada.
                    let whole_input =
                        menu.trigger.start == 0 && menu.trigger.end == self.input.text().len();
                    if takes_args || !whole_input {
                        let replacement = if takes_args { format!("{name} ") } else { name };
                        let (text, cursor) = complete::apply_completion(
                            self.input.text(),
                            &menu.trigger,
                            &replacement,
                        );
                        self.set_input(&text, cursor);
                        self.menu = None;
                    } else {
                        self.input.set_text(&name);
                        self.submit();
                    }
                    return;
                }
                MenuItem::File { path } => {
                    let (text, cursor) = complete::apply_completion(
                        self.input.text(),
                        &menu.trigger,
                        &format!("@{path} "),
                    );
                    self.set_input(&text, cursor);
                    self.menu = None;
                    return;
                }
            }
        }
        if self.active_turn.is_some() {
            self.set_status("Aguarde a resposta ou Esc para cancelar.");
            return;
        }
        // Barra invertida no fim da linha: quebra a linha em vez de enviar.
        if self.input.cursor() == self.input.text().len() && self.input.text().ends_with('\\') {
            let len = self.input.text().len();
            let text = format!("{}\n", &self.input.text()[..len - 1]);
            self.set_input(&text, text.len());
            return;
        }
        self.submit();
    }

    fn submit(&mut self) {
        let text = self.input.text().trim().to_string();
        self.menu = None;
        if text.is_empty() {
            return;
        }
        self.input.push_history(&text);
        self.input.clear();
        self.scroll_to_bottom();
        if let Some(instructions) = compaction_instructions(&text) {
            self.actions.push(Action::Compact(instructions.to_owned()));
        } else if text.starts_with('/') {
            self.actions.push(Action::Command(text));
        } else {
            self.transcript.push(BlockKind::User(text.clone()));
            self.actions.push(Action::SubmitTurn(text));
        }
    }

    fn set_input(&mut self, text: &str, cursor: usize) {
        self.input.set_text_and_cursor(text, cursor);
        self.update_menu();
    }

    fn handle_dialog_key(&mut self, key: &KeyEvent) {
        let Some(dialog) = self.dialog.as_mut() else {
            return;
        };
        match key.code {
            KeyCode::Up | KeyCode::BackTab => {
                dialog.selected = complete::move_selection(dialog.selected, 3, -1);
            }
            KeyCode::Down | KeyCode::Tab => {
                dialog.selected = complete::move_selection(dialog.selected, 3, 1);
            }
            KeyCode::Enter => {
                let decision = match dialog.selected {
                    0 => ApprovalDecision::Allow,
                    1 => ApprovalDecision::AlwaysAllow,
                    _ => ApprovalDecision::Deny,
                };
                self.resolve_dialog(decision);
            }
            KeyCode::Esc => self.resolve_dialog(ApprovalDecision::Deny),
            KeyCode::Char('1') => self.resolve_dialog(ApprovalDecision::Allow),
            KeyCode::Char('2') => self.resolve_dialog(ApprovalDecision::AlwaysAllow),
            KeyCode::Char('3') => self.resolve_dialog(ApprovalDecision::Deny),
            _ => {}
        }
    }

    fn resolve_dialog(&mut self, decision: ApprovalDecision) {
        let Some(dialog) = self.dialog.take() else {
            return;
        };
        let mapped = match decision {
            ApprovalDecision::Allow => ToolDecision::Allowed,
            ApprovalDecision::AlwaysAllow => ToolDecision::AlwaysAllowed,
            ApprovalDecision::Deny => ToolDecision::Denied,
        };
        let _ = dialog.responder.try_send(decision);
        if let Some(idx) = self.tool_index {
            self.transcript.update(idx, |kind| {
                if let BlockKind::Tool {
                    approval_pending,
                    decision,
                    ..
                } = kind
                {
                    *approval_pending = false;
                    *decision = Some(mapped);
                }
            });
        }
    }

    pub fn handle_paste(&mut self, text: &str) {
        if self.dialog.is_some() {
            return;
        }
        self.input.insert_str(text);
        self.update_menu();
    }

    pub fn handle_mouse(&mut self, event: MouseEvent) {
        if !self.mouse_captured || self.dialog.is_some() {
            return;
        }
        match event.kind {
            MouseEventKind::ScrollUp => self.scroll_up_lines(3),
            MouseEventKind::ScrollDown => self.scroll_down_lines(3),
            _ => {}
        }
    }

    fn ensure_files(&mut self) {
        if self.files.is_none() {
            self.files = Some(complete::collect_project_files(&self.cwd, 4000));
        }
    }

    pub fn update_menu(&mut self) {
        if self.active_turn.is_some() || self.dialog.is_some() {
            self.menu = None;
            return;
        }
        let text = self.input.text().to_string();
        let cursor = self.input.cursor();
        if complete::at_trigger(&text, cursor).is_some() {
            self.ensure_files();
        }
        let files = self.files.as_deref().unwrap_or(&[]);
        let old_trigger = self.menu.as_ref().map(|m| m.trigger.clone());
        let mut menu = complete::build_menu(&text, cursor, files);
        // Mantém a seleção quando a lista continua a mesma (ex.: setas e edição do filtro).
        if let (Some(menu), Some(old)) = (&mut menu, old_trigger)
            && old.kind == menu.kind
            && old.query == menu.trigger.query
            && let Some(prev) = self.menu.as_ref()
        {
            menu.selected = prev.selected.min(menu.items.len().saturating_sub(1));
        }
        self.menu = menu;
    }

    /// Aplica um comando `/` executado pelo laço do terminal.
    pub fn apply_command_result(&mut self, result: crate::commands::CommandResult) {
        if result.cleared {
            self.reset_transcript();
        }
        for message in result.messages {
            let level = match message.level {
                MessageLevel::Info => NoticeLevel::Info,
                MessageLevel::Plain => NoticeLevel::Plain,
                MessageLevel::Error => NoticeLevel::Error,
            };
            self.transcript.push(BlockKind::Notice {
                level,
                text: message.text,
            });
        }
        if result.quit {
            self.should_quit = true;
        }
        self.scroll_to_bottom();
    }

    /// Executa um comando localmente (usado nos testes; no terminal real o laço
    /// em `tui.rs` chama `execute_command`).
    pub fn run_command(&mut self, agent: &mut Agent, line: &str) {
        let result = execute_command(line, agent, &self.cwd.clone(), Some(self.mouse_captured));
        let toggle = result.toggle_mouse;
        if toggle {
            self.mouse_captured = !self.mouse_captured;
        }
        if result.resumed {
            self.restore_session(agent);
        }
        self.apply_command_result(result);
        self.sync_from_agent(agent);
    }

    // --- desenho ---

    pub fn render(&mut self, frame: &mut ratatui::Frame) {
        let area = frame.area();
        let cursor = self.draw(area, frame.buffer_mut());
        if let Some((x, y)) = cursor {
            frame.set_cursor_position((x, y));
        }
    }

    pub fn draw(&mut self, area: Rect, buf: &mut Buffer) -> Option<(u16, u16)> {
        if area.width < 10 || area.height < 5 {
            return None;
        }
        let parts = Layout::vertical([Constraint::Min(3), Constraint::Length(1)]).split(area);
        let main_area = parts[0];
        let footer_area = parts[1];
        let margin = if main_area.width >= 24 { 1 } else { 0 };
        let inner = Rect {
            x: main_area.x + margin,
            y: main_area.y,
            width: main_area.width.saturating_sub(margin * 2),
            height: main_area.height,
        };
        // Largura interna da caixa de entrada: bordas (2) + marcador "› " (2).
        self.input_text_width = inner.width.saturating_sub(4).max(4) as usize;

        let mut cursor = None;
        if self.dialog.is_some() {
            // Um respiro em branco entre a conversa e o diálogo; em janelas
            // baixas o diálogo encolhe (sem a linha de dica) para que a prévia
            // continue visível acima dele.
            let gap_h: u16 = if inner.height >= 8 { 1 } else { 0 };
            let desired = if inner.height >= 16 { 7 } else { 5 };
            let dialog_h = desired
                .min(inner.height.saturating_sub(gap_h + 1))
                .max(3)
                .min(inner.height);
            let split = Layout::vertical([
                Constraint::Min(1),
                Constraint::Length(gap_h),
                Constraint::Length(dialog_h),
            ])
            .split(inner);
            let conv_rect = split[0];
            let dialog_rect = split[2];
            self.render_conversation(conv_rect, buf);
            if let Some(dialog) = &self.dialog {
                render_dialog(dialog, dialog_rect, buf, &self.palette, self.glyphs);
            }
        } else {
            let menu_rows = match &self.menu {
                Some(menu) => (menu.items.len().min(6) as u16) + 2,
                None => 0,
            };
            let input_rows = self.input.layout(self.input_text_width).rows.len().min(8) as u16;
            let input_h = (input_rows + 2).min(inner.height.saturating_sub(3)).max(3);
            let mut constraints = vec![Constraint::Min(1)];
            if menu_rows > 0 {
                constraints.push(Constraint::Length(menu_rows));
            }
            constraints.push(Constraint::Length(input_h));
            let split = Layout::vertical(constraints).split(inner);
            let conv_rect = split[0];
            let input_rect = split[split.len() - 1];
            let menu_rect = if menu_rows > 0 { Some(split[1]) } else { None };
            self.render_conversation(conv_rect, buf);
            if let (Some(menu), Some(rect)) = (&self.menu, menu_rect) {
                render_menu(menu, rect, buf, &self.palette, self.glyphs);
            }
            cursor = self.render_input(input_rect, buf);
        }
        // No Windows (ConPTY), escrever na última célula da tela rola uma linha e
        // deixa lixo visual; a margem direita do rodapé mantém essa célula vazia.
        let footer_rect = Rect {
            width: footer_area.width.saturating_sub(1),
            ..footer_area
        };
        self.render_footer(footer_rect, buf);
        cursor
    }

    fn render_conversation(&mut self, rect: Rect, buf: &mut Buffer) {
        if rect.width < 8 || rect.height == 0 {
            self.scroll.view_height = 0;
            return;
        }
        let width = rect.width.max(8);
        self.transcript
            .ensure_rendered(width, &self.palette, self.glyphs);
        let total = self.transcript.total_lines();
        let view_h = rect.height as usize;
        self.scroll.total_lines = total;
        self.scroll.view_height = view_h;
        if self.scroll.follow {
            self.scroll.top = total.saturating_sub(view_h);
        } else {
            let max_top = total.saturating_sub(view_h);
            if self.scroll.top > max_top {
                self.scroll.top = max_top;
            }
            if self.scroll.top >= max_top {
                self.scroll.follow = true;
            }
        }
        let visible = self.transcript.visible_lines(self.scroll.top, view_h);
        if !visible.is_empty() {
            Paragraph::new(Text::from(visible)).render(rect, buf);
        }
    }

    fn render_input(&self, rect: Rect, buf: &mut Buffer) -> Option<(u16, u16)> {
        let p = &self.palette;
        let g = self.glyphs;
        let running = self.active_turn.is_some();
        let border_style = if running {
            Style::default().fg(p.green_dim)
        } else {
            p.green()
        };
        let hint = if self.menu.is_some() {
            " ↑↓ escolhe · Tab completa · Enter aceita · Esc fecha "
        } else if running {
            " Esc cancela a resposta · Ctrl+C duas vezes encerra "
        } else if self.input.text().is_empty() {
            " Enter envia · Ctrl+J quebra linha · / comandos · @ arquivos "
        } else if self.input.has_newline() {
            " Enter envia · Ctrl+J quebra linha · Esc limpa "
        } else {
            " Enter envia · Ctrl+J quebra linha "
        };
        let title = truncate_spans(
            &spans_of(hint, p.muted()),
            rect.width.saturating_sub(4) as usize,
            g.ellipsis(),
        );
        let block = Block::bordered()
            .border_set(g.border_set())
            .border_style(border_style)
            .title_bottom(title);
        let inner = block.inner(rect);
        block.render(rect, buf);
        if inner.width < 3 || inner.height == 0 {
            return None;
        }
        let text_width = inner.width.saturating_sub(2).max(1) as usize;
        let layout = self.input.layout(text_width);
        let total_rows = layout.rows.len();
        let max_rows = (inner.height as usize).clamp(1, 8);
        let view_h = total_rows.min(max_rows);
        let first = if layout.cursor_row >= view_h {
            layout.cursor_row + 1 - view_h
        } else {
            0
        };
        let mut lines: Vec<Line<'static>> = Vec::new();
        for (r, row) in layout.rows.iter().enumerate().skip(first).take(view_h) {
            let mut spans = vec![if r == 0 {
                Span::styled(format!("{} ", g.prompt()), p.accent())
            } else {
                Span::styled("  ", Style::default())
            }];
            if self.input.text().is_empty() && r == 0 {
                let placeholder = if running {
                    "aguarde a resposta ou Esc para cancelar (pode digitar enquanto isso)"
                } else {
                    "Digite uma tarefa, / para comandos ou @ para arquivos"
                };
                spans.push(Span::styled(placeholder.to_string(), p.muted_dim()));
            } else {
                spans.push(Span::styled(
                    row.text.replace('\t', "    "),
                    Style::default().fg(p.text),
                ));
            }
            lines.push(truncate_spans(&spans, inner.width as usize, g.ellipsis()));
        }
        if !lines.is_empty() {
            Paragraph::new(Text::from(lines)).render(inner, buf);
        }
        let cursor_row = layout.cursor_row.saturating_sub(first);
        let x = inner.x + 2 + (layout.cursor_col.min(text_width.saturating_sub(1))) as u16;
        let y = inner.y + (cursor_row as u16).min(inner.height.saturating_sub(1));
        let x = x.min(inner.x + inner.width.saturating_sub(1));
        Some((x, y))
    }

    fn render_footer(&self, area: Rect, buf: &mut Buffer) {
        if area.height == 0 || area.width == 0 {
            return;
        }
        let p = &self.palette;
        let g = self.glyphs;
        // Ordem visual: modelo, esforço, tokens, custo, acesso. Em janela
        // estreita entram primeiro modelo e custo; depois tokens e acesso (com
        // rótulo curto antes de sumir); esforço é o primeiro a sair.
        let mut segments: Vec<FooterSegment> = vec![
            FooterSegment {
                priority: 0,
                order: 0,
                variants: vec![vec![
                    Span::styled(" ", Style::default()),
                    Span::styled(sanitize_terminal(&self.welcome.model), p.primary()),
                ]],
            },
            FooterSegment {
                priority: 1,
                order: 2,
                variants: vec![vec![Span::styled(
                    format!(
                        " · {} tokens",
                        format_int(self.session.usage.total_tokens())
                    ),
                    p.muted(),
                )]],
            },
        ];
        if let Some(effort) = &self.welcome.effort {
            segments.push(FooterSegment {
                priority: 3,
                order: 1,
                variants: vec![vec![
                    Span::styled(" · esforço ", p.muted()),
                    Span::styled(sanitize_terminal(effort), p.accent()),
                ]],
            });
        }
        let mut cost = vec![Span::styled(
            format!(" · {}", format_brl(self.session.cost_brl)),
            p.muted(),
        )];
        if !self.session.cost_known {
            cost.push(Span::styled(" (parcial)", p.muted()));
        }
        segments.push(FooterSegment {
            priority: 0,
            order: 3,
            variants: vec![cost],
        });
        let access = if self.welcome.auto_approve {
            vec![
                vec![Span::styled(" · auto ligado", p.accent())],
                vec![Span::styled(" · auto", p.accent())],
            ]
        } else {
            vec![
                vec![Span::styled(" · confirmações ligadas", p.muted())],
                vec![Span::styled(" · confirmações", p.muted())],
            ]
        };
        segments.push(FooterSegment {
            priority: 2,
            order: 4,
            variants: access,
        });

        // Com o diálogo aberto, as dicas já aparecem dentro da caixa; o rodapé
        // fica só com o estado da sessão.
        let mut right: Option<Vec<Span<'static>>> = if self.dialog.is_some() {
            None
        } else if let Some(turn) = &self.active_turn {
            let secs = turn.started.elapsed().as_secs();
            let label = match turn.phase {
                Phase::Thinking => "pensando",
                Phase::Writing => "escrevendo",
                Phase::Tool => "executando ferramenta",
            };
            Some(vec![Span::styled(
                format!(
                    "{} {label}… {secs}s · Esc cancela ",
                    g.spinner(self.spinner_tick)
                ),
                p.accent(),
            )])
        } else if !self.scroll.follow {
            Some(vec![Span::styled(
                "↑ conteúdo acima · End vai ao fim ",
                p.accent(),
            )])
        } else {
            self.status_message
                .as_ref()
                .map(|message| vec![Span::styled(format!("{message} "), p.accent())])
        };

        let area_w = area.width as usize;
        let must_w: usize = segments
            .iter()
            .filter(|s| s.priority == 0)
            .map(|s| spans_width(&s.variants[0]))
            .sum();
        if let Some(r) = &right {
            let rw = spans_width(r);
            if must_w + rw + 1 > area_w {
                let avail_r = area_w.saturating_sub(must_w + 1);
                if avail_r >= 8 {
                    let fitted = truncate_spans(r, avail_r, g.ellipsis()).spans;
                    right = Some(fitted);
                } else {
                    right = None;
                }
            }
        }
        let left_budget = match &right {
            Some(r) => area_w.saturating_sub(spans_width(r) + 1),
            None => area_w,
        };
        let left = fit_footer_left(&segments, left_budget, g.ellipsis());
        let left_w = spans_width(&left);
        let mut spans: Vec<Span<'static>> = Vec::new();
        match right {
            Some(r) => {
                let right_w = spans_width(&r);
                spans.extend(left);
                spans.push(Span::styled(
                    " ".repeat(area_w.saturating_sub(left_w + right_w).max(1)),
                    Style::default(),
                ));
                spans.extend(r);
            }
            None => spans.extend(left),
        }
        Paragraph::new(Line::from(spans)).render(area, buf);
    }
}

struct FooterSegment {
    priority: u8,
    order: u8,
    variants: Vec<Vec<Span<'static>>>,
}

/// Escolhe os segmentos do rodapé que cabem em `budget`, por prioridade,
/// mantendo a ordem visual; se nem os obrigatórios couberem, trunca no fim.
fn fit_footer_left(
    segments: &[FooterSegment],
    budget: usize,
    ellipsis: &str,
) -> Vec<Span<'static>> {
    let mut indices: Vec<usize> = (0..segments.len()).collect();
    indices.sort_by_key(|&i| (segments[i].priority, segments[i].order));
    let mut chosen: Vec<(u8, Vec<Span<'static>>)> = Vec::new();
    let mut used = 0usize;
    for idx in indices {
        let seg = &segments[idx];
        let picked = seg
            .variants
            .iter()
            .find(|variant| seg.priority == 0 || used + spans_width(variant) <= budget);
        if let Some(variant) = picked {
            used += spans_width(variant);
            chosen.push((seg.order, variant.clone()));
        }
    }
    chosen.sort_by_key(|(order, _)| *order);
    let spans: Vec<Span<'static>> = chosen.into_iter().flat_map(|(_, s)| s).collect();
    if spans_width(&spans) > budget {
        truncate_spans(&spans, budget, ellipsis).spans
    } else {
        spans
    }
}

fn render_menu(menu: &MenuState, rect: Rect, buf: &mut Buffer, palette: &Palette, glyphs: Glyphs) {
    let title = match menu.kind {
        TriggerKind::Slash => format!(" comandos ({}/{}) ", menu.selected + 1, menu.items.len()),
        TriggerKind::At => format!(" arquivos ({}/{}) ", menu.selected + 1, menu.items.len()),
    };
    let block = Block::bordered()
        .border_set(glyphs.border_set())
        .border_style(Style::default().fg(palette.green_dim))
        .title_top(Line::from(Span::styled(title, palette.muted())));
    let inner = block.inner(rect);
    block.render(rect, buf);
    if inner.height == 0 || inner.width == 0 {
        return;
    }
    let max_items = inner.height as usize;
    let start = if menu.selected >= max_items {
        menu.selected + 1 - max_items
    } else {
        0
    };
    let mut lines: Vec<Line<'static>> = Vec::new();
    for (i, item) in menu.items.iter().enumerate().skip(start).take(max_items) {
        let selected = i == menu.selected;
        let marker = if selected {
            format!("{} ", glyphs.selected())
        } else {
            "  ".to_string()
        };
        let mut spans = vec![Span::styled(marker, palette.accent())];
        match item {
            MenuItem::Command {
                name,
                args,
                summary,
                ..
            } => {
                spans.push(Span::styled(
                    name.clone(),
                    if selected {
                        palette.accent()
                    } else {
                        palette.primary()
                    },
                ));
                if !args.is_empty() {
                    spans.push(Span::styled(format!(" {args}"), palette.muted()));
                }
                spans.push(Span::styled(
                    format!("  {summary}"),
                    if selected {
                        Style::default().fg(palette.text)
                    } else {
                        palette.muted()
                    },
                ));
            }
            MenuItem::File { path } => {
                spans.push(Span::styled(
                    path.clone(),
                    if selected {
                        palette.accent()
                    } else {
                        Style::default().fg(palette.text)
                    },
                ));
            }
        }
        lines.push(truncate_spans(
            &spans,
            inner.width as usize,
            glyphs.ellipsis(),
        ));
    }
    Paragraph::new(Text::from(lines)).render(inner, buf);
}

fn render_dialog(dialog: &Dialog, rect: Rect, buf: &mut Buffer, palette: &Palette, glyphs: Glyphs) {
    let title_spans = vec![
        Span::styled(format!("{} ", glyphs.warn()), palette.accent()),
        Span::styled(
            approval_title(&dialog.description, glyphs),
            palette.primary(),
        ),
        Span::styled(" ", Style::default()),
    ];
    let title = truncate_spans(
        &title_spans,
        rect.width.saturating_sub(4) as usize,
        glyphs.ellipsis(),
    );
    let block = Block::bordered()
        .border_set(glyphs.border_set())
        .border_style(palette.accent())
        .title_top(title);
    let inner = block.inner(rect);
    block.render(rect, buf);
    if inner.height == 0 || inner.width == 0 {
        return;
    }
    let mut lines: Vec<Line<'static>> = Vec::new();
    let visible = usize::from(inner.height).min(3);
    let first = dialog.selected.saturating_add(1).saturating_sub(visible);
    for i in first..first + visible {
        let selected = i == dialog.selected;
        let text = approval_option_text(i, selected, glyphs);
        let style = if selected {
            palette.accent()
        } else {
            palette.muted()
        };
        lines.push(Line::from(Span::styled(text, style)));
    }
    if inner.height >= 5 {
        lines.push(Line::default());
        lines.push(Line::from(Span::styled(
            format!(
                "{} escolhe · Enter confirma · Esc nega · 1/2/3 atalho",
                glyphs.arrow_up_down()
            ),
            palette.muted_dim(),
        )));
    }
    Paragraph::new(Text::from(lines)).render(inner, buf);
}

/// Texto do rodapé (usado nos testes para inspecionar sem desenhar).
pub fn footer_summary(session: &SessionStats, welcome: &WelcomeInfo) -> String {
    let mut s = sanitize_terminal(&welcome.model);
    if let Some(e) = &welcome.effort {
        s.push_str(&format!(" · esforço {}", sanitize_terminal(e)));
    }
    s.push_str(&format!(
        " · {} tokens · {}",
        format_int(session.usage.total_tokens()),
        format_brl(session.cost_brl)
    ));
    if !session.cost_known {
        s.push_str(" (parcial)");
    }
    if welcome.auto_approve {
        s.push_str(" · auto ligado");
    } else {
        s.push_str(" · confirmações ligadas");
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{AgentConfig, ScriptedClient};
    use crate::commands::CommandResult;
    use crate::theme::ColorDepth;
    use crossterm::event::{KeyEventState, MouseEvent};

    fn palette() -> Palette {
        Palette::new(ColorDepth::TrueColor)
    }

    fn welcome() -> WelcomeInfo {
        WelcomeInfo {
            version: "0.1.0".to_string(),
            model: "S5".to_string(),
            effort: Some("xhigh".to_string()),
            cwd: "C:\\dev\\projeto".to_string(),
            auto_approve: false,
            show_reasoning: false,
        }
    }

    fn app() -> App {
        App::new(
            palette(),
            Glyphs::new(true),
            welcome(),
            vec!["mensagem antiga".to_string()],
            PathBuf::from("."),
        )
    }

    fn key(code: KeyCode, mods: KeyModifiers) -> KeyEvent {
        KeyEvent {
            code,
            modifiers: mods,
            kind: KeyEventKind::Press,
            state: KeyEventState::NONE,
        }
    }

    fn typ(app: &mut App, text: &str) {
        for c in text.chars() {
            app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
        }
    }

    fn press(app: &mut App, code: KeyCode) {
        app.handle_key(key(code, KeyModifiers::NONE));
    }

    fn buffer_text(buf: &Buffer) -> Vec<String> {
        let area = buf.area;
        (area.y..area.bottom())
            .map(|y| {
                (area.x..area.right())
                    .map(|x| {
                        buf.cell((x, y))
                            .map(|c| c.symbol().to_string())
                            .unwrap_or_default()
                    })
                    .collect::<String>()
            })
            .collect()
    }

    fn draw(app: &mut App, width: u16, height: u16) -> (Buffer, Vec<String>) {
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        app.draw(area, &mut buf);
        let text = buffer_text(&buf);
        (buf, text)
    }

    fn joined(lines: &[String]) -> String {
        lines.join("\n")
    }

    #[test]
    fn abertura_mostra_cabecalho_compacto_entrada_e_rodape() {
        let mut a = app();
        let (_, text) = draw(&mut a, 90, 26);
        let all = joined(&text);
        assert!(all.contains("✻ ninho") && all.contains("v0.1.0"), "{all}");
        assert!(
            all.contains("modelo S5") && all.contains("esforço xhigh"),
            "{all}"
        );
        assert!(all.contains("C:\\dev\\projeto"));
        assert!(all.contains("/ajuda"), "{all}");
        // A política de acesso saiu do cabeçalho e foi para /ajuda.
        assert!(!all.contains("Dicas"), "{all}");
        assert!(!all.contains("pede confirmação"), "{all}");
        assert!(all.contains("Digite uma tarefa, / para comandos ou @ para arquivos"));
        // Borda inferior da caixa de entrada com dica de teclado.
        assert!(all.contains("Enter envia"), "{all}");
        // Rodapé.
        let footer = text.last().unwrap();
        assert!(footer.contains("S5"), "{footer}");
        assert!(footer.contains("esforço xhigh"), "{footer}");
        assert!(footer.contains("0 tokens"), "{footer}");
        assert!(footer.contains("R$"), "{footer}");
        assert!(footer.contains("confirmações ligadas"), "{footer}");
    }

    #[test]
    fn rodape_mostra_tokens_custo_e_auto_apos_uso() {
        let mut a = app();
        a.apply_ui_event(UiEvent::Usage {
            usage: TokenUsage {
                input_tokens: 1_000_000,
                cached_tokens: 0,
                output_tokens: 1_000_000,
                reasoning_tokens: 0,
            },
            session: SessionStats {
                usage: TokenUsage {
                    input_tokens: 1_000_000,
                    cached_tokens: 0,
                    output_tokens: 1_000_000,
                    reasoning_tokens: 0,
                },
                cost_brl: 3.0,
                cost_known: true,
                requests: 1,
            },
        });
        a.welcome.auto_approve = true;
        let (_, text) = draw(&mut a, 100, 20);
        let footer = text.last().unwrap();
        assert!(footer.contains("2.000.000 tokens"), "{footer}");
        assert!(footer.contains("R$ 3,00"), "{footer}");
        assert!(footer.contains("auto ligado"), "{footer}");
    }

    #[test]
    fn rodape_estreito_prioriza_modelo_e_custo_sem_truncar_confirmacoes() {
        let mut a = app();
        a.welcome.model = "S5-nano".to_string();
        a.welcome.effort = Some("low".to_string());
        a.session = SessionStats {
            usage: TokenUsage {
                input_tokens: 1_000_000,
                cached_tokens: 0,
                output_tokens: 1_000_000,
                reasoning_tokens: 0,
            },
            cost_brl: 3.0,
            cost_known: false,
            requests: 1,
        };
        for width in [40u16, 32] {
            let (_, text) = draw(&mut a, width, 16);
            let footer = text.last().unwrap();
            assert!(footer.contains("S5-nano"), "{width}: {footer:?}");
            assert!(footer.contains("R$ 3,00 (parcial)"), "{width}: {footer:?}");
            assert!(!footer.contains("confirmaç"), "{width}: {footer:?}");
            assert!(!footer.contains('…'), "{width}: {footer:?}");
        }
        // Com espaço para os tokens, eles entram antes de esforço e acesso.
        let (_, text) = draw(&mut a, 52, 16);
        let footer = text.last().unwrap();
        assert!(footer.contains("S5-nano"), "{footer:?}");
        assert!(footer.contains("2.000.000 tokens"), "{footer:?}");
        assert!(footer.contains("R$ 3,00 (parcial)"), "{footer:?}");
        assert!(!footer.contains('…'), "{footer:?}");
    }

    #[test]
    fn digitar_envia_turno_e_registra_mensagem() {
        let mut a = app();
        typ(&mut a, "olá");
        let (_, text) = draw(&mut a, 80, 20);
        assert!(text.iter().any(|l| l.contains("› olá")), "{:?}", text);
        press(&mut a, KeyCode::Enter);
        let actions = a.take_actions();
        assert_eq!(actions, vec![Action::SubmitTurn("olá".to_string())]);
        assert!(a.input.text().is_empty());
        let (_, text) = draw(&mut a, 80, 20);
        // A mensagem do usuário aparece na conversa, com o marcador; a caixa
        // de entrada volta vazia com o placeholder.
        assert!(
            text.iter().any(|l| l.contains("› olá")),
            "mensagem do usuário deveria estar na conversa: {text:?}"
        );
        assert!(text.iter().any(|l| l.contains("Digite uma tarefa")));
    }

    #[test]
    fn quebra_de_linha_por_ctrl_j_alt_enter_shift_enter_e_barra() {
        let mut a = app();
        typ(&mut a, "linha um");
        a.handle_key(key(KeyCode::Char('j'), KeyModifiers::CONTROL));
        typ(&mut a, "linha dois");
        assert_eq!(a.input.text(), "linha um\nlinha dois");
        a.handle_key(key(KeyCode::Enter, KeyModifiers::ALT));
        assert_eq!(a.input.text(), "linha um\nlinha dois\n");
        a.handle_key(key(KeyCode::Enter, KeyModifiers::SHIFT));
        assert_eq!(a.input.text(), "linha um\nlinha dois\n\n");
        // barra invertida no fim + Enter troca a barra por quebra.
        a.input.clear();
        typ(&mut a, "abc\\");
        press(&mut a, KeyCode::Enter);
        assert_eq!(a.input.text(), "abc\n");
        assert!(a.take_actions().is_empty());
        // A caixa cresce com as linhas.
        let (_, text) = draw(&mut a, 60, 16);
        assert!(text.iter().filter(|l| l.contains('│')).count() >= 4);
        // Enter normal envia.
        typ(&mut a, "fim");
        press(&mut a, KeyCode::Enter);
        assert_eq!(
            a.take_actions(),
            vec![Action::SubmitTurn("abc\nfim".to_string())]
        );
    }

    #[test]
    fn menu_barra_filtra_move_e_aceita_comando() {
        let mut a = app();
        typ(&mut a, "/");
        let (_, text) = draw(&mut a, 90, 26);
        let all = joined(&text);
        assert!(all.contains("comandos"), "{all}");
        assert!(
            all.contains("/ajuda") && all.contains("/modelo") && all.contains("mostra a ajuda")
        );
        typ(&mut a, "esf");
        let (_, text) = draw(&mut a, 90, 26);
        let all = joined(&text);
        assert!(
            all.contains("/esforco") && all.contains("mostra ou define"),
            "{all}"
        );
        assert!(!all.contains("mostra a ajuda"), "{all}");
        // Tab completa com espaço (comando com argumento).
        press(&mut a, KeyCode::Tab);
        assert_eq!(a.input.text(), "/esforco ");
        assert!(!a.dialog_open());
        // Enter com argumento digitado vira comando.
        typ(&mut a, "high");
        press(&mut a, KeyCode::Enter);
        assert_eq!(
            a.take_actions(),
            vec![Action::Command("/esforco high".to_string())]
        );
    }

    #[test]
    fn menu_barra_enter_em_comando_sem_argumento_executa_e_setas_escolhem() {
        let mut a = app();
        typ(&mut a, "/");
        press(&mut a, KeyCode::Down);
        press(&mut a, KeyCode::Down);
        press(&mut a, KeyCode::Down);
        let selected = a.menu.as_ref().unwrap().selected;
        assert_eq!(selected, 3);
        let items = a.menu.as_ref().unwrap().items.clone();
        let name = match &items[3] {
            MenuItem::Command { name, .. } => name.clone(),
            _ => panic!("esperava comando"),
        };
        assert_eq!(name, "/raciocinio");
        press(&mut a, KeyCode::Enter);
        assert_eq!(a.take_actions(), vec![Action::Command(name)]);
    }

    #[test]
    fn menu_barra_enter_no_meio_do_texto_nao_executa_nem_apaga_a_mensagem() {
        let mut a = app();
        typ(&mut a, "explique /limpar");
        let selected = match a.menu.as_ref().unwrap().selected_item().unwrap() {
            MenuItem::Command { name, .. } => name.clone(),
            other => panic!("esperava comando, veio {other:?}"),
        };
        assert_eq!(selected, "/limpar");
        press(&mut a, KeyCode::Enter);
        assert!(
            a.take_actions().is_empty(),
            "não deveria executar comando no meio do texto"
        );
        assert!(a.menu.is_none());
        assert_eq!(a.input.text(), "explique /limpar");
        // O segundo Enter envia a frase inteira como mensagem.
        press(&mut a, KeyCode::Enter);
        assert_eq!(
            a.take_actions(),
            vec![Action::SubmitTurn("explique /limpar".to_string())]
        );
    }

    #[test]
    fn menu_arroba_usa_arquivos_e_completa() {
        let mut a = app();
        a.files = Some(vec![
            "src/main.rs".to_string(),
            "src/lib.rs".to_string(),
            "README.md".to_string(),
        ]);
        typ(&mut a, "leia @li");
        let (_, text) = draw(&mut a, 90, 24);
        let all = joined(&text);
        assert!(all.contains("arquivos (1/1)"), "{all}");
        assert!(all.contains("src/lib.rs"), "{all}");
        press(&mut a, KeyCode::Enter);
        assert_eq!(a.input.text(), "leia @src/lib.rs ");
        assert!(a.take_actions().is_empty());
        assert!(a.menu.is_none() || a.menu.as_ref().unwrap().items.is_empty());
    }

    #[test]
    fn esc_fecha_menu_limpa_entrada_e_cancela_turno() {
        let mut a = app();
        typ(&mut a, "/aj");
        assert!(a.menu.is_some());
        press(&mut a, KeyCode::Esc);
        assert!(a.menu.is_none());
        assert_eq!(a.input.text(), "/aj");
        press(&mut a, KeyCode::Esc);
        assert!(a.input.text().is_empty());
        // Cancelamento durante turno.
        let cancel = CancelToken::new();
        a.start_turn(cancel.clone());
        assert!(a.turn_active());
        press(&mut a, KeyCode::Esc);
        assert!(cancel.is_cancelled());
        assert!(!a.should_quit());
    }

    #[test]
    fn ctrl_c_duas_vezes_encerra_e_uma_limpa_entrada() {
        let mut a = app();
        typ(&mut a, "texto");
        a.handle_key(key(KeyCode::Char('c'), KeyModifiers::CONTROL));
        assert!(a.input.text().is_empty());
        assert!(!a.should_quit());
        a.handle_key(key(KeyCode::Char('c'), KeyModifiers::CONTROL));
        assert!(a.should_quit());
    }

    #[test]
    fn ctrl_d_com_entrada_vazia_encerra_e_com_texto_apaga() {
        let mut a = app();
        typ(&mut a, "ab");
        a.handle_key(key(KeyCode::Left, KeyModifiers::NONE));
        a.handle_key(key(KeyCode::Char('d'), KeyModifiers::CONTROL));
        assert_eq!(a.input.text(), "a");
        assert!(!a.should_quit());
        a.input.clear();
        a.handle_key(key(KeyCode::Char('d'), KeyModifiers::CONTROL));
        assert!(a.should_quit());
    }

    #[test]
    fn historico_com_setas_quando_entrada_e_de_uma_linha() {
        let mut a = app();
        press(&mut a, KeyCode::Up);
        assert_eq!(a.input.text(), "mensagem antiga");
        press(&mut a, KeyCode::Down);
        assert_eq!(a.input.text(), "");
        typ(&mut a, "rascunho");
        press(&mut a, KeyCode::Up);
        assert_eq!(a.input.text(), "mensagem antiga");
        press(&mut a, KeyCode::Down);
        assert_eq!(a.input.text(), "rascunho");
    }

    #[test]
    fn setas_em_entrada_multilinha_movem_cursor_e_nao_historico() {
        let mut a = app();
        typ(&mut a, "abc");
        a.handle_key(key(KeyCode::Char('j'), KeyModifiers::CONTROL));
        typ(&mut a, "def");
        press(&mut a, KeyCode::Up);
        assert_eq!(a.input.cursor(), 3);
        assert!(!a.input.text().is_empty());
    }

    #[test]
    fn turno_com_streaming_mostra_spinner_texto_e_cancelamento() {
        let mut a = app();
        typ(&mut a, "faça");
        press(&mut a, KeyCode::Enter);
        let actions = a.take_actions();
        let prompt = a.welcome.clone();
        assert_eq!(actions.len(), 1);
        a.start_turn(CancelToken::new());
        a.apply_ui_event(UiEvent::RequestStart);
        let (_, text) = draw(&mut a, 90, 24);
        let footer = text.last().unwrap();
        assert!(footer.contains("pensando"), "{footer}");
        assert!(footer.contains("Esc cancela"), "{footer}");

        a.apply_ui_event(UiEvent::TextDelta("Olá **mundo**".to_string()));
        let (_, text) = draw(&mut a, 90, 24);
        let all = joined(&text);
        assert!(all.contains("Olá mundo"), "{all}");
        assert!(text.last().unwrap().contains("escrevendo"));
        assert!(prompt.model == "S5");

        // Durante o turno, Enter não envia e Esc cancela.
        typ(&mut a, "outra");
        press(&mut a, KeyCode::Enter);
        assert!(a.take_actions().is_empty());
        a.apply_ui_event(UiEvent::TurnFinished(Err(AgentError::Cancelled)));
        assert!(!a.turn_active());
        let (_, text) = draw(&mut a, 90, 24);
        let all = joined(&text);
        assert!(all.contains("(resposta cancelada)"), "{all}");
    }

    #[test]
    fn dialogo_de_confirmacao_navega_com_setas_e_enter() {
        let mut a = app();
        let cancel = CancelToken::new();
        a.start_turn(cancel);
        a.apply_ui_event(UiEvent::RequestStart);
        let info = ToolCallInfo {
            name: "write".to_string(),
            description: "write a.txt".to_string(),
            arg: "a.txt".to_string(),
            change: None,
        };
        a.apply_ui_event(UiEvent::ToolCall(info));
        let (tx, rx) = mpsc::sync_channel(1);
        a.apply_ui_event(UiEvent::Approval {
            description: "write a.txt".to_string(),
            preview: "⚠ ATENÇÃO: caminho FORA do diretório do projeto: ../a.txt\n+ conteúdo"
                .to_string(),
            responder: tx,
        });
        let (_, text) = draw(&mut a, 90, 24);
        let all = joined(&text);
        assert!(all.contains("Permitir write a.txt?"), "{all}");
        assert!(all.contains("❯ Sim"), "{all}");
        assert!(all.contains("Sim, liberar nesta sessão"), "{all}");
        assert!(all.contains("Não"), "{all}");
        assert!(all.contains("FORA do diretório do projeto"), "{all}");
        assert!(all.contains("Enter confirma"), "{all}");
        assert!(
            text.last().unwrap().contains("confirmações ligadas"),
            "{}",
            text.last().unwrap()
        );

        // Desce duas vezes até "Não" e volta uma para "Sim, liberar nesta sessão".
        press(&mut a, KeyCode::Down);
        press(&mut a, KeyCode::Down);
        press(&mut a, KeyCode::Up);
        press(&mut a, KeyCode::Enter);
        assert_eq!(rx.try_recv().unwrap(), ApprovalDecision::AlwaysAllow);
        assert!(!a.dialog_open());
        let (_, text) = draw(&mut a, 90, 24);
        let all = joined(&text);
        assert!(all.contains("Sim, liberar nesta sessão"), "{all}");
        assert!(all.contains("Esc cancela a resposta"), "{all}");
    }

    #[test]
    fn dialogo_tem_respiro_e_mostra_previa_em_janela_baixa() {
        let mut a = app();
        a.start_turn(CancelToken::new());
        a.apply_ui_event(UiEvent::RequestStart);
        let info = ToolCallInfo {
            name: "write".to_string(),
            description: "write a.txt".to_string(),
            arg: "a.txt".to_string(),
            change: None,
        };
        a.apply_ui_event(UiEvent::ToolCall(info));
        let preview = "⚠ ATENÇÃO: caminho FORA do diretório do projeto: ../a.txt\n+ linha 1\n+ linha 2\n+ linha 3\n+ linha final";
        let (tx, _rx) = mpsc::sync_channel(1);
        a.apply_ui_event(UiEvent::Approval {
            description: "write a.txt".to_string(),
            preview: preview.to_string(),
            responder: tx,
        });
        let (_, text) = draw(&mut a, 90, 12);
        let all = joined(&text);
        assert!(all.contains("Permitir write a.txt?"), "{all}");
        assert!(
            all.contains("+ linha final"),
            "prévia deveria continuar visível: {all}"
        );
        assert!(all.contains("❯ Sim") && all.contains("Não"), "{all}");
        let title_row = text
            .iter()
            .position(|l| l.contains("Permitir write a.txt?"))
            .unwrap();
        assert!(title_row >= 1);
        assert!(
            text[title_row - 1].trim().is_empty(),
            "faltou respiro acima do diálogo: {:?}",
            text[title_row - 1]
        );
        assert!(
            text[title_row].trim_start().starts_with('╭'),
            "{:?}",
            text[title_row]
        );

        // Em janela alta o diálogo mantém a linha de dica abaixo das opções.
        let (_, text) = draw(&mut a, 90, 24);
        let all = joined(&text);
        assert!(all.contains("Enter confirma"), "{all}");
        let title_row = text
            .iter()
            .position(|l| l.contains("Permitir write a.txt?"))
            .unwrap();
        assert!(
            text[title_row - 1].trim().is_empty(),
            "{:?}",
            text[title_row - 1]
        );
    }

    #[test]
    fn metadados_do_cabecalho_e_rodape_sao_sanitizados() {
        let dirty = WelcomeInfo {
            version: "0.1.0".to_string(),
            model: "S5\x1b]0;modelo\x07".to_string(),
            effort: Some("high\x1b]0;esforco\x07".to_string()),
            cwd: "C:\\dev\\\x1b]0;pasta\x07projeto".to_string(),
            auto_approve: false,
            show_reasoning: false,
        };
        let mut a = App::new(
            palette(),
            Glyphs::new(true),
            dirty,
            vec![],
            PathBuf::from("."),
        );
        let (_, text) = draw(&mut a, 90, 24);
        let all = joined(&text);
        assert!(!all.contains('\x1b'), "{all:?}");
        assert!(!all.contains("]0;"), "{all:?}");
        assert!(all.contains("C:\\dev\\projeto"), "{all}");
        let footer = text.last().unwrap();
        assert!(footer.contains("S5"), "{footer:?}");
        assert!(footer.contains("high"), "{footer:?}");
    }

    #[test]
    fn esc_no_dialogo_nega_e_numero_escolhe_direto() {
        let mut a = app();
        a.start_turn(CancelToken::new());
        a.apply_ui_event(UiEvent::RequestStart);
        a.apply_ui_event(UiEvent::ToolCall(ToolCallInfo {
            name: "shell".to_string(),
            description: "shell rm x".to_string(),
            arg: "rm x".to_string(),
            change: None,
        }));
        let (tx, rx) = mpsc::sync_channel(1);
        a.apply_ui_event(UiEvent::Approval {
            description: "shell rm x".to_string(),
            preview: "shell: rm x".to_string(),
            responder: tx,
        });
        press(&mut a, KeyCode::Esc);
        assert_eq!(rx.try_recv().unwrap(), ApprovalDecision::Deny);
        assert!(!a.dialog_open());

        let (tx, rx) = mpsc::sync_channel(1);
        a.tool_index = a.transcript.last_index();
        a.apply_ui_event(UiEvent::Approval {
            description: "shell rm y".to_string(),
            preview: "shell: rm y".to_string(),
            responder: tx,
        });
        a.handle_key(key(KeyCode::Char('2'), KeyModifiers::NONE));
        assert_eq!(rx.try_recv().unwrap(), ApprovalDecision::AlwaysAllow);
    }

    #[test]
    fn rolagem_manual_mantem_posicao_e_volta_ao_fim_quando_no_fim() {
        let mut a = app();
        let big = (0..60)
            .map(|i| format!("linha {i} do aviso"))
            .collect::<Vec<_>>()
            .join("\n");
        a.apply_ui_event(UiEvent::Incomplete);
        a.transcript.push(BlockKind::Notice {
            level: NoticeLevel::Plain,
            text: big,
        });
        let (_, _) = draw(&mut a, 80, 20);
        assert!(a.scroll.follow);
        let top_before = a.scroll.top;
        assert!(top_before > 0);
        press(&mut a, KeyCode::PageUp);
        assert!(!a.scroll.follow);
        assert!(a.scroll.top < top_before);
        let top_after_scroll = a.scroll.top;
        // Chega texto novo: se o usuário não está no fim, a posição não pula.
        a.apply_ui_event(UiEvent::TextDelta("resposta nova\n".to_string()));
        let (_, text) = draw(&mut a, 80, 20);
        assert_eq!(a.scroll.top, top_after_scroll);
        assert!(text.last().unwrap().contains("conteúdo acima"));
        // End volta ao fim e volta a acompanhar.
        a.handle_key(key(KeyCode::End, KeyModifiers::CONTROL));
        assert!(a.scroll.follow);
        draw(&mut a, 80, 20);
        assert!(a.scroll.top >= 20);
        // Roda do mouse também rola.
        let mouse = MouseEvent {
            kind: MouseEventKind::ScrollUp,
            column: 0,
            row: 0,
            modifiers: KeyModifiers::NONE,
        };
        a.handle_mouse(mouse);
        assert!(!a.scroll.follow);
    }

    #[test]
    fn redimensionar_para_tela_pequena_nao_quebra() {
        let mut a = app();
        typ(&mut a, "/");
        for (w, h) in [(40, 12), (24, 8), (120, 40), (12, 6)] {
            let area = Rect::new(0, 0, w, h);
            let mut buf = Buffer::empty(area);
            a.draw(area, &mut buf);
        }
        let (_, text) = draw(&mut a, 40, 12);
        assert!(text.iter().any(|l| l.contains("S5")), "{:?}", text);
    }

    #[test]
    fn modo_sem_cor_e_ascii_desenhando() {
        let mut a = App::new(
            Palette::new(ColorDepth::None),
            Glyphs::new(false),
            welcome(),
            vec![],
            PathBuf::from("."),
        );
        let (buf, text) = draw(&mut a, 80, 24);
        let all = joined(&text);
        assert!(all.contains("+---"), "{all}");
        assert!(all.contains("ninho"), "{all}");
        assert!(all.contains("> Digite uma tarefa"), "{all}");
        // Células não usam cor quando a paleta é sem cor.
        assert!(buf.cell((0, 0)).unwrap().fg == ratatui::style::Color::Reset);
    }

    #[test]
    fn aplicar_resultado_de_comando_e_limpar() {
        let mut a = app();
        a.transcript.push(BlockKind::User("oi".to_string()));
        a.apply_command_result(CommandResult {
            messages: vec![crate::commands::Message {
                level: MessageLevel::Info,
                text: "Comando executado.".to_string(),
            }],
            cleared: true,
            ..Default::default()
        });
        let (_, text) = draw(&mut a, 80, 20);
        let all = joined(&text);
        assert!(all.contains("Comando executado."), "{all}");
        assert!(!all.contains("› oi"), "{all}");
        assert!(all.contains("ninho"));
        a.apply_command_result(CommandResult {
            quit: true,
            ..Default::default()
        });
        assert!(a.should_quit());
    }

    #[test]
    fn comando_pelo_app_sincroniza_estado_do_agente() {
        let mut a = app();
        let cwd = PathBuf::from(".");
        let config = AgentConfig {
            model: "S5".to_string(),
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
        let mut agent = Agent::new(Box::new(ScriptedClient::new(vec![])), config);
        a.run_command(&mut agent, "/modelo sabia-4");
        let (_, text) = draw(&mut a, 90, 22);
        let footer = text.last().unwrap();
        assert!(footer.contains("sabia-4"), "{footer}");
        assert!(!footer.contains("esforço"), "{footer}");
        a.run_command(&mut agent, "/auto");
        let (_, text) = draw(&mut a, 90, 22);
        assert!(text.last().unwrap().contains("auto ligado"));
        a.run_command(&mut agent, "/mouse");
        assert!(!a.mouse_captured);
        a.run_command(&mut agent, "/mouse");
        assert!(a.mouse_captured);
        a.run_command(&mut agent, "/custo");
        let (_, text) = draw(&mut a, 90, 22);
        assert!(joined(&text).contains("Sessão atual"));
    }

    #[test]
    fn ultima_celula_da_tela_fica_vazia_para_nao_rolar_no_windows() {
        let mut a = app();
        for (w, h) in [(90u16, 24u16), (110, 34), (60, 16)] {
            let (buf, _) = draw(&mut a, w, h);
            let cell = buf.cell((w - 1, h - 1)).unwrap();
            assert_eq!(cell.symbol(), " ", "abertura {w}x{h}");
        }
        a.start_turn(CancelToken::new());
        a.apply_ui_event(UiEvent::RequestStart);
        let (tx, _rx) = mpsc::sync_channel(1);
        a.apply_ui_event(UiEvent::Approval {
            description: "edit a.txt".to_string(),
            preview: "a".to_string(),
            responder: tx,
        });
        let (buf, _) = draw(&mut a, 110, 34);
        assert_eq!(buf.cell((109, 33)).unwrap().symbol(), " ");
    }

    #[test]
    fn colar_texto_multilinha_normaliza_quebras() {
        let mut a = app();
        a.handle_paste("linha 1\r\nlinha 2\rlinha 3");
        assert_eq!(a.input.text(), "linha 1\nlinha 2\nlinha 3");
        assert_eq!(a.input.cursor(), a.input.text().len());
    }
}
