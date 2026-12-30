//! Paleta de cores do ninho (verde maritaca com destaque amarelo) e
//! detecção de capacidades do terminal (cor e caracteres Unicode).
//!
//! A interface degrada em três níveis de cor: truecolor (Windows Terminal e
//! terminais modernos), 16 cores ANSI e sem cor (`NO_COLOR`, `TERM=dumb` ou
//! saída que não é terminal). Sem Unicode (`NINHO_ASCII=1`, `TERM=dumb` ou
//! console legado do Windows) os símbolos viram equivalentes ASCII.

use ratatui::style::{Color, Modifier, Style};
use ratatui::symbols::border;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorDepth {
    TrueColor,
    Ansi16,
    None,
}

/// Decide o nível de cor a partir de `is_tty` e das variáveis de ambiente.
pub fn color_depth(is_tty: bool, env: &dyn Fn(&str) -> Option<String>) -> ColorDepth {
    if env("NO_COLOR").is_some_and(|v| !v.is_empty()) {
        return ColorDepth::None;
    }
    if env("TERM").is_some_and(|v| v.eq_ignore_ascii_case("dumb")) {
        return ColorDepth::None;
    }
    let forced = env("CLICOLOR_FORCE").is_some_and(|v| !v.is_empty() && v != "0");
    if !is_tty && !forced {
        return ColorDepth::None;
    }
    let colorterm = env("COLORTERM").unwrap_or_default().to_ascii_lowercase();
    let term = env("TERM").unwrap_or_default().to_ascii_lowercase();
    if colorterm.contains("truecolor")
        || colorterm.contains("24bit")
        || env("WT_SESSION").is_some_and(|v| !v.is_empty())
        || term.contains("truecolor")
        || term.contains("direct")
        || term.contains("kitty")
        || term.contains("wezterm")
        || term.contains("alacritty")
    {
        ColorDepth::TrueColor
    } else {
        ColorDepth::Ansi16
    }
}

/// Decide se é seguro desenhar caracteres Unicode (caixas, `●`, `⎿`, spinner).
pub fn unicode_enabled(env: &dyn Fn(&str) -> Option<String>) -> bool {
    if env("NINHO_ASCII").is_some_and(|v| !v.is_empty() && v != "0") {
        return false;
    }
    if env("TERM").is_some_and(|v| v.eq_ignore_ascii_case("dumb")) {
        return false;
    }
    if cfg!(windows) {
        let modern = env("WT_SESSION").is_some_and(|v| !v.is_empty())
            || env("TERM").is_some_and(|v| !v.is_empty())
            || env("ConEmuANSI").is_some_and(|v| v == "ON")
            || env("TERM_PROGRAM").is_some_and(|v| !v.is_empty());
        return modern;
    }
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Palette {
    pub depth: ColorDepth,
    pub green: Color,
    pub green_bright: Color,
    pub green_dim: Color,
    pub accent: Color,
    pub text: Color,
    pub muted: Color,
    pub error: Color,
    pub warning: Color,
    pub diff_add: Color,
    pub diff_del: Color,
    pub code_keyword: Color,
    pub code_string: Color,
    pub code_number: Color,
    pub code_comment: Color,
    pub code_function: Color,
    pub code_type: Color,
    pub code_punct: Color,
}

impl Palette {
    pub fn new(depth: ColorDepth) -> Self {
        match depth {
            ColorDepth::TrueColor => Self {
                depth,
                green: Color::Rgb(63, 185, 122),
                green_bright: Color::Rgb(123, 224, 163),
                green_dim: Color::Rgb(58, 110, 85),
                accent: Color::Rgb(245, 197, 66),
                text: Color::Reset,
                muted: Color::Rgb(138, 143, 152),
                error: Color::Rgb(248, 113, 113),
                warning: Color::Rgb(245, 197, 66),
                diff_add: Color::Rgb(123, 224, 163),
                diff_del: Color::Rgb(248, 113, 113),
                code_keyword: Color::Rgb(199, 146, 234),
                code_string: Color::Rgb(195, 232, 141),
                code_number: Color::Rgb(247, 140, 108),
                code_comment: Color::Rgb(107, 114, 128),
                code_function: Color::Rgb(130, 170, 255),
                code_type: Color::Rgb(255, 203, 107),
                code_punct: Color::Rgb(160, 170, 185),
            },
            ColorDepth::Ansi16 => Self {
                depth,
                green: Color::Green,
                green_bright: Color::LightGreen,
                green_dim: Color::DarkGray,
                accent: Color::Yellow,
                text: Color::Reset,
                muted: Color::DarkGray,
                error: Color::LightRed,
                warning: Color::Yellow,
                diff_add: Color::LightGreen,
                diff_del: Color::LightRed,
                code_keyword: Color::Magenta,
                code_string: Color::LightGreen,
                code_number: Color::LightRed,
                code_comment: Color::DarkGray,
                code_function: Color::LightBlue,
                code_type: Color::LightYellow,
                code_punct: Color::Gray,
            },
            ColorDepth::None => Self {
                depth,
                green: Color::Reset,
                green_bright: Color::Reset,
                green_dim: Color::Reset,
                accent: Color::Reset,
                text: Color::Reset,
                muted: Color::Reset,
                error: Color::Reset,
                warning: Color::Reset,
                diff_add: Color::Reset,
                diff_del: Color::Reset,
                code_keyword: Color::Reset,
                code_string: Color::Reset,
                code_number: Color::Reset,
                code_comment: Color::Reset,
                code_function: Color::Reset,
                code_type: Color::Reset,
                code_punct: Color::Reset,
            },
        }
    }

    pub fn no_color() -> Self {
        Self::new(ColorDepth::None)
    }

    pub fn colors_enabled(&self) -> bool {
        self.depth != ColorDepth::None
    }

    pub fn fg(&self, color: Color) -> Style {
        Style::default().fg(color)
    }

    pub fn primary(&self) -> Style {
        Style::default()
            .fg(self.green_bright)
            .add_modifier(Modifier::BOLD)
    }

    pub fn green(&self) -> Style {
        Style::default().fg(self.green)
    }

    pub fn accent(&self) -> Style {
        Style::default()
            .fg(self.accent)
            .add_modifier(Modifier::BOLD)
    }

    pub fn muted(&self) -> Style {
        Style::default().fg(self.muted)
    }

    pub fn muted_dim(&self) -> Style {
        Style::default().fg(self.muted).add_modifier(Modifier::DIM)
    }

    pub fn error(&self) -> Style {
        Style::default().fg(self.error)
    }

    pub fn warning(&self) -> Style {
        Style::default().fg(self.warning)
    }

    pub fn text(&self) -> Style {
        Style::default().fg(self.text)
    }
}

/// Símbolos da interface, com equivalentes ASCII quando Unicode não é seguro.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Glyphs {
    pub unicode: bool,
}

