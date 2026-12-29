//! Blocos da conversa exibidos no painel principal da tela cheia, com cache
//! de renderização por largura: boas-vindas, mensagens, respostas em Markdown,
//! ferramentas (com prévia de confirmação e diff colorido) e avisos.

use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

use crate::complete::APPROVAL_OPTIONS;
use crate::diff::{self, render_diff_lines};
use crate::markdown::render_markdown;
use crate::sanitize::sanitize_terminal;
use crate::textutil::{spans_of, spans_width, str_width, wrap_spans};
use crate::theme::{Glyphs, Palette};
use crate::tools::{ToolCallInfo, ToolOutcome};
use crate::ui::summarize_tool_result;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WelcomeInfo {
    pub version: String,
    pub model: String,
    pub effort: Option<String>,
    pub cwd: String,
    pub auto_approve: bool,
    pub show_reasoning: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeLevel {
    Info,
    Plain,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolDecision {
    Allowed,
    AlwaysAllowed,
    Denied,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockKind {
    Welcome(WelcomeInfo),
    User(String),
    Assistant {
        text: String,
        streaming: bool,
        cancelled: bool,
    },
    Reasoning {
        text: String,
        streaming: bool,
    },
    Tool {
        info: ToolCallInfo,
        preview: Option<String>,
        decision: Option<ToolDecision>,
        outcome: Option<ToolOutcome>,
        approval_pending: bool,
    },
    Notice {
        level: NoticeLevel,
        text: String,
    },
}

pub struct Block {
    pub kind: BlockKind,
    version: u64,
    cache: Option<(u16, u64, Vec<Line<'static>>)>,
}

impl Block {
    fn new(kind: BlockKind) -> Self {
        Self {
            kind,
            version: 0,
            cache: None,
        }
    }

    pub fn touch(&mut self) {
        self.version = self.version.wrapping_add(1);
        self.cache = None;
    }

    fn ensure(&mut self, width: u16, palette: &Palette, glyphs: Glyphs) -> &[Line<'static>] {
        let stale = match &self.cache {
            Some((w, v, _)) => *w != width || *v != self.version,
            None => true,
        };
        if stale {
            let lines = render_block(&self.kind, width as usize, palette, glyphs);
            self.cache = Some((width, self.version, lines));
        }
        &self.cache.as_ref().unwrap().2
    }
}

pub struct Transcript {
    blocks: Vec<Block>,
}

impl Transcript {
    pub fn new(welcome: WelcomeInfo) -> Self {
        Self {
            blocks: vec![Block::new(BlockKind::Welcome(welcome))],
        }
    }

    pub fn reset_to_welcome(&mut self, welcome: WelcomeInfo) {
        self.blocks.clear();
        self.blocks.push(Block::new(BlockKind::Welcome(welcome)));
    }

    pub fn blocks(&self) -> &[Block] {
        &self.blocks
    }

    pub fn push(&mut self, kind: BlockKind) -> usize {
        self.blocks.push(Block::new(kind));
        self.blocks.len() - 1
    }

    pub fn last_index(&self) -> Option<usize> {
        self.blocks.len().checked_sub(1)
    }

    pub fn update(&mut self, index: usize, f: impl FnOnce(&mut BlockKind)) {
        if let Some(block) = self.blocks.get_mut(index) {
            f(&mut block.kind);
            block.touch();
        }
    }

    /// Atualiza o último bloco (atalho para streaming, que sempre mexe no fim).
    pub fn update_last(&mut self, f: impl FnOnce(&mut BlockKind)) {
        if let Some(index) = self.last_index() {
            self.update(index, f);
        }
    }

    pub fn ensure_rendered(&mut self, width: u16, palette: &Palette, glyphs: Glyphs) {
        for block in &mut self.blocks {
            block.ensure(width, palette, glyphs);
        }
    }

    pub fn total_lines(&self) -> usize {
        self.blocks
            .iter()
            .map(|b| b.cache.as_ref().map(|(_, _, l)| l.len()).unwrap_or(0))
            .sum()
    }

    /// Clona apenas as linhas visíveis (intervalo `[start, start+height)`).
    pub fn visible_lines(&self, start: usize, height: usize) -> Vec<Line<'static>> {
        let mut out = Vec::new();
        let mut offset = 0usize;
        let end = start.saturating_add(height);
        for block in &self.blocks {
            let Some((_, _, lines)) = &block.cache else {
                continue;
            };
            let block_start = offset;
            let block_end = offset + lines.len();
            offset = block_end;
            if block_end <= start {
                continue;
            }
            if block_start >= end {
                break;
            }
            let from = start.saturating_sub(block_start);
            let to = (end - block_start).min(lines.len());
            if from < to {
                out.extend(lines[from..to].iter().cloned());
            }
        }
        out
    }

    /// Todas as linhas renderizadas (usado nos testes e ao rolar).
    pub fn all_lines(&self) -> Vec<Line<'static>> {
        let mut out = Vec::new();
        for block in &self.blocks {
            if let Some((_, _, lines)) = &block.cache {
                out.extend(lines.iter().cloned());
            }
        }
        out
    }
}

pub fn tool_display_name(name: &str) -> &str {
    match name {
        "read" => "Ler",
        "write" => "Escrever",
        "edit" => "Editar",
        "list" => "Listar",
        "grep" => "Buscar",
        "shell" => "Shell",
        other => other,
    }
}

fn push_blank(out: &mut Vec<Line<'static>>) {
    let last_is_blank = out
        .last()
        .is_none_or(|l| l.spans.iter().all(|s| s.content.trim().is_empty()));
    if !last_is_blank {
        out.push(Line::default());
    }
}

/// Renderiza um bloco na largura dada. Puro: depende só do bloco e da largura.
pub fn render_block(
    kind: &BlockKind,
    width: usize,
    palette: &Palette,
    glyphs: Glyphs,
) -> Vec<Line<'static>> {
    let width = width.max(8);
    let mut out = Vec::new();
    match kind {
        BlockKind::Welcome(info) => {
            out.extend(render_welcome(info, width, palette, glyphs));
        }
        BlockKind::User(text) => {
            let content = spans_of(
                &sanitize_terminal(text),
                Style::default()
                    .fg(palette.text)
                    .add_modifier(Modifier::BOLD),
            );
            let prefix = spans_of(&format!("{} ", glyphs.prompt()), palette.accent());
            let continuation = spans_of("  ", Style::default());
            out.extend(wrap_spans(&prefix, &continuation, &content, width));
            push_blank(&mut out);
        }
        BlockKind::Assistant {
            text,
            streaming,
            cancelled,
        } => {
            let clean = sanitize_terminal(text);
            let has_text = !clean.trim().is_empty();
            if has_text {
                let mut lines = render_markdown(&clean, width, palette, glyphs);
                if *cancelled {
                    let style = palette.muted().add_modifier(Modifier::ITALIC);
                    lines.push(Line::from(Span::styled("(resposta cancelada)", style)));
                }
                out.extend(lines);
                push_blank(&mut out);
            } else if *cancelled {
                out.push(Line::from(Span::styled(
                    "(resposta cancelada)",
                    palette.muted().add_modifier(Modifier::ITALIC),
                )));
                push_blank(&mut out);
            } else if !*streaming {
                // Nada a mostrar enquanto o modelo ainda não mandou texto.
            }
        }
        BlockKind::Reasoning { text, .. } => {
            let clean = sanitize_terminal(text);
            if !clean.trim().is_empty() {
                let style = palette.muted().add_modifier(Modifier::ITALIC);
                let content = spans_of(clean.trim_end(), style);
                let prefix = spans_of("· ", palette.green());
                let cont = spans_of("  ", Style::default());
                out.extend(wrap_spans(&prefix, &cont, &content, width));
                push_blank(&mut out);
            }
        }
        BlockKind::Tool {
            info,
            preview,
            decision,
            outcome,
            approval_pending,
        } => {
            out.push(tool_header_line(info, palette, glyphs, *approval_pending));
            if let Some(preview) = preview {
                out.extend(render_preview(preview, width, palette, glyphs));
            }
            if let Some(decision) = decision {
                let (label, style) = match decision {
                    ToolDecision::Allowed => ("Sim", palette.primary()),
                    ToolDecision::AlwaysAllowed => ("Sim, liberar nesta sessão", palette.accent()),
                    ToolDecision::Denied => ("Não", palette.error()),
                };
                out.push(Line::from(vec![
                    Span::styled(
                        format!("  {} ", glyphs.branch()),
                        Style::default().fg(palette.green_dim),
                    ),
                    Span::styled(label.to_string(), style),
                ]));
            }
            if let Some(outcome) = outcome {
                let summary = summarize_tool_result(&info.name, outcome);
                let base_style = if outcome.success {
                    palette.muted()
                } else {
                    palette.error()
                };
                for (i, line) in summary.iter().enumerate() {
                    let prefix = if i == 0 {
                        format!("  {} ", glyphs.branch())
                    } else {
                        "    ".to_string()
                    };
                    let content = spans_of(&sanitize_terminal(line), base_style);
                    let prefix_spans = spans_of(&prefix, Style::default().fg(palette.green_dim));
                    let cont = spans_of("    ", Style::default());
                    out.extend(wrap_spans(&prefix_spans, &cont, &content, width));
                }
                if outcome.success
                    && let Some(change) = &info.change
                {
                    let diff = diff::line_diff(&change.old, &change.new);
                    let diff_lines = render_diff_lines(&diff, 16, palette, glyphs.ellipsis());
                    for line in diff_lines {
                        let mut spans = vec![Span::styled("    ", Style::default())];
                        spans.extend(line.spans);
                        out.push(Line::from(spans));
                    }
                }
            }
            push_blank(&mut out);
        }
        BlockKind::Notice { level, text } => {
            let clean = sanitize_terminal(text);
            for paragraph in clean.split('\n') {
                let paragraph = paragraph.trim_end();
                match level {
                    NoticeLevel::Plain => {
                        if paragraph.is_empty() {
                            continue;
                        }
                        let style = Style::default().fg(palette.text);
                        out.extend(wrap_spans(&[], &[], &spans_of(paragraph, style), width));
                    }
                    NoticeLevel::Info => {
                        if paragraph.trim().is_empty() {
                            continue;
                        }
                        let style = palette.muted();
                        let prefix = spans_of("· ", palette.green());
                        let cont = spans_of("  ", Style::default());
                        out.extend(wrap_spans(
                            &prefix,
                            &cont,
                            &spans_of(paragraph, style),
                            width,
                        ));
                    }
                    NoticeLevel::Error => {
                        let style = palette.error();
                        let prefix =
                            spans_of("erro: ", palette.error().add_modifier(Modifier::BOLD));
                        let cont = spans_of("      ", Style::default());
                        out.extend(wrap_spans(
                            &prefix,
                            &cont,
                            &spans_of(paragraph, style),
                            width,
                        ));
                    }
                }
            }
            push_blank(&mut out);
        }
    }
    out
}

fn tool_header_line(
    info: &ToolCallInfo,
    palette: &Palette,
    glyphs: Glyphs,
    pending: bool,
) -> Line<'static> {
    let dot_style = if pending {
        palette.accent()
    } else {
        palette.primary()
    };
    let mut spans = vec![
        Span::styled(format!("{} ", glyphs.dot()), dot_style),
        Span::styled(
            tool_display_name(&info.name).to_string(),
            Style::default()
                .fg(palette.text)
                .add_modifier(Modifier::BOLD),
        ),
    ];
    let arg = sanitize_terminal(&info.arg);
    if !arg.trim().is_empty() {
        let _ = str_width(&arg);
        spans.push(Span::styled("(", palette.muted()));
        spans.push(Span::styled(arg, palette.muted()));
        spans.push(Span::styled(")", palette.muted()));
    }
    Line::from(spans)
}

