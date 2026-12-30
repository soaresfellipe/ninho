//! Diff de linhas (LCS) para mostrar edições com cores no terminal.

use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::sanitize::sanitize_terminal;
use crate::theme::Palette;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffTag {
    Same,
    Add,
    Remove,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffLine {
    pub tag: DiffTag,
    pub text: String,
}

/// Maior produto `linhas_antigas * linhas_novas` para o qual calculamos LCS.
/// Acima disso, mostra tudo como remoção seguida de adição (evita estourar
/// tempo/memória com arquivos enormes).
const MAX_LCS_CELLS: usize = 400_000;

/// Diff linha a linha entre `old` e `new`.
pub fn line_diff(old: &str, new: &str) -> Vec<DiffLine> {
    let a: Vec<&str> = old.lines().collect();
    let b: Vec<&str> = new.lines().collect();
    if a.len().saturating_mul(b.len()) > MAX_LCS_CELLS {
        let mut out: Vec<DiffLine> = a
            .iter()
            .map(|l| DiffLine {
                tag: DiffTag::Remove,
                text: (*l).to_string(),
            })
            .collect();
        out.extend(b.iter().map(|l| DiffLine {
            tag: DiffTag::Add,
            text: (*l).to_string(),
        }));
        return out;
    }
    let n = a.len();
    let m = b.len();
    let width = m + 1;
    // lcs[i][j] = tamanho da LCS de a[i..] e b[j..].
    let mut lcs = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[i * width + j] = if a[i] == b[j] {
                lcs[(i + 1) * width + (j + 1)] + 1
            } else {
                lcs[(i + 1) * width + j].max(lcs[i * width + (j + 1)])
            };
        }
    }
    let mut out = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a[i] == b[j] {
            out.push(DiffLine {
                tag: DiffTag::Same,
                text: a[i].to_string(),
            });
            i += 1;
            j += 1;
        } else if lcs[(i + 1) * width + j] >= lcs[i * width + (j + 1)] {
            out.push(DiffLine {
                tag: DiffTag::Remove,
                text: a[i].to_string(),
            });
            i += 1;
        } else {
            out.push(DiffLine {
                tag: DiffTag::Add,
                text: b[j].to_string(),
            });
            j += 1;
        }
    }
    while i < n {
        out.push(DiffLine {
            tag: DiffTag::Remove,
            text: a[i].to_string(),
        });
        i += 1;
    }
    while j < m {
        out.push(DiffLine {
            tag: DiffTag::Add,
            text: b[j].to_string(),
        });
        j += 1;
    }
    out
}

/// Conta adições e remoções do diff.
pub fn diff_stats(diff: &[DiffLine]) -> (usize, usize) {
    let adds = diff.iter().filter(|l| l.tag == DiffTag::Add).count();
    let removes = diff.iter().filter(|l| l.tag == DiffTag::Remove).count();
    (adds, removes)
}

pub fn tag_prefix(tag: DiffTag) -> &'static str {
    match tag {
        DiffTag::Same => "  ",
        DiffTag::Add => "+ ",
        DiffTag::Remove => "- ",
    }
}

pub fn tag_style(tag: DiffTag, palette: &Palette) -> Style {
    match tag {
        DiffTag::Same => palette.muted(),
        DiffTag::Add => Style::default().fg(palette.diff_add),
        DiffTag::Remove => Style::default().fg(palette.diff_del),
    }
}

/// Linhas estilizadas do diff, truncadas em `max_lines` com um aviso explícito
/// do que ficou de fora. O texto é sanitizado (vem do modelo).
pub fn render_diff_lines(
    diff: &[DiffLine],
    max_lines: usize,
    palette: &Palette,
    ellipsis: &str,
) -> Vec<Line<'static>> {
    if diff.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<Line<'static>> = Vec::new();
    let limit = max_lines.max(1);
    let omitted = diff.len().saturating_sub(limit);
    let show = if omitted > 0 { limit - 1 } else { diff.len() };
    for line in diff.iter().take(show) {
        let text = sanitize_terminal(&line.text);
        let prefix = tag_prefix(line.tag);
        out.push(Line::from(vec![
            Span::styled(prefix.to_string(), tag_style(line.tag, palette)),
            Span::styled(text, tag_style(line.tag, palette)),
        ]));
    }
    if omitted > 0 {
        let remaining = diff.len() - show;
        out.push(Line::from(Span::styled(
            format!("{ellipsis} {remaining} linhas de diff omitidas"),
            palette.muted(),
        )));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary(diff: &[DiffLine]) -> Vec<String> {
        diff.iter()
            .map(|l| {
                let p = match l.tag {
                    DiffTag::Same => "=",
                    DiffTag::Add => "+",
                    DiffTag::Remove => "-",
                };
                format!("{p}{}", l.text)
            })
            .collect()
    }

    #[test]
    fn diff_simples_mostra_adicoes_e_remocoes() {
        let diff = line_diff("linha a\nlinha b\nlinha c", "linha a\nlinha B\nlinha c");
        assert_eq!(
            summary(&diff),
            vec!["=linha a", "-linha b", "+linha B", "=linha c"]
        );
        assert_eq!(diff_stats(&diff), (1, 1));
    }

    #[test]
    fn substituicao_de_varias_linhas_por_outras() {
        let diff = line_diff("um\ndois\ntres", "um\ntres\nquatro");
        assert_eq!(summary(&diff), vec!["=um", "-dois", "=tres", "+quatro"]);
        assert_eq!(diff_stats(&diff), (1, 1));
    }

    #[test]
    fn texto_vazio_vira_so_adicoes_ou_remocoes() {
        let add = line_diff("", "nova\nlinha");
        assert_eq!(summary(&add), vec!["+nova", "+linha"]);
        let del = line_diff("velha", "");
        assert_eq!(summary(&del), vec!["-velha"]);
        assert!(line_diff("", "").is_empty());
    }

    #[test]
    fn render_estiliza_e_sanitiza() {
        let p = Palette::new(crate::theme::ColorDepth::TrueColor);
        let diff = line_diff("antiga \x1b[31mvermelha\x1b[0m", "nova");
        let lines = render_diff_lines(&diff, 20, &p, "…");
        assert_eq!(lines.len(), 2);
        let first: String = lines[0].spans.iter().map(|s| s.content.as_ref()).collect();
        assert!(first.starts_with("- antiga vermelha"));
        assert!(!first.contains('\x1b'));
        let second: String = lines[1].spans.iter().map(|s| s.content.as_ref()).collect();
        assert!(second.starts_with("+ nova"));
        assert_eq!(lines[1].spans[0].style.fg, Some(p.diff_add));
        assert_eq!(lines[0].spans[0].style.fg, Some(p.diff_del));
    }

    #[test]
    fn render_limita_linhas_e_avisa() {
        let p = Palette::no_color();
        let new: String = (0..10).map(|i| format!("linha {i}\n")).collect();
        let diff = line_diff("", &new);
        let lines = render_diff_lines(&diff, 5, &p, "...");
        assert_eq!(lines.len(), 5);
        let last: String = lines[4].spans.iter().map(|s| s.content.as_ref()).collect();
        assert!(last.contains("6 linhas de diff omitidas"), "{last}");
    }
}
