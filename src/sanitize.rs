//! Higienização de texto vindo de arquivos, ferramentas e do modelo antes de
//! ser escrito no terminal: remove sequências ANSI/escape e caracteres de
//! controle que poderiam mover o cursor, apagar a tela ou falsificar a saída.

/// Remove sequências de escape ANSI/CSI/OSC e caracteres de controle, mantendo
/// apenas `\n` e `\t`. Também remove controles de direção bidirecional usados
/// para camuflar texto.
pub fn sanitize_terminal(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => skip_escape(&mut chars),
            // CSI em 8 bits (C1).
            '\u{009b}' => skip_csi(&mut chars),
            // Strings de controle C1: OSC, DCS, SOS, PM, APC.
            '\u{009d}' | '\u{0090}' | '\u{0098}' | '\u{009e}' | '\u{009f}' => {
                skip_control_string(&mut chars)
            }
            '\n' | '\t' => out.push(c),
            '\r' => {
                // Normaliza CRLF/CR isolado para não sobrescrever a linha.
                if chars.peek() == Some(&'\n') {
                    out.push('\n');
                    chars.next();
                }
            }
            c if c.is_control() => {}
            '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => {}
            c => out.push(c),
        }
    }
    out
}

/// Descarta uma sequência que começa com ESC (já consumido).
fn skip_escape(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    match chars.next() {
        Some('[') => skip_csi(chars),
        Some(']') | Some('P') | Some('X') | Some('^') | Some('_') => skip_control_string(chars),
        // Designação de conjunto de caracteres: ESC ( B, ESC ) 0, etc.
        Some('(') | Some(')') | Some('*') | Some('+') | Some('#') | Some(' ') => {
            let _ = chars.next();
        }
        _ => {}
    }
}

/// Descarta até o byte final de uma sequência CSI (0x40..=0x7E).
fn skip_csi(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    for c in chars.by_ref() {
        if ('\u{40}'..='\u{7e}').contains(&c) {
            break;
        }
    }
}

/// Descarta uma string de controle (OSC/DCS/...) até BEL, ST (ESC \) ou ESC seguido de outro.
fn skip_control_string(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    while let Some(c) = chars.next() {
        match c {
            '\x07' => break,
            '\x1b' => {
                if chars.peek() == Some(&'\\') {
                    chars.next();
                }
                break;
            }
            '\u{009c}' => break,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_cores_e_movimentos_de_cursor() {
        let dirty = "\x1b[31mvermelho\x1b[0m \x1b[2K\x1b[1A\x1b]0;título\x07ok \x1b[?25l";
        assert_eq!(sanitize_terminal(dirty), "vermelho ok ");
    }

    #[test]
    fn normaliza_quebras_e_preserva_texto_normal() {
        let input = "linha 1\r\nlinha 2\rlinha 3\n\tindentado açúcar";
        assert_eq!(
            sanitize_terminal(input),
            "linha 1\nlinha 2linha 3\n\tindentado açúcar"
        );
    }

    #[test]
    fn remove_controle_e_bidi() {
        let input = "a\u{0007}b\u{0008}c\u{202e}txt.exe\u{202c}d\u{009b}2J";
        assert_eq!(sanitize_terminal(input), "abctxt.exed");
        let marks = "a\u{200e}b\u{200f}c\u{061c}d";
        assert_eq!(sanitize_terminal(marks), "abcd");
    }

    #[test]
    fn csi_em_8_bits_e_osc_com_st() {
        let input = "x\u{009b}31my\x1b]8;;https://exemplo\x1b\\z";
        assert_eq!(sanitize_terminal(input), "xyz");
    }
}