/// Linhas da prévia de confirmação, destacando avisos e linhas de diff.
fn render_preview(
    preview: &str,
    width: usize,
    palette: &Palette,
    glyphs: Glyphs,
) -> Vec<Line<'static>> {
    let mut out = Vec::new();
    let bar = format!("  {} ", glyphs.quote_bar());
    let prefix = spans_of(&bar, Style::default().fg(palette.green_dim));
    let cont = spans_of(&" ".repeat(str_width(&bar)), Style::default());
    for raw in preview.lines() {
        let clean = sanitize_terminal(raw);
        let trimmed = clean.trim_start();
        let style = if trimmed.starts_with('⚠') || clean.contains("FORA do diretório") {
            palette.warning().add_modifier(Modifier::BOLD)
        } else if trimmed.starts_with("+ ") || trimmed == "+" {
            Style::default().fg(palette.diff_add)
        } else if trimmed.starts_with("- ") || trimmed == "-" {
            Style::default().fg(palette.diff_del)
        } else {
            palette.muted()
        };
        if clean.trim().is_empty() {
            out.push(Line::from(vec![prefix[0].clone()]));
            continue;
        }
        out.extend(wrap_spans(&prefix, &cont, &spans_of(&clean, style), width));
    }
    out
}

/// Caixa de boas-vindas exibida no topo da conversa ao abrir o ninho.
pub fn render_welcome(
    info: &WelcomeInfo,
    width: usize,
    palette: &Palette,
    glyphs: Glyphs,
) -> Vec<Line<'static>> {
    let box_w = width.clamp(24, 78);
    let inner = box_w - 2;
    let content_w = inner.saturating_sub(2); // 1 coluna de padding de cada lado
    let border = glyphs.border_set();

    let mut body: Vec<Line<'static>> = Vec::new();
    // Título.
    let title = vec![
        Span::styled("ninho", palette.primary()),
        Span::styled(
            format!(
                "  · agente de código para modelos Maritaca AI · v{}",
                info.version
            ),
            palette.muted(),
        ),
    ];
    body.push(Line::from(title));
    body.push(Line::default());
    // Modelo e esforço.
    let mut model_spans = vec![
        Span::styled("Modelo  ", palette.muted()),
        Span::styled(info.model.clone(), palette.primary()),
    ];
    if let Some(effort) = &info.effort {
        model_spans.push(Span::styled(" · esforço ", palette.muted()));
        model_spans.push(Span::styled(effort.clone(), palette.accent()));
    }
    if info.show_reasoning {
        model_spans.push(Span::styled(" · raciocínio visível", palette.muted()));
    }
    body.push(Line::from(model_spans));
    // Pasta.
    body.push(Line::from(vec![
        Span::styled("Pasta   ", palette.muted()),
        Span::styled(info.cwd.clone(), Style::default().fg(palette.text)),
    ]));
    // Acesso.
    let access = if info.auto_approve {
        Span::styled("tudo liberado nesta sessão (-y / /auto)", palette.accent())
    } else {
        Span::styled(
            "pede confirmação para write, edit, shell e caminhos fora do projeto",
            Style::default().fg(palette.text),
        )
    };
    body.push(Line::from(vec![
        Span::styled("Acesso  ", palette.muted()),
        access,
    ]));
    body.push(Line::default());
    // Dicas.
    body.push(Line::from(Span::styled("Dicas", palette.accent())));
    let arrow = glyphs.prompt();
    let tips = [
        format!("{arrow} Digite uma tarefa e Enter envia; Ctrl+J ou \\ + Enter quebra a linha"),
        format!("{arrow} / mostra os comandos; @ cita arquivos do projeto"),
        format!("{arrow} Esc cancela a resposta em andamento; Ctrl+C duas vezes encerra"),
        format!("{arrow} PageUp/PageDown ou a roda do mouse rolam a conversa; End volta ao fim"),
    ];
    for tip in tips {
        body.push(Line::from(vec![
            Span::styled(format!("{arrow} "), palette.green()),
            Span::styled(tip[arrow.len()..].trim_start().to_string(), palette.muted()),
        ]));
    }

    // Quebra o conteúdo na largura interna e desenha a caixa.
    let mut wrapped: Vec<Line<'static>> = Vec::new();
    for line in body {
        if line.spans.is_empty() {
            wrapped.push(Line::default());
            continue;
        }
        // Preserva o alinhamento dos rótulos ("Modelo  ") quebrando só o texto.
        let spans: Vec<Span<'static>> = line.spans;
        let prefix_end = spans.first().map(|s| s.content.len()).unwrap_or(0);
        if spans[0].content.ends_with("  ") && spans.len() > 1 && prefix_end <= 12 {
            let prefix = vec![spans[0].clone()];
            let cont = spans_of(&" ".repeat(str_width(&spans[0].content)), Style::default());
            wrapped.extend(wrap_spans(&prefix, &cont, &spans[1..], content_w));
        } else {
            let prefix: Vec<Span<'static>> = if spans[0].content.starts_with(arrow) {
                vec![Span::styled(format!("{arrow} "), palette.green())]
            } else {
                Vec::new()
            };
            if prefix.is_empty() {
                wrapped.extend(wrap_spans(&[], &[], &spans, content_w));
            } else {
                let cont = spans_of("  ", Style::default());
                wrapped.extend(wrap_spans(&prefix, &cont, &spans[1..], content_w));
            }
        }
    }

    let mut out: Vec<Line<'static>> = Vec::new();
    let h = |n: usize| glyphs.rule().repeat(n);
    out.push(Line::from(Span::styled(
        format!("{}{}{}", border.top_left, h(inner), border.top_right),
        palette.green(),
    )));
    for line in wrapped {
        let mut spans = vec![Span::styled(
            format!("{} ", border.vertical_left),
            palette.green(),
        )];
        spans.extend(line.spans);
        let used = spans_width(&spans);
        let pad = inner.saturating_sub(used).saturating_sub(1);
        if pad > 0 {
            spans.push(Span::styled(" ".repeat(pad), Style::default()));
        }
        spans.push(Span::styled(
            border.vertical_right.to_string(),
            palette.green(),
        ));
        out.push(Line::from(spans));
    }
    out.push(Line::from(Span::styled(
        format!("{}{}{}", border.bottom_left, h(inner), border.bottom_right),
        palette.green(),
    )));
    out.push(Line::default());
    out
}

