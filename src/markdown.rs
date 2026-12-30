//! Renderização de Markdown para `ratatui::text::Line` com estilos:
//! títulos, listas (inclusive aninhadas e de tarefas), citações, blocos de
//! código com destaque de sintaxe, tabelas, links e regras horizontais.

use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use unicode_width::UnicodeWidthChar;

use crate::highlight::highlight_code;
use crate::sanitize::sanitize_terminal;
use crate::textutil::{spans_width, str_width, truncate_spans, wrap_spans};
use crate::theme::{Glyphs, Palette};

pub fn render_markdown(
    text: &str,
    width: usize,
    palette: &Palette,
    glyphs: Glyphs,
) -> Vec<Line<'static>> {
    let clean = sanitize_terminal(text);
    let width = width.max(8);
    let mut renderer = Renderer::new(width, palette, glyphs);
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    for event in Parser::new_ext(&clean, options) {
        renderer.event(event);
    }
    renderer.finish()
}

struct ListState {
    ordered: bool,
    next: u64,
}

struct CodeState {
    lang: String,
    buffer: String,
}

struct LinkState {
    dest: String,
    text: String,
}

#[derive(Default)]
struct TableState {
    rows: Vec<(bool, Vec<Vec<Span<'static>>>)>,
    in_head: bool,
    current_row: Vec<Vec<Span<'static>>>,
}

struct Renderer<'a> {
    width: usize,
    palette: &'a Palette,
    glyphs: Glyphs,
    out: Vec<Line<'static>>,
    inline: Vec<Span<'static>>,
    styles: Vec<Style>,
    lists: Vec<ListState>,
    item_prefix: Option<(Vec<Span<'static>>, Vec<Span<'static>>)>,
    quote_depth: usize,
    code: Option<CodeState>,
    links: Vec<LinkState>,
    table: Option<TableState>,
}

impl<'a> Renderer<'a> {
    fn new(width: usize, palette: &'a Palette, glyphs: Glyphs) -> Self {
        Self {
            width,
            palette,
            glyphs,
            out: Vec::new(),
            inline: Vec::new(),
            styles: vec![palette.text()],
            lists: Vec::new(),
            item_prefix: None,
            quote_depth: 0,
            code: None,
            links: Vec::new(),
            table: None,
        }
    }

    fn base_style(&self) -> Style {
        self.styles
            .first()
            .copied()
            .unwrap_or_else(|| self.palette.text())
    }

    fn current_style(&self) -> Style {
        self.styles
            .last()
            .copied()
            .unwrap_or_else(|| self.palette.text())
    }

    fn reset_inline(&mut self, base: Style) {
        self.inline.clear();
        self.styles = vec![base];
    }

    fn push_modifier(&mut self, modifier: Modifier) {
        let style = self.current_style().add_modifier(modifier);
        self.styles.push(style);
    }

    fn pop_modifier(&mut self) {
        if self.styles.len() > 1 {
            self.styles.pop();
        }
    }

    fn push_inline(&mut self, text: &str, style: Style) {
        if let Some(link) = self.links.last_mut() {
            link.text.push_str(text);
        }
        self.inline.push(Span::styled(text.to_string(), style));
    }

    fn push_line(&mut self, line: Line<'static>) {
        self.out.push(line);
    }

    fn push_blank(&mut self) {
        let last_is_blank = self
            .out
            .last()
            .is_none_or(|l| l.spans.iter().all(|s| s.content.trim().is_empty()));
        if !last_is_blank {
            self.out.push(Line::default());
        }
    }

