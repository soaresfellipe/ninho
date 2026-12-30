//! Utilidades de texto para a interface: largura em colunas (Unicode),
//! quebra de linha preservando estilos e truncamento com reticências.

use ratatui::style::Style;
use ratatui::text::{Line, Span};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

pub fn char_width(c: char) -> usize {
    UnicodeWidthChar::width(c).unwrap_or(1)
}

pub fn str_width(s: &str) -> usize {
    UnicodeWidthStr::width(s)
}

pub fn spans_width(spans: &[Span<'_>]) -> usize {
    spans.iter().map(|s| str_width(&s.content)).sum()
}

/// Texto puro de uma `Line` (sem estilos).
pub fn line_text(line: &Line<'_>) -> String {
    let mut out = String::new();
    for span in &line.spans {
        out.push_str(&span.content);
    }
    out
}

/// Atalho `line.text()` usado nos testes e em diagnósticos.
pub trait LineText {
    fn text(&self) -> String;
}

impl LineText for Line<'_> {
    fn text(&self) -> String {
        line_text(self)
    }
}

fn spans_to_chars(spans: &[Span<'static>]) -> Vec<(char, Style)> {
    let mut chars = Vec::new();
    for span in spans {
        for c in span.content.chars() {
            chars.push((c, span.style));
        }
    }
    chars
}

fn style_chars(chars: &[(char, Style)]) -> Line<'static> {
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut buf = String::new();
    let mut current: Option<Style> = None;
    for (c, style) in chars {
        match current {
            Some(s) if s == *style => buf.push(*c),
            Some(s) => {
                spans.push(Span::styled(std::mem::take(&mut buf), s));
                buf.push(*c);
                current = Some(*style);
            }
            None => {
                buf.push(*c);
                current = Some(*style);
            }
        }
    }
    if let Some(s) = current {
        spans.push(Span::styled(buf, s));
    }
    Line::from(spans)
}