impl Glyphs {
    pub fn new(unicode: bool) -> Self {
        Self { unicode }
    }

    pub fn dot(&self) -> &'static str {
        if self.unicode { "●" } else { "*" }
    }

    pub fn star(&self) -> &'static str {
        if self.unicode { "✻" } else { "*" }
    }

    pub fn continued(&self) -> &'static str {
        if self.unicode { "↳" } else { ">" }
    }

    pub fn branch(&self) -> &'static str {
        if self.unicode { "⎿" } else { ">" }
    }

    pub fn prompt(&self) -> &'static str {
        if self.unicode { "›" } else { ">" }
    }

    pub fn selected(&self) -> &'static str {
        if self.unicode { "❯" } else { ">" }
    }

    pub fn bullet(&self) -> &'static str {
        if self.unicode { "•" } else { "-" }
    }

    pub fn bullet_nested(&self) -> &'static str {
        if self.unicode { "◦" } else { "-" }
    }

    pub fn quote_bar(&self) -> &'static str {
        if self.unicode { "│" } else { "|" }
    }

    pub fn rule(&self) -> &'static str {
        if self.unicode { "─" } else { "-" }
    }

    pub fn ellipsis(&self) -> &'static str {
        if self.unicode { "…" } else { "..." }
    }

    pub fn warn(&self) -> &'static str {
        if self.unicode { "⚠" } else { "!" }
    }

    pub fn checkbox(&self, checked: bool) -> &'static str {
        match (self.unicode, checked) {
            (true, true) => "☑",
            (true, false) => "☐",
            (false, true) => "[x]",
            (false, false) => "[ ]",
        }
    }

    pub fn arrow_up_down(&self) -> &'static str {
        if self.unicode {
            "↑/↓"
        } else {
            "cima/baixo"
        }
    }

    pub fn spinner_frames(&self) -> &'static [&'static str] {
        if self.unicode {
            &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
        } else {
            &["|", "/", "-", "\\"]
        }
    }

    pub fn spinner(&self, tick: usize) -> &'static str {
        let frames = self.spinner_frames();
        frames[tick % frames.len()]
    }

    /// Conjunto de bordas para `Block` do ratatui.
    pub fn border_set(&self) -> border::Set<'static> {
        if self.unicode {
            border::ROUNDED
        } else {
            border::Set {
                top_left: "+",
                top_right: "+",
                bottom_left: "+",
                bottom_right: "+",
                vertical_left: "|",
                vertical_right: "|",
                horizontal_top: "-",
                horizontal_bottom: "-",
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_from(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: std::collections::HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_ascii_uppercase(), v.to_string()))
            .collect();
        move |key| map.get(&key.to_ascii_uppercase()).cloned()
    }

    #[test]
    fn sem_cor_quando_pedido_ou_sem_terminal() {
        assert_eq!(color_depth(false, &env_from(&[])), ColorDepth::None);
        assert_eq!(
            color_depth(true, &env_from(&[("NO_COLOR", "1")])),
            ColorDepth::None
        );
        assert_eq!(
            color_depth(true, &env_from(&[("TERM", "dumb")])),
            ColorDepth::None
        );
        assert_eq!(
            color_depth(
                true,
                &env_from(&[("NO_COLOR", "1"), ("CLICOLOR_FORCE", "1")])
            ),
            ColorDepth::None
        );
    }

    #[test]
    fn truecolor_em_windows_terminal_e_ansi16_no_resto() {
        assert_eq!(
            color_depth(true, &env_from(&[("WT_SESSION", "abc")])),
            ColorDepth::TrueColor
        );
        assert_eq!(
            color_depth(true, &env_from(&[("COLORTERM", "truecolor")])),
            ColorDepth::TrueColor
        );
        assert_eq!(
            color_depth(true, &env_from(&[("TERM", "xterm-256color")])),
            ColorDepth::Ansi16
        );
        // CLICOLOR_FORCE liga cor mesmo fora de TTY.
        assert_eq!(
            color_depth(false, &env_from(&[("CLICOLOR_FORCE", "1")])),
            ColorDepth::Ansi16
        );
    }

    #[test]
    fn unicode_pode_ser_desligado() {
        assert!(!unicode_enabled(&env_from(&[("NINHO_ASCII", "1")])));
        assert!(!unicode_enabled(&env_from(&[("TERM", "dumb")])));
        // Com TERM definido, o Windows moderno aceita Unicode.
        assert!(unicode_enabled(&env_from(&[("TERM", "xterm-256color")])));
        assert!(unicode_enabled(&env_from(&[("WT_SESSION", "abc")])));
    }

    #[test]
    fn glifos_ascii_substituem_todos_os_simbolos() {
        let u = Glyphs::new(true);
        let a = Glyphs::new(false);
        assert_eq!(u.dot(), "●");
        assert_eq!(a.dot(), "*");
        assert_eq!(u.star(), "✻");
        assert_eq!(a.star(), "*");
        assert_eq!(u.continued(), "↳");
        assert_eq!(a.continued(), ">");
        assert_eq!(u.branch(), "⎿");
        assert_eq!(a.branch(), ">");
        assert_eq!(u.prompt(), "›");
        assert_eq!(a.prompt(), ">");
        assert_eq!(u.bullet(), "•");
        assert_eq!(a.bullet(), "-");
        assert_eq!(u.spinner(0), "⠋");
        assert_eq!(a.spinner(1), "/");
        assert_eq!(a.border_set().top_left, "+");
        assert_eq!(a.border_set().horizontal_top, "-");
        assert_eq!(a.border_set().vertical_left, "|");
        assert_eq!(u.border_set().top_left, "╭");
        assert_eq!(a.checkbox(true), "[x]");
        assert_eq!(u.checkbox(false), "☐");
    }

    #[test]
    fn paleta_sem_cor_usa_reset_em_tudo() {
        let p = Palette::no_color();
        assert!(!p.colors_enabled());
        for color in [
            p.green,
            p.green_bright,
            p.accent,
            p.muted,
            p.error,
            p.warning,
            p.diff_add,
            p.diff_del,
            p.code_keyword,
            p.code_string,
        ] {
            assert_eq!(color, Color::Reset);
        }
        let c = Palette::new(ColorDepth::TrueColor);
        assert!(c.colors_enabled());
        assert_ne!(c.green, c.accent);
    }
}