    fn quote_prefix(&self) -> Vec<Span<'static>> {
        if self.quote_depth == 0 {
            return Vec::new();
        }
        let bar = format!("{} ", self.glyphs.quote_bar()).repeat(self.quote_depth);
        vec![Span::styled(bar, self.palette.green())]
    }

    fn combined_prefix(&self, base: &[Span<'static>]) -> Vec<Span<'static>> {
        let mut out = self.quote_prefix();
        out.extend(base.iter().cloned());
        out
    }

    fn flush_paragraph(&mut self) {
        let content = std::mem::take(&mut self.inline);
        let has_text = content.iter().any(|s| !s.content.trim().is_empty());
        if has_text {
            let (prefix, continuation) = if let Some((p, c)) = &self.item_prefix {
                (self.combined_prefix(p), self.combined_prefix(c))
            } else {
                let bars = self.quote_prefix();
                (bars.clone(), bars)
            };
            let lines = wrap_spans(&prefix, &continuation, &content, self.width);
            self.out.extend(lines);
            if self.item_prefix.is_none() {
                self.push_blank();
            }
        }
        let base = self.base_style();
        self.reset_inline(base);
    }

    fn flush_code(&mut self) {
        let Some(state) = self.code.take() else {
            return;
        };
        let bar = format!("{} ", self.glyphs.quote_bar());
        let bar_span = Span::styled(bar.clone(), self.palette.green());
        let cont = " ".repeat(str_width(&bar));
        let cont_span = Span::styled(cont, Style::default());
        let label = state.lang.trim().to_string();
        if !label.is_empty() {
            self.push_line(Line::from(Span::styled(
                format!("  {label}"),
                self.palette.muted().add_modifier(Modifier::ITALIC),
            )));
        }
        let source = state.buffer.strip_suffix('\n').unwrap_or(&state.buffer);
        if source.is_empty() {
            self.push_line(Line::from(vec![bar_span]));
        } else {
            let highlighted = highlight_code(source, &label, self.palette);
            let bar_w = str_width(&bar);
            let line_width = self.width.saturating_sub(bar_w).max(1);
            for line in highlighted {
                if line.spans.is_empty() {
                    self.push_line(Line::from(vec![
                        bar_span.clone(),
                        Span::styled(" ".repeat(line_width), cont_span.style),
                    ]));
                    continue;
                }
                for chunk in chunk_spans(&line.spans, line_width) {
                    let mut spans = vec![bar_span.clone()];
                    spans.extend(chunk);
                    self.push_line(Line::from(spans));
                }
            }
        }
        self.push_blank();
    }

    fn event(&mut self, event: Event<'_>) {
        match event {
            Event::Start(tag) => self.start_tag(tag),
            Event::End(tag) => self.end_tag(tag),
            Event::Text(text) => {
                if let Some(code) = &mut self.code {
                    code.buffer.push_str(&text);
                } else {
                    let style = self.current_style();
                    self.push_inline(&text, style);
                }
            }
            Event::Code(text) => {
                let mut style = self.current_style();
                if self.palette.colors_enabled() {
                    style = style.fg(self.palette.accent);
                } else {
                    style = style.add_modifier(Modifier::UNDERLINED);
                }
                self.push_inline(&text, style);
            }
            Event::SoftBreak => {
                let style = self.current_style();
                self.push_inline(" ", style);
            }
            Event::HardBreak => {
                let style = self.current_style();
                self.push_inline("\n", style);
            }
            Event::Rule => {
                let rule = self.glyphs.rule().repeat(self.width);
                self.push_line(Line::from(Span::styled(rule, self.palette.muted())));
                self.push_blank();
            }
            Event::TaskListMarker(checked) => {
                let text = format!("{} ", self.glyphs.checkbox(checked));
                let style = if checked {
                    Style::default().fg(self.palette.green_bright)
                } else {
                    self.palette.muted()
                };
                self.push_inline(&text, style);
            }
            Event::Html(html) => {
                // HTML não é interpretado: o bloco aparece como texto
                // sanitizado para que o conteúdo dentro das tags não suma.
                self.flush_paragraph();
                let clean = sanitize_terminal(&html);
                let trimmed = clean.trim_end_matches('\n');
                if !trimmed.trim().is_empty() {
                    let content = vec![Span::styled(trimmed.to_string(), self.palette.text())];
                    for line in wrap_spans(&[], &[], &content, self.width) {
                        self.push_line(line);
                    }
                    self.push_blank();
                }
            }
            Event::InlineHtml(html) => {
                let style = self.current_style();
                let clean = sanitize_terminal(&html);
                if !clean.is_empty() {
                    self.push_inline(&clean, style);
                }
            }
            Event::FootnoteReference(_) | Event::InlineMath(_) | Event::DisplayMath(_) => {}
        }
    }

    fn start_tag(&mut self, tag: Tag<'_>) {
        match tag {
            Tag::Paragraph => {
                let base = self.base_style();
                self.reset_inline(base);
            }
            Tag::Heading { level, .. } => {
                let style = match level {
                    HeadingLevel::H1 => Style::default()
                        .fg(self.palette.green_bright)
                        .add_modifier(Modifier::BOLD | Modifier::UNDERLINED),
                    HeadingLevel::H2 => Style::default()
                        .fg(self.palette.green_bright)
                        .add_modifier(Modifier::BOLD),
                    _ => Style::default()
                        .fg(self.palette.accent)
                        .add_modifier(Modifier::BOLD),
                };
                self.reset_inline(style);
            }
            Tag::BlockQuote(_) => {
                self.quote_depth += 1;
            }
            Tag::CodeBlock(kind) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(info) => {
                        info.split_whitespace().next().unwrap_or("").to_string()
                    }
                    CodeBlockKind::Indented => String::new(),
                };
                self.code = Some(CodeState {
                    lang,
                    buffer: String::new(),
                });
            }
            Tag::List(start) => {
                self.flush_paragraph();
                self.lists.push(ListState {
                    ordered: start.is_some(),
                    next: start.unwrap_or(1),
                });
            }
            Tag::Item => {
                self.flush_paragraph();
                let depth = self.lists.len().max(1);
                let indent = "  ".repeat(depth.saturating_sub(1));
                let (marker, marker_style, marker_width) = {
                    let top = self.lists.last_mut();
                    match top {
                        Some(list) if list.ordered => {
                            let n = list.next;
                            list.next += 1;
                            let text = format!("{n}. ");
                            let w = str_width(&text);
                            (text, self.palette.accent(), w)
                        }
                        _ => {
                            let glyph = if depth > 1 {
                                self.glyphs.bullet_nested()
                            } else {
                                self.glyphs.bullet()
                            };
                            let text = format!("{glyph} ");
                            let w = str_width(&text);
                            (text, self.palette.green(), w)
                        }
                    }
                };
                let prefix = vec![
                    Span::styled(indent.clone(), Style::default()),
                    Span::styled(marker, marker_style),
                ];
                let continuation = " ".repeat(str_width(&indent) + marker_width);
                self.item_prefix = Some((
                    prefix,
                    vec![Span::styled(continuation, self.palette.text())],
                ));
                let base = self.palette.text();
                self.reset_inline(base);
            }
            Tag::Strong => self.push_modifier(Modifier::BOLD),
            Tag::Emphasis => self.push_modifier(Modifier::ITALIC),
            Tag::Strikethrough => self.push_modifier(Modifier::CROSSED_OUT),
            Tag::Link { dest_url, .. } => {
                let style = self.current_style().add_modifier(Modifier::UNDERLINED);
                self.styles.push(style);
                self.links.push(LinkState {
                    dest: dest_url.to_string(),
                    text: String::new(),
                });
            }
            Tag::Table(_) => {
                self.table = Some(TableState::default());
            }
            Tag::TableHead => {
                if let Some(table) = &mut self.table {
                    table.in_head = true;
                    table.current_row.clear();
                }
            }
            Tag::TableRow => {
                if let Some(table) = &mut self.table {
                    table.current_row.clear();
                }
            }
            Tag::TableCell => {
                let base = self.palette.text();
                self.reset_inline(base);
            }
            _ => {}
        }
    }

    fn end_tag(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Paragraph => self.flush_paragraph(),
            TagEnd::Heading(_) => {
                self.flush_paragraph();
                let base = self.palette.text();
                self.reset_inline(base);
            }
            TagEnd::BlockQuote(_) => {
                self.quote_depth = self.quote_depth.saturating_sub(1);
                self.push_blank();
            }
            TagEnd::CodeBlock => self.flush_code(),
            TagEnd::List(_) => {
                self.flush_paragraph();
                self.lists.pop();
                // Lista aninhada não separa o item pai com linha em branco.
                if self.lists.is_empty() {
                    self.push_blank();
                }
            }
            TagEnd::Item => {
                self.flush_paragraph();
                self.item_prefix = None;
                let base = self.palette.text();
                self.reset_inline(base);
            }
            TagEnd::Strong | TagEnd::Emphasis | TagEnd::Strikethrough => self.pop_modifier(),
            TagEnd::Link => {
                self.pop_modifier();
                if let Some(link) = self.links.pop() {
                    let dest = link.dest.trim().to_string();
                    let shown = link.text.trim().to_string();
                    if !dest.is_empty() && dest != shown {
                        let style = self.palette.muted();
                        self.inline.push(Span::styled(format!(" ({dest})"), style));
                    }
                }
            }
            TagEnd::Table => self.flush_table(),
            TagEnd::TableHead => {
                if let Some(table) = &mut self.table {
                    table.in_head = false;
                    let cells = std::mem::take(&mut table.current_row);
                    if !cells.is_empty() {
                        table.rows.push((true, cells));
                    }
                }
            }
            TagEnd::TableRow => {
                if let Some(table) = &mut self.table {
                    let cells = std::mem::take(&mut table.current_row);
                    if !cells.is_empty() {
                        table.rows.push((table.in_head, cells));
                    }
                }
            }
            TagEnd::TableCell => {
                if let Some(table) = &mut self.table {
                    let cell = std::mem::take(&mut self.inline);
                    table.current_row.push(cell);
                }
                let base = self.palette.text();
                self.reset_inline(base);
            }
            _ => {}
        }
    }

    fn flush_table(&mut self) {
        let Some(table) = self.table.take() else {
            return;
        };
        if table.rows.is_empty() {
            return;
        }
        let cols = table.rows.iter().map(|(_, r)| r.len()).max().unwrap_or(0);
        if cols == 0 {
            return;
        }
        // Largura natural de cada coluna.
        let mut widths = vec![0usize; cols];
        for (_, row) in &table.rows {
            for (j, cell) in row.iter().enumerate() {
                widths[j] = widths[j].max(spans_width(cell));
            }
        }
        let sep_w = 3usize; // " │ "
        let min_w = 3usize;
        let mut total: usize = widths.iter().sum::<usize>() + sep_w * (cols - 1);
        while total > self.width {
            // Encolhe a coluna mais larga que ainda pode diminuir.
            let Some((idx, _)) = widths
                .iter()
                .enumerate()
                .filter(|(_, w)| **w > min_w)
                .max_by_key(|(_, w)| **w)
            else {
                break;
            };
            widths[idx] -= 1;
            total -= 1;
        }
        for (is_head, row) in &table.rows {
            let mut spans: Vec<Span<'static>> = Vec::new();
            for (j, column_w) in widths.iter().enumerate() {
                let target = *column_w;
                let cell = row.get(j).map(|c| c.as_slice()).unwrap_or(&[]);
                let mut fitted = truncate_spans(cell, target, self.glyphs.ellipsis());
                let used = spans_width(&fitted.spans);
                if *is_head && self.palette.colors_enabled() {
                    for span in &mut fitted.spans {
                        span.style = span
                            .style
                            .fg(self.palette.green_bright)
                            .add_modifier(Modifier::BOLD);
                    }
                }
                spans.append(&mut fitted.spans);
                if used < target {
                    spans.push(Span::styled(" ".repeat(target - used), Style::default()));
                }
                if j + 1 < cols {
                    spans.push(Span::styled(
                        if self.glyphs.unicode { " │ " } else { " | " },
                        Style::default().fg(self.palette.green_dim),
                    ));
                }
            }
            self.push_line(Line::from(spans));
            if *is_head {
                let mut sep = String::new();
                for (j, w) in widths.iter().enumerate() {
                    sep.push_str(&self.glyphs.rule().repeat(*w));
                    if j + 1 < cols {
                        sep.push_str(if self.glyphs.unicode {
                            "─┼─"
                        } else {
                            "-+-"
                        });
                    }
                }
                self.push_line(Line::from(Span::styled(
                    sep,
                    Style::default().fg(self.palette.green_dim),
                )));
            }
        }
        self.push_blank();
    }

    fn finish(mut self) -> Vec<Line<'static>> {
        if self.code.is_some() {
            self.flush_code();
        }
        while self
            .out
            .last()
            .is_some_and(|l| l.spans.iter().all(|s| s.content.trim().is_empty()))
        {
            self.out.pop();
        }
        self.out
    }
}

