//! Destaque de sintaxe leve para blocos de código Markdown.
//!
//! Não tenta ser um parser completo: reconhece comentários, strings, números,
//! palavras-chave, chamadas de função e tipos das linguagens mais comuns, o
//! suficiente para deixar o código legível sem puxar dependências pesadas.

use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

use crate::theme::{ColorDepth, Palette};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenKind {
    Plain,
    Keyword,
    String,
    Number,
    Comment,
    Function,
    Type,
    Punct,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lang {
    Rust,
    Python,
    Shell,
    Js,
    CLike,
    Go,
    Sql,
    Json,
    Toml,
    Yaml,
    Plain,
}

fn detect_lang(lang: &str) -> Lang {
    match lang.trim().to_ascii_lowercase().as_str() {
        "rust" | "rs" => Lang::Rust,
        "python" | "py" | "python3" => Lang::Python,
        "sh" | "bash" | "zsh" | "shell" | "console" | "powershell" | "ps1" | "pwsh" => Lang::Shell,
        "js" | "jsx" | "ts" | "tsx" | "javascript" | "typescript" | "mjs" | "cjs" => Lang::Js,
        "c" | "h" | "cpp" | "c++" | "cc" | "hpp" | "java" | "cs" | "csharp" | "zig" | "swift"
        | "kotlin" | "kt" => Lang::CLike,
        "go" | "golang" => Lang::Go,
        "sql" | "postgres" | "postgresql" | "sqlite" => Lang::Sql,
        "json" | "jsonc" => Lang::Json,
        "toml" | "ini" => Lang::Toml,
        "yaml" | "yml" => Lang::Yaml,
        _ => Lang::Plain,
    }
}

fn keywords(lang: Lang) -> &'static [&'static str] {
    match lang {
        Lang::Rust => &[
            "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
            "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
            "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super",
            "trait", "true", "type", "unsafe", "use", "where", "while",
        ],
        Lang::Python => &[
            "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
            "elif", "else", "except", "False", "finally", "for", "from", "global", "if", "import",
            "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return",
            "True", "try", "while", "with", "yield",
        ],
        Lang::Shell => &[
            "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if",
            "in", "local", "return", "then", "until", "while",
        ],
        Lang::Js => &[
            "async",
            "await",
            "break",
            "case",
            "catch",
            "class",
            "const",
            "continue",
            "default",
            "delete",
            "do",
            "else",
            "export",
            "extends",
            "false",
            "finally",
            "for",
            "from",
            "function",
            "if",
            "import",
            "in",
            "instanceof",
            "let",
            "new",
            "null",
            "of",
            "return",
            "static",
            "super",
            "switch",
            "this",
            "throw",
            "true",
            "try",
            "typeof",
            "undefined",
            "var",
            "void",
            "while",
            "yield",
        ],
        Lang::CLike => &[
            "auto",
            "bool",
            "break",
            "case",
            "catch",
            "char",
            "class",
            "const",
            "continue",
            "default",
            "do",
            "double",
            "else",
            "enum",
            "extern",
            "false",
            "final",
            "float",
            "for",
            "if",
            "int",
            "interface",
            "long",
            "namespace",
            "new",
            "null",
            "nullptr",
            "private",
            "protected",
            "public",
            "return",
            "short",
            "static",
            "struct",
            "switch",
            "template",
            "this",
            "throw",
            "true",
            "try",
            "typedef",
            "typename",
            "unsigned",
            "using",
            "virtual",
            "void",
            "while",
        ],
        Lang::Go => &[
            "break",
            "case",
            "chan",
            "const",
            "continue",
            "default",
            "defer",
            "else",
            "fallthrough",
            "false",
            "for",
            "func",
            "go",
            "goto",
            "if",
            "import",
            "interface",
            "map",
            "nil",
            "package",
            "range",
            "return",
            "select",
            "struct",
            "switch",
            "true",
            "type",
            "var",
        ],
        Lang::Sql => &[
            "and", "as", "asc", "by", "create", "delete", "desc", "distinct", "drop", "from",
            "group", "having", "insert", "into", "join", "left", "limit", "not", "null", "on",
            "or", "order", "outer", "select", "set", "table", "update", "values", "where",
        ],
        Lang::Json => &["true", "false", "null"],
        Lang::Toml => &["true", "false"],
        Lang::Yaml => &["true", "false", "null", "yes", "no"],
        Lang::Plain => &[],
    }
}