/// Quebra `content` em linhas de até `width` colunas, preservando estilos.
///
/// - `prefix` é inserido no começo da primeira linha (ex.: `• `);
/// - `continuation` é inserido nas linhas seguintes (ex.: `  `);
/// - quebras explícitas `\n` no conteúdo forçam nova linha;
/// - palavras maiores que a linha são cortadas em pedaços;
/// - tabulações viram quatro espaços.
pub fn wrap_spans(
    prefix: &[Span<'static>],
    continuation: &[Span<'static>],
    content: &[Span<'static>],
    width: usize,
) -> Vec<Line<'static>> {
    let width = width.max(1);
    let prefix_chars = spans_to_chars(prefix);
    let cont_chars = spans_to_chars(continuation);
    let prefix_w: usize = prefix_chars.iter().map(|(c, _)| char_width(*c)).sum();
    let cont_w: usize = cont_chars.iter().map(|(c, _)| char_width(*c)).sum();

    // Separa o conteúdo em palavras (sequências sem espaço) e espaços.
    enum Token {
        Spaces(Vec<(char, Style)>),
        Word(Vec<(char, Style)>),
        HardBreak,
    }
    let mut tokens: Vec<Token> = Vec::new();
    let mut spaces: Vec<(char, Style)> = Vec::new();
    let mut word: Vec<(char, Style)> = Vec::new();
    let flush_word = |word: &mut Vec<(char, Style)>, tokens: &mut Vec<Token>| {
        if !word.is_empty() {
            tokens.push(Token::Word(std::mem::take(word)));
        }
    };
    let flush_spaces = |spaces: &mut Vec<(char, Style)>, tokens: &mut Vec<Token>| {
        if !spaces.is_empty() {
            tokens.push(Token::Spaces(std::mem::take(spaces)));
        }
    };
    for (c, style) in spans_to_chars(content) {
        match c {
            '\n' => {
                flush_word(&mut word, &mut tokens);
                flush_spaces(&mut spaces, &mut tokens);
                tokens.push(Token::HardBreak);
            }
            '\t' => {
                flush_word(&mut word, &mut tokens);
                for _ in 0..4 {
                    spaces.push((' ', style));
                }
            }
            ' ' => {
                flush_word(&mut word, &mut tokens);
                spaces.push((' ', style));
            }
            _ => {
                flush_spaces(&mut spaces, &mut tokens);
                word.push((c, style));
            }
        }
    }
    flush_word(&mut word, &mut tokens);
    flush_spaces(&mut spaces, &mut tokens);

    let mut lines: Vec<Vec<(char, Style)>> = Vec::new();
    let mut cur: Vec<(char, Style)> = prefix_chars;
    let mut cur_w = prefix_w;
    let mut has_content = false;

    let trim_trailing_spaces = |cur: &mut Vec<(char, Style)>, cur_w: &mut usize| {
        while let Some((c, _)) = cur.last() {
            if *c == ' ' {
                cur.pop();
                *cur_w = cur_w.saturating_sub(1);
            } else {
                break;
            }
        }
    };

    for token in tokens {
        match token {
            Token::Spaces(chars) => {
                if !has_content {
                    continue;
                }
                let w: usize = chars.iter().map(|(c, _)| char_width(*c)).sum();
                cur.extend(chars);
                cur_w += w;
            }
            Token::Word(chars) => {
                let word_w: usize = chars.iter().map(|(c, _)| char_width(*c)).sum();
                if cur_w + word_w <= width {
                    cur.extend(chars);
                    cur_w += word_w;
                    has_content = true;
                    continue;
                }
                trim_trailing_spaces(&mut cur, &mut cur_w);
                if has_content {
                    lines.push(std::mem::take(&mut cur));
                    cur = cont_chars.clone();
                    cur_w = cont_w;
                    has_content = false;
                }
                for (c, style) in chars {
                    let w = char_width(c);
                    if cur_w + w > width && has_content {
                        trim_trailing_spaces(&mut cur, &mut cur_w);
                        // Se a linha só tem prefixo + este caractere, não quebra de novo.
                        if !cur.is_empty() && cur.len() > cont_chars.len() {
                            lines.push(std::mem::take(&mut cur));
                            cur = cont_chars.clone();
                            cur_w = cont_w;
                        }
                    }
                    cur.push((c, style));
                    cur_w += w;
                    has_content = true;
                }
            }
            Token::HardBreak => {
                trim_trailing_spaces(&mut cur, &mut cur_w);
                lines.push(std::mem::take(&mut cur));
                cur = cont_chars.clone();
                cur_w = cont_w;
                has_content = false;
            }
        }
    }
    trim_trailing_spaces(&mut cur, &mut cur_w);
    if has_content || lines.is_empty() || (!cur.is_empty() && cur.len() > cont_chars.len()) {
        lines.push(cur);
    }
    lines.iter().map(|chars| style_chars(chars)).collect()
}

/// Trunca spans em uma única linha de até `width` colunas, com reticências.
pub fn truncate_spans(spans: &[Span<'static>], width: usize, ellipsis: &str) -> Line<'static> {
    let full = style_chars(&spans_to_chars(spans));
    if spans_width(spans) <= width {
        return full;
    }
    let ell_w = str_width(ellipsis);
    if width <= ell_w {
        return style_chars(&spans_to_chars(&[Span::styled(
            ellipsis.to_string(),
            Style::default(),
        )]));
    }
    let budget = width - ell_w;
    let mut out: Vec<(char, Style)> = Vec::new();
    let mut used = 0usize;
    for span in spans {
        for c in span.content.chars() {
            let w = char_width(c);
            if used + w > budget {
                break;
            }
            out.push((c, span.style));
            used += w;
        }
        if used >= budget {
            break;
        }
    }
    let style = spans.last().map(|s| s.style).unwrap_or_default();
    for c in ellipsis.chars() {
        out.push((c, style));
    }
    style_chars(&out)
}

/// Texto simples com um estilo, quebrado em linhas.
pub fn wrap_text(text: &str, width: usize, style: Style) -> Vec<Line<'static>> {
    wrap_spans(&[], &[], &spans_of(text, style), width)
}

pub fn spans_of(text: &str, style: Style) -> Vec<Span<'static>> {
    vec![Span::styled(text.to_string(), style)]
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::style::Color;

    fn texts(lines: &[Line<'static>]) -> Vec<String> {
        lines.iter().map(|l| l.text().to_string()).collect()
    }

    #[test]
    fn quebra_por_palavra_respeitando_largura() {
        let style = Style::default();
        let spans = spans_of("um dois tres quatro cinco seis", style);
        let lines = wrap_spans(&[], &[], &spans, 12);
        assert_eq!(texts(&lines), vec!["um dois tres", "quatro cinco", "seis"]);
    }

    #[test]
    fn prefixo_e_continuacao_sao_aplicados() {
        let style = Style::default();
        let prefix = spans_of("• ", style);
        let cont = spans_of("  ", style);
        let spans = spans_of("palavra grande outra palavra", style);
        let lines = wrap_spans(&prefix, &cont, &spans, 12);
        assert_eq!(
            texts(&lines),
            vec!["• palavra", "  grande", "  outra", "  palavra"]
        );
    }

    #[test]
    fn palavra_maior_que_a_linha_e_cortada_em_pedacos() {
        let style = Style::default();
        let spans = spans_of("abcdefghijklmnop", style);
        let lines = wrap_spans(&[], &[], &spans, 5);
        assert_eq!(texts(&lines), vec!["abcde", "fghij", "klmno", "p"]);
    }

    #[test]
    fn quebra_explicita_e_nova_linha_forcada() {
        let style = Style::default();
        let spans = spans_of("primeira\nsegunda linha", style);
        let lines = wrap_spans(&[], &[], &spans, 40);
        assert_eq!(texts(&lines), vec!["primeira", "segunda linha"]);
    }

    #[test]
    fn estilos_sao_preservados_na_quebra() {
        let a = Style::default().fg(Color::Red);
        let b = Style::default().fg(Color::Blue);
        let spans = vec![Span::styled("abc", a), Span::styled(" def", b)];
        let lines = wrap_spans(&[], &[], &spans, 4);
        assert_eq!(texts(&lines), vec!["abc", "def"]);
        assert_eq!(lines[1].spans[0].style.fg, Some(Color::Blue));
    }

    #[test]
    fn largura_considera_caracteres_largos_e_acentos() {
        let style = Style::default();
        // "你好" ocupa 4 colunas; "ação" ocupa 4.
        let lines = wrap_spans(&[], &[], &spans_of("你好你好", style), 4);
        assert_eq!(texts(&lines), vec!["你好", "你好"]);
        let lines = wrap_spans(&[], &[], &spans_of("ação ação", style), 6);
        assert_eq!(texts(&lines), vec!["ação", "ação"]);
        assert_eq!(str_width("ação"), 4);
    }

    #[test]
    fn truncate_spans_adiciona_reticencias() {
        let style = Style::default();
        let spans = spans_of("abcdefghij", style);
        let line = truncate_spans(&spans, 6, "…");
        assert_eq!(line.text(), "abcde…");
        let short = truncate_spans(&spans, 20, "…");
        assert_eq!(short.text(), "abcdefghij");
    }

    #[test]
    fn conteudo_vazio_gera_uma_linha_com_prefixo() {
        let style = Style::default();
        let continuation = spans_of("  ", style);
        let lines = wrap_spans(&spans_of("> ", style), &continuation, &[], 10);
        assert_eq!(texts(&lines), vec![">"]);
    }
}