/// Divide uma linha de código em pedaços de até `width` colunas, preservando
/// exatamente espaços e estilos (sem quebra por palavra).
fn chunk_spans(spans: &[Span<'static>], width: usize) -> Vec<Vec<Span<'static>>> {
    let width = width.max(1);
    let mut chunks: Vec<Vec<Span<'static>>> = Vec::new();
    let mut cur: Vec<Span<'static>> = Vec::new();
    let mut cur_w = 0usize;
    for span in spans {
        for c in span.content.chars() {
            let w = UnicodeWidthChar::width(c).unwrap_or(1);
            if cur_w + w > width && !cur.is_empty() {
                chunks.push(std::mem::take(&mut cur));
                cur_w = 0;
            }
            match cur.last_mut() {
                Some(last) if last.style == span.style => last.content.to_mut().push(c),
                _ => cur.push(Span::styled(c.to_string(), span.style)),
            }
            cur_w += w;
        }
    }
    if !cur.is_empty() || chunks.is_empty() {
        chunks.push(cur);
    }
    chunks
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::textutil::LineText;
    use crate::theme::ColorDepth;

    fn palette() -> Palette {
        Palette::new(ColorDepth::TrueColor)
    }

    fn render(text: &str, width: usize) -> Vec<Line<'static>> {
        render_markdown(text, width, &palette(), Glyphs::new(true))
    }

    fn plain(lines: &[Line<'static>]) -> Vec<String> {
        lines.iter().map(|l| l.text()).collect()
    }

    fn spans_text(line: &Line<'static>) -> Vec<(String, Style)> {
        line.spans
            .iter()
            .map(|s| (s.content.to_string(), s.style))
            .collect()
    }

    #[test]
    fn paragrafo_com_negrito_codigo_e_sanitizacao() {
        let lines = render("Olá **mundo** com `código` \x1b[31mvermelho\x1b[0m", 80);
        assert_eq!(lines.len(), 1);
        let spans = spans_text(&lines[0]);
        assert!(
            spans
                .iter()
                .any(|(t, s)| t == "mundo" && s.add_modifier.contains(Modifier::BOLD))
        );
        assert!(
            spans
                .iter()
                .any(|(t, s)| t == "código" && s.fg == Some(palette().accent))
        );
        let joined = lines[0].text().to_string();
        assert!(joined.contains("vermelho"));
        assert!(!joined.contains('\x1b'));
    }

    #[test]
    fn titulos_recebem_estilo_por_nivel() {
        let lines = render("# Título\n\n## Subtítulo\n\n### Menor", 80);
        assert_eq!(plain(&lines), vec!["Título", "", "Subtítulo", "", "Menor"]);
        assert_eq!(lines[0].spans[0].style.fg, Some(palette().green_bright));
        assert!(
            lines[0].spans[0]
                .style
                .add_modifier
                .contains(Modifier::UNDERLINED)
        );
        assert_eq!(lines[2].spans[0].style.fg, Some(palette().green_bright));
        assert_eq!(lines[4].spans[0].style.fg, Some(palette().accent));
    }

    #[test]
    fn listas_com_marcadores_e_numeracao() {
        let lines = render("- um\n- dois\n\n1. primeiro\n2. segundo", 80);
        let texts = plain(&lines);
        assert_eq!(
            texts,
            vec!["• um", "• dois", "", "1. primeiro", "2. segundo"]
        );
        assert!(lines[0].spans[0].content.starts_with('•'));
        assert!(lines[3].spans[0].content.starts_with("1."));
    }

    #[test]
    fn lista_aninhada_e_continuacao_com_indentacao() {
        let lines = render("- pai\n  - filho\n- outro", 80);
        assert_eq!(plain(&lines), vec!["• pai", "  ◦ filho", "• outro"]);
        let wrapped = render("- uma frase bem comprida que quebra", 16);
        assert_eq!(
            plain(&wrapped),
            vec!["• uma frase bem", "  comprida que", "  quebra"]
        );
    }

    #[test]
    fn lista_de_tarefas_usa_caixas() {
        let lines = render("- [x] feito\n- [ ] pendente", 80);
        assert_eq!(plain(&lines), vec!["• ☑ feito", "• ☐ pendente"]);
    }

    #[test]
    fn bloco_de_codigo_usa_barra_destaque_e_preserva_espacos() {
        let lines = render("```rust\nfn main() {\n    let x = 1;\n}\n```", 80);
        let texts = plain(&lines);
        assert_eq!(
            texts,
            vec!["  rust", "│ fn main() {", "│     let x = 1;", "│ }"]
        );
        let code_line = &lines[1];
        assert_eq!(code_line.spans[0].content, "│ ");
        let kw = code_line.spans.iter().find(|s| s.content == "fn").unwrap();
        assert_eq!(kw.style.fg, Some(palette().code_keyword));
    }

    #[test]
    fn codigo_longo_quebra_em_pedacos_com_barra() {
        let lines = render_markdown("```\nabcdefghij\n```", 8, &palette(), Glyphs::new(false));
        let texts = plain(&lines);
        assert_eq!(texts, vec!["| abcdef", "| ghij"]);
    }

    #[test]
    fn citacao_aplica_barra_em_todas_as_linhas() {
        let lines = render("> citação longa que quebra em varias linhas", 20);
        let texts = plain(&lines);
        assert!(texts.len() >= 2);
        for line in &texts {
            assert!(line.starts_with("│ "), "{line}");
        }
    }

    #[test]
    fn link_mostra_destino_quando_diferente() {
        let lines = render("Veja [o site](https://exemplo.com) agora.", 80);
        assert_eq!(
            plain(&lines),
            vec!["Veja o site (https://exemplo.com) agora."]
        );
        let auto = render("<https://exemplo.com>", 80);
        assert_eq!(plain(&auto), vec!["https://exemplo.com"]);
    }

    #[test]
    fn tabela_simples_e_alinhada() {
        let lines = render("| Nome | Valor |\n|---|---|\n| um | 1 |\n| dois | 22 |", 80);
        let texts = plain(&lines);
        assert_eq!(texts.len(), 4);
        assert!(texts[0].starts_with("Nome"), "{:?}", texts);
        assert!(texts[1].contains('┼'), "{:?}", texts);
        assert!(texts[2].starts_with("um"), "{:?}", texts);
        assert!(texts[3].contains("22"));
        let ascii = render_markdown(
            "| a | b |\n|---|---|\n| 1 | 2 |",
            60,
            &palette(),
            Glyphs::new(false),
        );
        let ascii_texts = plain(&ascii);
        assert!(ascii_texts[1].contains("-+-"), "{:?}", ascii_texts);
        assert!(ascii_texts[0].contains(" | "), "{:?}", ascii_texts);
    }

    #[test]
    fn regra_horizontal_e_quebra_dura() {
        let lines = render("a\n\n---\n\nb", 10);
        let texts = plain(&lines);
        assert_eq!(texts[0], "a");
        assert_eq!(texts[2], "──────────");
        assert_eq!(texts[4], "b");
        let hard = render("linha um  \nlinha dois", 40);
        assert_eq!(plain(&hard), vec!["linha um", "linha dois"]);
    }

    #[test]
    fn texto_vazio_ou_so_espacos_nao_gera_linhas() {
        assert!(render("", 80).is_empty());
        assert!(render("   \n\n", 80).is_empty());
    }

    #[test]
    fn bloco_de_codigo_incompleto_durante_streaming_nao_quebra() {
        let lines = render("Texto\n\n```rust\nfn pendente(", 80);
        let texts = plain(&lines);
        assert!(texts.contains(&"Texto".to_string()));
        assert!(texts.iter().any(|t| t.starts_with("│ fn pendente(")));
    }

    #[test]
    fn glifos_ascii_sao_usados_em_listas_citacoes_e_tabelas() {
        let p = palette();
        let g = Glyphs::new(false);
        let lines = render_markdown(
            "- item\n\n> cita\n\n| a | b |\n|---|---|\n| 1 | 2 |",
            60,
            &p,
            g,
        );
        let texts: Vec<String> = lines.iter().map(|l| l.text().to_string()).collect();
        assert!(texts.contains(&"- item".to_string()), "{:?}", texts);
        assert!(texts.iter().any(|t| t.starts_with("| cita")), "{:?}", texts);
        assert!(
            texts.iter().any(|t| t.starts_with("a") && t.contains("|")),
            "{:?}",
            texts
        );
    }

    #[test]
    fn sem_cor_usa_atributos_em_vez_de_cores() {
        let p = Palette::no_color();
        let lines = render_markdown("**forte** e `código`", 80, &p, Glyphs::new(true));
        let spans = &lines[0].spans;
        assert!(
            spans
                .iter()
                .any(|s| s.content == "forte" && s.style.add_modifier.contains(Modifier::BOLD))
        );
        assert!(
            spans
                .iter()
                .any(|s| s.content == "código"
                    && s.style.add_modifier.contains(Modifier::UNDERLINED))
        );
    }

    #[test]
    fn bloco_html_aparece_como_texto_sanitizado() {
        let lines = render("<div>\nPasso 1 dentro do HTML\n</div>\n\nFora do HTML.", 60);
        let joined = plain(&lines).join("\n");
        assert!(joined.contains("Passo 1 dentro do HTML"), "{joined}");
        assert!(joined.contains("Fora do HTML."), "{joined}");
        let inline = render("antes <b>negrito</b> depois", 60);
        let joined = plain(&inline).join("\n");
        assert!(
            joined.contains("negrito") && joined.contains("depois"),
            "{joined}"
        );
    }
}