fn is_ident_start(c: char) -> bool {
    c.is_alphabetic() || c == '_'
}

fn is_ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

#[derive(Default)]
struct State {
    block_comment: bool,
    triple_quote: Option<char>,
}

fn push_token(tokens: &mut Vec<(String, TokenKind)>, text: &str, kind: TokenKind) {
    if text.is_empty() {
        return;
    }
    if let Some((last_text, last_kind)) = tokens.last_mut()
        && *last_kind == kind
    {
        last_text.push_str(text);
        return;
    }
    tokens.push((text.to_string(), kind));
}

fn kw_eq(a: &str, lang: Lang) -> bool {
    keywords(lang).iter().any(|k| k.eq_ignore_ascii_case(a))
}

fn comment_prefix(chars: &[char], i: usize, lang: Lang) -> Option<usize> {
    let rest = &chars[i..];
    let starts = |pat: &[char]| rest.starts_with(pat);
    match lang {
        Lang::Rust | Lang::Js | Lang::CLike | Lang::Go => {
            if starts(&['/', '/']) {
                Some(2)
            } else {
                None
            }
        }
        Lang::Python | Lang::Shell | Lang::Toml | Lang::Yaml => {
            if rest.first() == Some(&'#') {
                if lang == Lang::Shell && i > 0 && !chars[i - 1].is_whitespace() {
                    return None;
                }
                Some(1)
            } else {
                None
            }
        }
        Lang::Sql => {
            if starts(&['-', '-']) {
                Some(2)
            } else {
                None
            }
        }
        Lang::Json => None,
        Lang::Plain => None,
    }
}

fn block_comment_start(chars: &[char], i: usize, lang: Lang) -> bool {
    matches!(lang, Lang::Rust | Lang::Js | Lang::CLike | Lang::Go)
        && chars[i..].starts_with(&['/', '*'])
}

fn string_quote(chars: &[char], i: usize, lang: Lang, prev: Option<char>) -> Option<char> {
    let c = chars[i];
    match lang {
        Lang::Rust => match c {
            '"' => Some('"'),
            'b' if chars.get(i + 1) == Some(&'"') => None,
            '\'' => {
                // Literal de caractere (`'x'`, `'\n'`); senão é tempo de vida (`'a`).
                match chars.get(i + 1) {
                    Some('\\') => {
                        if chars[i + 2..].iter().take(6).any(|&ch| ch == '\'') {
                            Some('\'')
                        } else {
                            None
                        }
                    }
                    Some(&next) if chars.get(i + 2) == Some(&'\'') && next != '\'' => Some('\''),
                    _ => None,
                }
            }
            _ => None,
        },
        Lang::Python => match c {
            '"' | '\'' => Some(c),
            _ => None,
        },
        Lang::Shell => match c {
            '"' | '\'' | '`' => Some(c),
            _ => None,
        },
        Lang::Js | Lang::Go => match c {
            '"' | '\'' | '`' => Some(c),
            _ => None,
        },
        Lang::CLike => match c {
            '"' | '\'' => Some(c),
            _ => None,
        },
        Lang::Sql => match c {
            '\'' => Some('\''),
            '"' => Some('"'),
            _ => None,
        },
        Lang::Json => match c {
            '"' => Some('"'),
            _ => None,
        },
        Lang::Toml | Lang::Yaml => match c {
            '"' | '\'' => Some(c),
            _ => None,
        },
        Lang::Plain => match c {
            '"' | '\'' | '`' => Some(c),
            _ => None,
        },
    }
    .filter(|_| {
        // Apóstrofo dentro de palavra (ex.: `don't` em texto) não abre string.
        !(lang == Lang::Plain && prev.is_some_and(|p| p.is_alphanumeric()))
    })
}