/// Linha "Permitir ...?" usada como título do diálogo de confirmação.
pub fn approval_title(description: &str, glyphs: Glyphs) -> String {
    let _ = glyphs;
    format!("Permitir {}?", sanitize_terminal(description))
}

/// Texto das opções do menu de confirmação com marcador da selecionada.
pub fn approval_option_text(index: usize, selected: bool, glyphs: Glyphs) -> String {
    let label = APPROVAL_OPTIONS.get(index).copied().unwrap_or("");
    if selected {
        format!("{} {label}", glyphs.selected())
    } else {
        format!("  {label}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::textutil::LineText;
    use crate::theme::ColorDepth;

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

    fn all_text(blocks: &mut Transcript, width: u16) -> Vec<String> {
        blocks.ensure_rendered(width, &palette(), Glyphs::new(true));
        blocks
            .all_lines()
            .iter()
            .map(|l| l.text().to_string())
            .collect()
    }

    #[test]
    fn boas_vindas_tem_caixa_modelo_pasta_dicas_e_versao() {
        let p = palette();
        let g = Glyphs::new(true);
        let lines = render_welcome(&welcome(), 80, &p, g);
        let texts: Vec<String> = lines.iter().map(|l| l.text().to_string()).collect();
        assert!(
            texts[0].starts_with("╭") && texts[0].ends_with("╮"),
            "{:?}",
            texts[0]
        );
        assert!(
            texts
                .iter()
                .any(|t| t.contains("ninho") && t.contains("v0.1.0"))
        );
        assert!(
            texts
                .iter()
                .any(|t| t.contains("Modelo") && t.contains("S5") && t.contains("xhigh"))
        );
        assert!(texts.iter().any(|t| t.contains("C:\\dev\\projeto")));
        assert!(texts.iter().any(|t| t.contains("pede confirmação")));
        assert!(texts.iter().any(|t| t.contains("/ mostra os comandos")));
        assert!(texts.iter().any(|t| t.contains("Esc cancela")));
        let last_border = texts.iter().rev().find(|t| !t.trim().is_empty()).unwrap();
        assert!(last_border.starts_with("╰") && last_border.ends_with("╯"));
        // Largura da caixa respeita o terminal.
        for t in &texts {
            assert!(str_width(t) <= 80, "linha larga demais: {t:?}");
        }
    }

    #[test]
    fn boas_vindas_em_terminal_estreito_quebra_o_texto() {
        let p = palette();
        let lines = render_welcome(&welcome(), 34, &p, Glyphs::new(true));
        for line in &lines {
            assert!(str_width(&line.text()) <= 34, "{:?}", line.text());
        }
        let joined: String = lines
            .iter()
            .map(|l| l.text().to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(joined.contains("S5"));
        assert!(joined.contains("Dicas"));
    }

    #[test]
    fn boas_vindas_ascii_usa_bordas_simples() {
        let p = palette();
        let lines = render_welcome(&welcome(), 60, &p, Glyphs::new(false));
        let first = lines[0].text().to_string();
        assert!(first.starts_with('+') && first.ends_with('+'), "{first}");
        assert!(first.contains("--"));
    }

    #[test]
    fn mensagem_do_usuario_tem_marcador_e_quebra() {
        let p = palette();
        let kind = BlockKind::User("olá mundo como vai isso tudo bem".to_string());
        let lines = render_block(&kind, 20, &p, Glyphs::new(true));
        let texts: Vec<String> = lines.iter().map(|l| l.text().to_string()).collect();
        assert!(texts[0].starts_with("› olá mundo"), "{:?}", texts);
        assert!(texts.iter().all(|t| str_width(t) <= 20), "{:?}", texts);
        assert!(
            texts
                .iter()
                .skip(1)
                .all(|t| t.starts_with("  ") || t.is_empty())
        );
    }

    #[test]
    fn resposta_markdown_streaming_e_cancelada() {
        let mut t = Transcript::new(welcome());
        let idx = t.push(BlockKind::Assistant {
            text: "## Título\n\n- item **forte**".to_string(),
            streaming: true,
            cancelled: false,
        });
        let texts = all_text(&mut t, 60);
        assert!(texts.iter().any(|l| l == "Título"));
        assert!(texts.iter().any(|l| l == "• item forte"));
        t.update(idx, |kind| {
            if let BlockKind::Assistant { streaming, .. } = kind {
                *streaming = false;
            }
        });
        t.update(idx, |kind| {
            if let BlockKind::Assistant { cancelled, .. } = kind {
                *cancelled = true;
            }
        });
        let texts = all_text(&mut t, 60);
        assert!(texts.iter().any(|l| l.contains("resposta cancelada")));
        // O cache foi invalidado e a largura nova re-renderiza.
        let wide = all_text(&mut t, 100);
        assert!(wide.iter().any(|l| l == "• item forte"));
    }

    #[test]
    fn bloco_de_ferramenta_mostra_cabecalho_resumo_e_diff_colorido() {
        let p = palette();
        let info = ToolCallInfo {
            name: "edit".to_string(),
            description: "edit src/main.rs".to_string(),
            arg: "src/main.rs".to_string(),
            change: Some(crate::tools::FileChange {
                path: "src/main.rs".to_string(),
                old: "let x = 1;".to_string(),
                new: "let x = 2;\nlet y = 3;".to_string(),
            }),
        };
        let kind = BlockKind::Tool {
            info: info.clone(),
            preview: None,
            decision: None,
            outcome: Some(ToolOutcome::ok(
                "Arquivo editado: src/main.rs (1 substituição(ões)).",
            )),
            approval_pending: false,
        };
        let lines = render_block(&kind, 80, &p, Glyphs::new(true));
        let texts: Vec<String> = lines.iter().map(|l| l.text().to_string()).collect();
        assert!(
            texts[0].starts_with("● Editar(src/main.rs)"),
            "{:?}",
            texts[0]
        );
        assert!(
            texts.iter().any(|l| l.contains("⎿ Arquivo editado")),
            "{:?}",
            texts
        );
        assert!(texts.iter().any(|l| l == "    - let x = 1;"), "{:?}", texts);
        assert!(texts.iter().any(|l| l == "    + let x = 2;"), "{:?}", texts);
        let plus = lines
            .iter()
            .find(|l| l.text().starts_with("    + "))
            .unwrap();
        let plus_span = plus.spans.last().unwrap();
        assert_eq!(plus_span.style.fg, Some(p.diff_add));
        let minus = lines
            .iter()
            .find(|l| l.text().starts_with("    - "))
            .unwrap();
        assert_eq!(minus.spans.last().unwrap().style.fg, Some(p.diff_del));
    }

    #[test]
    fn ferramenta_com_previa_de_confirmacao_e_decisao() {
        let p = palette();
        let info = ToolCallInfo {
            name: "write".to_string(),
            description: "write fora.txt".to_string(),
            arg: "fora.txt".to_string(),
            change: None,
        };
        let preview = "⚠ ATENÇÃO: caminho FORA do diretório do projeto: ../fora.txt\n+ novo conteúdo\n- antigo";
        let kind = BlockKind::Tool {
            info,
            preview: Some(preview.to_string()),
            decision: Some(ToolDecision::AlwaysAllowed),
            outcome: None,
            approval_pending: false,
        };
        let lines = render_block(&kind, 80, &p, Glyphs::new(true));
        let texts: Vec<String> = lines.iter().map(|l| l.text().to_string()).collect();
        assert!(texts[0].starts_with("● Escrever(fora.txt)"));
        assert!(
            texts.iter().any(|l| l.contains("FORA do diretório")),
            "{:?}",
            texts
        );
        assert!(
            texts
                .iter()
                .any(|l| l.contains("⎿ Sim, liberar nesta sessão")),
            "{:?}",
            texts
        );
        let warn = lines
            .iter()
            .find(|l| l.text().contains("FORA do diretório"))
            .unwrap();
        assert!(warn.spans.iter().any(|s| s.style.fg == Some(p.warning)));
        let added = lines
            .iter()
            .find(|l| l.text().contains("+ novo conteúdo"))
            .unwrap();
        assert!(added.spans.iter().any(|s| s.style.fg == Some(p.diff_add)));
    }

    #[test]
    fn avisos_de_info_erro_e_texto() {
        let p = palette();
        let info = BlockKind::Notice {
            level: NoticeLevel::Info,
            text: "Modelo alterado".to_string(),
        };
        let lines = render_block(&info, 60, &p, Glyphs::new(true));
        assert!(lines[0].text().starts_with("· Modelo alterado"));
        let err = BlockKind::Notice {
            level: NoticeLevel::Error,
            text: "Comando desconhecido: /x".to_string(),
        };
        let lines = render_block(&err, 60, &p, Glyphs::new(true));
        assert!(lines[0].text().starts_with("erro: Comando desconhecido"));
        assert_eq!(lines[0].spans[0].style.fg, Some(p.error));
        let plain = BlockKind::Notice {
            level: NoticeLevel::Plain,
            text: "linha 1\nlinha 2".to_string(),
        };
        let texts: Vec<String> = render_block(&plain, 60, &p, Glyphs::new(true))
            .iter()
            .map(|l| l.text())
            .filter(|l| !l.is_empty())
            .collect();
        assert_eq!(texts, vec!["linha 1", "linha 2"]);
    }

    #[test]
    fn raciocinio_aparece_quando_ha_texto() {
        let p = palette();
        let kind = BlockKind::Reasoning {
            text: "pensando em como resolver\nsegunda linha".to_string(),
            streaming: true,
        };
        let lines = render_block(&kind, 60, &p, Glyphs::new(true));
        assert!(lines[0].text().starts_with("· pensando"));
        assert!(lines.iter().all(|l| l.text().len() < 60));
    }

    #[test]
    fn opcoes_do_menu_de_confirmacao() {
        let g = Glyphs::new(true);
        assert_eq!(approval_title("write a.txt", g), "Permitir write a.txt?");
        assert_eq!(approval_option_text(0, true, g), "❯ Sim");
        assert_eq!(
            approval_option_text(1, false, g),
            "  Sim, liberar nesta sessão"
        );
        assert_eq!(approval_option_text(2, false, g), "  Não");
    }

    #[test]
    fn cache_invalida_quando_bloco_muda_e_respeita_largura() {
        let mut t = Transcript::new(welcome());
        t.ensure_rendered(80, &palette(), Glyphs::new(true));
        let a = t.total_lines();
        t.push(BlockKind::User("oi".to_string()));
        t.ensure_rendered(80, &palette(), Glyphs::new(true));
        let b = t.total_lines();
        assert!(b > a);
        t.ensure_rendered(30, &palette(), Glyphs::new(true));
        // Largura menor quebra mais linhas.
        assert!(t.total_lines() >= b);
        let vis = t.visible_lines(a, 5);
        assert!(vis.len() <= 5 && !vis.is_empty());
    }
}