fn scan_line(line: &str, lang: Lang, state: &mut State) -> Vec<(String, TokenKind)> {
    let chars: Vec<char> = line.chars().collect();
    let mut tokens: Vec<(String, TokenKind)> = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        if state.block_comment {
            let start = i;
            let mut closed = false;
            while i < chars.len() {
                if chars[i..].starts_with(&['*', '/']) {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            let text: String = chars[start..i].iter().collect();
            push_token(&mut tokens, &text, TokenKind::Comment);
            state.block_comment = !closed;
            continue;
        }
        if let Some(q) = state.triple_quote {
            let start = i;
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == q && chars.get(i + 1) == Some(&q) && chars.get(i + 2) == Some(&q) {
                    i += 3;
                    closed = true;
                    break;
                }
                if chars[i] == '\\' && lang == Lang::Python {
                    i += 2;
                    continue;
                }
                i += 1;
            }
            let text: String = chars[start..i.min(chars.len())].iter().collect();
            push_token(&mut tokens, &text, TokenKind::String);
            if closed {
                state.triple_quote = None;
            }
            continue;
        }

        let c = chars[i];
        if c.is_whitespace() {
            let start = i;
            while i < chars.len() && chars[i].is_whitespace() {
                i += 1;
            }
            let text: String = chars[start..i].iter().collect();
            push_token(&mut tokens, &text, TokenKind::Plain);
            continue;
        }

        // Strings de três aspas em Python.
        if lang == Lang::Python
            && matches!(c, '"' | '\'')
            && chars.get(i + 1) == Some(&c)
            && chars.get(i + 2) == Some(&c)
        {
            push_token(&mut tokens, &c.to_string().repeat(3), TokenKind::String);
            i += 3;
            state.triple_quote = Some(c);
            continue;
        }

        if let Some(len) = comment_prefix(&chars, i, lang) {
            let text: String = chars[i..].iter().collect();
            let _ = len;
            push_token(&mut tokens, &text, TokenKind::Comment);
            i = chars.len();
            continue;
        }
        if block_comment_start(&chars, i, lang) {
            push_token(&mut tokens, "/*", TokenKind::Comment);
            i += 2;
            state.block_comment = true;
            continue;
        }

        let prev = if i > 0 { Some(chars[i - 1]) } else { None };
        if let Some(quote) = string_quote(&chars, i, lang, prev) {
            // Prefixos de string em Rust/Go/JS: b"", r#"..."#, f"", etc.
            let start = i;
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == '\\' && quote != '`' {
                    i += 2;
                    continue;
                }
                if chars[i] == quote {
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            let _ = closed;
            let end = i.min(chars.len());
            let text: String = chars[start..end].iter().collect();
            // No JSON/TOML/YAML, string seguida de `:` é chave.
            let after = chars[end..].iter().skip_while(|ch| ch.is_whitespace());
            let is_key = matches!(lang, Lang::Json | Lang::Toml | Lang::Yaml)
                && after.copied().next() == Some(':')
                && lang != Lang::Toml;
            push_token(
                &mut tokens,
                &text,
                if is_key {
                    TokenKind::Type
                } else {
                    TokenKind::String
                },
            );
            continue;
        }

        if is_ident_start(c) {
            let start = i;
            while i < chars.len() && is_ident_char(chars[i]) {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let next_non_space = chars[i..].iter().skip_while(|ch| ch.is_whitespace());
            let next = next_non_space.copied().next();
            let kind = if kw_eq(&word, lang) {
                TokenKind::Keyword
            } else if next == Some('(') && lang != Lang::Plain {
                TokenKind::Function
            } else if (matches!(lang, Lang::Json | Lang::Toml | Lang::Yaml) && next == Some(':'))
                || (lang != Lang::Plain
                    && lang != Lang::Shell
                    && word.chars().next().is_some_and(char::is_uppercase))
            {
                TokenKind::Type
            } else {
                TokenKind::Plain
            };
            push_token(&mut tokens, &word, kind);
            continue;
        }

        if c.is_ascii_digit() {
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_alphanumeric() || matches!(chars[i], '.' | '_' | 'x' | 'X'))
            {
                if chars[i] == '.' && !chars.get(i + 1).is_some_and(|ch| ch.is_ascii_digit()) {
                    // Ponto final de frase/encadeamento não faz parte do número.
                    if i + 1 < chars.len() {
                        break;
                    }
                }
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            push_token(&mut tokens, &word, TokenKind::Number);
            continue;
        }

        if lang == Lang::Plain {
            let start = i;
            while i < chars.len()
                && !chars[i].is_whitespace()
                && string_quote(&chars, i, lang, prev).is_none()
                && !block_comment_start(&chars, i, lang)
            {
                i += 1;
            }
            if i == start {
                i += 1;
            }
            let text: String = chars[start..i].iter().collect();
            push_token(&mut tokens, &text, TokenKind::Plain);
            continue;
        }

        let mut buf = [0u8; 4];
        let text = c.encode_utf8(&mut buf);
        push_token(&mut tokens, text, TokenKind::Punct);
        i += 1;
    }
    tokens
}

fn token_style(kind: TokenKind, palette: &Palette) -> Style {
    let base = match kind {
        TokenKind::Plain => Style::default().fg(palette.text),
        TokenKind::Keyword => Style::default().fg(palette.code_keyword),
        TokenKind::String => Style::default().fg(palette.code_string),
        TokenKind::Number => Style::default().fg(palette.code_number),
        TokenKind::Comment => Style::default()
            .fg(palette.code_comment)
            .add_modifier(Modifier::ITALIC),
        TokenKind::Function => Style::default().fg(palette.code_function),
        TokenKind::Type => Style::default().fg(palette.code_type),
        TokenKind::Punct => Style::default().fg(palette.code_punct),
    };
    if palette.depth == ColorDepth::None {
        match kind {
            TokenKind::Keyword => base.add_modifier(Modifier::BOLD),
            TokenKind::Comment => base.add_modifier(Modifier::DIM | Modifier::ITALIC),
            TokenKind::Function => base.add_modifier(Modifier::UNDERLINED),
            _ => base,
        }
    } else {
        base
    }
}

/// Converte cada linha do código em uma `Line` com spans estilizados.
/// Recebe o texto já sanitizado (sem escapes de terminal).
pub fn highlight_code(source: &str, lang: &str, palette: &Palette) -> Vec<Line<'static>> {
    let lang = detect_lang(lang);
    let mut state = State::default();
    let mut out = Vec::new();
    for raw in source.lines() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let tokens = scan_line(line, lang, &mut state);
        let spans: Vec<Span<'static>> = tokens
            .into_iter()
            .map(|(text, kind)| Span::styled(text, token_style(kind, palette)))
            .collect();
        out.push(Line::from(spans));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::Palette;

    fn kinds(source: &str, lang: &str) -> Vec<(String, TokenKind)> {
        let p = Palette::new(ColorDepth::TrueColor);
        let _ = p;
        let lang = detect_lang(lang);
        let mut state = State::default();
        source
            .lines()
            .flat_map(|l| scan_line(l, lang, &mut state))
            .collect()
    }

    #[test]
    fn rust_reconhece_palavras_strings_numeros_e_comentarios() {
        let tokens = kinds("fn main() {\n    let x: i32 = 42; // oi\n}", "rust");
        assert!(tokens.contains(&("fn".to_string(), TokenKind::Keyword)));
        assert!(tokens.contains(&("main".to_string(), TokenKind::Function)));
        assert!(tokens.contains(&("let".to_string(), TokenKind::Keyword)));
        assert!(tokens.contains(&("42".to_string(), TokenKind::Number)));
        assert!(tokens.contains(&("// oi".to_string(), TokenKind::Comment)));
        let with_str = kinds("let s = \"olá mundo\";", "rust");
        assert!(with_str.contains(&("\"olá mundo\"".to_string(), TokenKind::String)));
    }

    #[test]
    fn rust_nao_confunde_tempo_de_vida_com_string() {
        let tokens = kinds("fn f<'a>(x: &'a str) {}", "rust");
        assert!(
            !tokens
                .iter()
                .any(|(t, k)| k == &TokenKind::String && t.starts_with('\''))
        );
        let ch = kinds("let c = 'x';", "rust");
        assert!(ch.contains(&("'x'".to_string(), TokenKind::String)));
    }

    #[test]
    fn comentario_de_bloco_atravessa_linhas() {
        let p = Palette::new(ColorDepth::TrueColor);
        let lines = highlight_code("/* inicio\nmeio\nfim */ let x = 1;", "c", &p);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[1].spans[0].content, "meio");
        assert_eq!(lines[1].spans[0].style.fg, Some(p.code_comment));
        // depois do fechamento, volta a reconhecer número
        let last = &lines[2].spans;
        assert!(last.iter().any(|s| s.content.contains("1")));
    }

    #[test]
    fn python_três_aspas_e_comentario_com_cerquilha() {
        let p = Palette::new(ColorDepth::TrueColor);
        let lines = highlight_code("x = \"\"\"doc\ncontinua\"\"\"\n# fim", "python", &p);
        assert_eq!(lines[0].spans.last().unwrap().style.fg, Some(p.code_string));
        assert_eq!(lines[1].spans[0].style.fg, Some(p.code_string));
        assert_eq!(lines[2].spans[0].style.fg, Some(p.code_comment));
        let t = kinds("def soma(a): return a + 1 # soma", "python");
        assert!(t.contains(&("def".to_string(), TokenKind::Keyword)));
        assert!(t.contains(&("soma".to_string(), TokenKind::Function)));
    }

    #[test]
    fn json_distingue_chave_de_string() {
        let p = Palette::new(ColorDepth::TrueColor);
        let lines = highlight_code("{\"nome\": \"ninho\", \"n\": 3, \"ok\": true}", "json", &p);
        let spans = &lines[0].spans;
        let key = spans.iter().find(|s| s.content == "\"nome\"").unwrap();
        assert_eq!(key.style.fg, Some(p.code_type));
        let value = spans.iter().find(|s| s.content == "\"ninho\"").unwrap();
        assert_eq!(value.style.fg, Some(p.code_string));
        let boolean = spans.iter().find(|s| s.content == "true").unwrap();
        assert_eq!(boolean.style.fg, Some(p.code_keyword));
    }

    #[test]
    fn shell_comentario_nao_corta_cerquilha_no_meio_da_palavra() {
        let tokens = kinds("echo foo#bar # comentario", "bash");
        assert!(
            tokens
                .iter()
                .any(|(t, k)| k == &TokenKind::Comment && t == "# comentario")
        );
        assert!(
            !tokens
                .iter()
                .any(|(t, k)| k == &TokenKind::Comment && t.contains("foo"))
        );
    }

    #[test]
    fn linguagem_desconhecida_ou_vazia_nao_quebra() {
        let p = Palette::new(ColorDepth::TrueColor);
        assert!(highlight_code("", "desconhecida", &p).is_empty());
        let lines = highlight_code("texto qualquer com \"aspas\"", "", &p);
        assert_eq!(lines.len(), 1);
        let tokens = kinds("a = 1", "toml");
        assert!(
            tokens
                .iter()
                .any(|(_, k)| *k == TokenKind::Punct || *k == TokenKind::Plain)
        );
    }

    #[test]
    fn sem_cor_mantem_estilos_por_atributos() {
        let p = Palette::no_color();
        let line = highlight_code("fn main() {}", "rust", &p).remove(0);
        let kw = line.spans.iter().find(|s| s.content == "fn").unwrap();
        assert!(kw.style.add_modifier.contains(Modifier::BOLD));
        let comment = highlight_code("// oi", "rust", &p).remove(0);
        assert!(comment.spans[0].style.add_modifier.contains(Modifier::DIM));
    }
}
