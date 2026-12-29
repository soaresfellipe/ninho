//! Editor de texto da caixa de entrada: edição multi-linha, histórico de
//! comandos e disposição visual (linhas quebradas) para posicionar o cursor.

use std::path::Path;

use crate::sanitize::sanitize_terminal;
use crate::textutil::char_width;

const HISTORY_MAX: usize = 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputRow {
    pub start: usize,
    pub end: usize,
    pub text: String,
    /// `true` quando a linha termina por quebra explícita (`\n`) ou é a última.
    pub ends_line: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputLayout {
    pub rows: Vec<InputRow>,
    pub cursor_row: usize,
    pub cursor_col: usize,
}

#[derive(Debug, Clone, Default)]
pub struct InputState {
    text: String,
    cursor: usize,
    history: Vec<String>,
    history_index: Option<usize>,
    draft: String,
    /// Primeira linha visual visível (rolagem vertical da caixa).
    pub view_start: usize,
}

impl InputState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    pub fn is_empty(&self) -> bool {
        self.text.trim().is_empty()
    }

    pub fn has_newline(&self) -> bool {
        self.text.contains('\n')
    }

    pub fn set_text(&mut self, text: &str) {
        let clean: String = text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .chars()
            .filter(|c| *c == '\n' || *c == '\t' || !c.is_control())
            .collect();
        self.text = clean;
        self.cursor = self.text.len();
        self.history_index = None;
        self.view_start = 0;
    }

    /// Define texto e posição do cursor (usado ao aplicar autocompletar).
    pub fn set_text_and_cursor(&mut self, text: &str, cursor: usize) {
        self.set_text(text);
        let mut cursor = cursor.min(self.text.len());
        while cursor > 0 && !self.text.is_char_boundary(cursor) {
            cursor -= 1;
        }
        self.cursor = cursor;
    }

    pub fn clear(&mut self) {
        self.text.clear();
        self.cursor = 0;
        self.history_index = None;
        self.draft.clear();
        self.view_start = 0;
    }

    fn prev_boundary(&self, mut idx: usize) -> usize {
        if idx == 0 {
            return 0;
        }
        idx -= 1;
        while idx > 0 && !self.text.is_char_boundary(idx) {
            idx -= 1;
        }
        idx
    }

    fn next_boundary(&self, mut idx: usize) -> usize {
        if idx >= self.text.len() {
            return self.text.len();
        }
        idx += 1;
        while idx < self.text.len() && !self.text.is_char_boundary(idx) {
            idx += 1;
        }
        idx
    }

    pub fn insert_char(&mut self, c: char) {
        if c == '\r' {
            return;
        }
        if c.is_control() && c != '\n' && c != '\t' {
            return;
        }
        let mut buf = [0u8; 4];
        self.insert_str(c.encode_utf8(&mut buf));
    }

    pub fn insert_str(&mut self, s: &str) {
        let clean: String = s
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .chars()
            .filter(|c| *c == '\n' || *c == '\t' || !c.is_control())
            .collect();
        if clean.is_empty() {
            return;
        }
        self.text.insert_str(self.cursor, &clean);
        self.cursor += clean.len();
        self.history_index = None;
    }

    pub fn backspace(&mut self) -> bool {
        if self.cursor == 0 {
            return false;
        }
        let prev = self.prev_boundary(self.cursor);
        self.text.replace_range(prev..self.cursor, "");
        self.cursor = prev;
        true
    }

    pub fn delete(&mut self) -> bool {
        if self.cursor >= self.text.len() {
            return false;
        }
        let next = self.next_boundary(self.cursor);
        self.text.replace_range(self.cursor..next, "");
        true
    }

    pub fn move_left(&mut self) -> bool {
        let prev = self.prev_boundary(self.cursor);
        if prev == self.cursor {
            return false;
        }
        self.cursor = prev;
        true
    }

    pub fn move_right(&mut self) -> bool {
        let next = self.next_boundary(self.cursor);
        if next == self.cursor {
            return false;
        }
        self.cursor = next;
        true
    }

    /// Início ou fim da linha lógica atual.
    pub fn move_line_start(&mut self) -> bool {
        let start = self.text[..self.cursor]
            .rfind('\n')
            .map(|i| i + 1)
            .unwrap_or(0);
        let changed = start != self.cursor;
        self.cursor = start;
        changed
    }

    pub fn move_line_end(&mut self) -> bool {
        let end = self.text[self.cursor..]
            .find('\n')
            .map(|i| self.cursor + i)
            .unwrap_or(self.text.len());
        let changed = end != self.cursor;
        self.cursor = end;
        changed
    }

    pub fn move_word_left(&mut self) -> bool {
        let start = self.cursor;
        let before = &self.text[..self.cursor];
        let mut idx = before.len();
        // Pula espaços para trás.
        while idx > 0 {
            let ch = before[..idx].chars().next_back().unwrap();
            if ch.is_whitespace() {
                idx -= ch.len_utf8();
            } else {
                break;
            }
        }
        while idx > 0 {
            let ch = before[..idx].chars().next_back().unwrap();
            if ch.is_whitespace() {
                break;
            }
            idx -= ch.len_utf8();
        }
        self.cursor = idx;
        self.cursor != start
    }

    pub fn move_word_right(&mut self) -> bool {
        let start = self.cursor;
        let after = &self.text[self.cursor..];
        let mut idx = 0usize;
        let mut chars = after.char_indices().peekable();
        while let Some((i, c)) = chars.peek().copied() {
            if c.is_whitespace() {
                idx = i + c.len_utf8();
                chars.next();
            } else {
                break;
            }
        }
        while let Some((i, c)) = chars.peek().copied() {
            if c.is_whitespace() {
                break;
            }
            idx = i + c.len_utf8();
            chars.next();
        }
        self.cursor += idx;
        self.cursor != start
    }

    /// Apaga do início da linha lógica até o cursor.
    pub fn kill_to_line_start(&mut self) {
        let start = self.text[..self.cursor]
            .rfind('\n')
            .map(|i| i + 1)
            .unwrap_or(0);
        self.text.replace_range(start..self.cursor, "");
        self.cursor = start;
    }

    /// Apaga do cursor até o fim da linha lógica.
    pub fn kill_to_line_end(&mut self) {
        let end = self.text[self.cursor..]
            .find('\n')
            .map(|i| self.cursor + i)
            .unwrap_or(self.text.len());
        self.text.replace_range(self.cursor..end, "");
    }

    /// Apaga a palavra antes do cursor (incluindo espaços anteriores).
    pub fn kill_word_before(&mut self) {
        let end = self.cursor;
        self.move_word_left();
        let start = self.cursor;
        self.text.replace_range(start..end, "");
        self.cursor = start;
    }

    /// Quebra o texto em linhas visuais de até `width` colunas.
    pub fn layout(&self, width: usize) -> InputLayout {
        let width = width.max(1);
        let mut rows: Vec<InputRow> = Vec::new();
        let mut line_start = 0usize;
        // Percorre as linhas lógicas separadas por '\n'.
        loop {
            let nl = self.text[line_start..].find('\n').map(|p| line_start + p);
            let line_end = nl.unwrap_or(self.text.len());
            let mut row_start = line_start;
            let mut col_w = 0usize;
            let mut j = line_start;
            while j < line_end {
                let ch = self.text[j..].chars().next().unwrap();
                let w = if ch == '\t' { 4 } else { char_width(ch) };
                if col_w + w > width && j > row_start {
                    rows.push(InputRow {
                        start: row_start,
                        end: j,
                        text: self.text[row_start..j].to_string(),
                        ends_line: false,
                    });
                    row_start = j;
                    col_w = 0;
                }
                col_w += w;
                j += ch.len_utf8();
            }
            rows.push(InputRow {
                start: row_start,
                end: line_end,
                text: self.text[row_start..line_end].to_string(),
                ends_line: true,
            });
            match nl {
                Some(pos) => line_start = pos + 1,
                None => break,
            }
        }
        // Cursor → (linha visual, coluna).
        let cursor = self.cursor.min(self.text.len());
        let mut cursor_row = 0usize;
        let mut cursor_col = 0usize;
        for (idx, row) in rows.iter().enumerate() {
            if cursor > row.end {
                continue;
            }
            if cursor == row.end && !row.ends_line {
                // Fim de uma linha quebrada por largura: cursor vai para a próxima.
                continue;
            }
            if cursor < row.start {
                continue;
            }
            cursor_row = idx;
            cursor_col = self.column_in_row(&row.text, cursor - row.start);
            break;
        }
        InputLayout {
            rows,
            cursor_row,
            cursor_col,
        }
    }

    fn column_in_row(&self, row_text: &str, byte_offset: usize) -> usize {
        let upto = &row_text[..byte_offset.min(row_text.len())];
        upto.chars()
            .map(|c| if c == '\t' { 4 } else { char_width(c) })
            .sum()
    }

    /// Byte do texto correspondente à coluna `col` de uma linha visual.
    fn byte_at(&self, layout: &InputLayout, row: usize, col: usize) -> usize {
        let Some(r) = layout.rows.get(row) else {
            return self.text.len();
        };
        let mut width = 0usize;
        for (off, ch) in r.text.char_indices() {
            let w = if ch == '\t' { 4 } else { char_width(ch) };
            if width + w > col {
                return r.start + off;
            }
            width += w;
        }
        r.end
    }

    /// Move o cursor para a linha visual acima; `false` se já está na primeira.
    pub fn move_up(&mut self, width: usize) -> bool {
        let layout = self.layout(width);
        if layout.cursor_row == 0 {
            return false;
        }
        self.cursor = self.byte_at(&layout, layout.cursor_row - 1, layout.cursor_col);
        true
    }

    /// Move o cursor para a linha visual abaixo; `false` se já está na última.
    pub fn move_down(&mut self, width: usize) -> bool {
        let layout = self.layout(width);
        if layout.cursor_row + 1 >= layout.rows.len() {
            return false;
        }
        self.cursor = self.byte_at(&layout, layout.cursor_row + 1, layout.cursor_col);
        true
    }

    // --- histórico ---

    pub fn history(&self) -> &[String] {
        &self.history
    }

    pub fn set_history(&mut self, entries: Vec<String>) {
        self.history = entries;
        if self.history.len() > HISTORY_MAX {
            let drop = self.history.len() - HISTORY_MAX;
            self.history.drain(0..drop);
        }
        self.history_index = None;
    }

    pub fn push_history(&mut self, entry: &str) {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            return;
        }
        if self.history.last().is_some_and(|last| last == trimmed) {
            self.history_index = None;
            return;
        }
        self.history.push(trimmed.to_string());
        if self.history.len() > HISTORY_MAX {
            let drop = self.history.len() - HISTORY_MAX;
            self.history.drain(0..drop);
        }
        self.history_index = None;
    }

    fn show_history_entry(&mut self, index: usize) {
        self.text = self.history[index].clone();
        self.cursor = self.text.len();
        self.history_index = Some(index);
        self.view_start = 0;
    }

    pub fn history_prev(&mut self) -> bool {
        if self.history.is_empty() {
            return false;
        }
        match self.history_index {
            None => {
                self.draft = self.text.clone();
                let idx = self.history.len() - 1;
                self.show_history_entry(idx);
                true
            }
            Some(0) => false,
            Some(idx) => {
                self.show_history_entry(idx - 1);
                true
            }
        }
    }

    pub fn history_next(&mut self) -> bool {
        match self.history_index {
            None => false,
            Some(idx) if idx + 1 < self.history.len() => {
                self.show_history_entry(idx + 1);
                true
            }
            Some(_) => {
                self.text = std::mem::take(&mut self.draft);
                self.cursor = self.text.len();
                self.history_index = None;
                true
            }
        }
    }
}

/// Lê o histórico gravado em arquivo (uma entrada por linha; `\n` e `\\`
/// escapados).
pub fn load_history(path: &Path) -> Vec<String> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    content
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(unescape_history_line)
        .collect()
}

pub fn unescape_history_line(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    sanitize_terminal(&out)
}

pub fn escape_history_line(entry: &str) -> String {
    let mut out = String::with_capacity(entry.len());
    for c in entry.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => {}
            _ => out.push(c),
        }
    }
    out
}

/// Grava o histórico (últimas 1000 entradas), criando o diretório se preciso.
pub fn save_history(path: &Path, entries: &[String]) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)?;
    }
    let start = entries.len().saturating_sub(HISTORY_MAX);
    let mut out = String::new();
    for entry in &entries[start..] {
        if entry.trim().is_empty() {
            continue;
        }
        out.push_str(&escape_history_line(entry));
        out.push('\n');
    }
    std::fs::write(path, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_of(input: &InputState) -> String {
        input.text().to_string()
    }

    #[test]
    fn insercao_e_remocao_com_acentos_e_emoji() {
        let mut i = InputState::new();
        i.insert_str("ação 🦜");
        assert_eq!(text_of(&i), "ação 🦜");
        assert_eq!(i.cursor(), "ação 🦜".len());
        assert!(i.backspace());
        assert_eq!(text_of(&i), "ação ");
        i.move_left();
        i.move_left();
        i.insert_char('X');
        assert_eq!(text_of(&i), "açãXo ");
        assert!(i.delete());
        assert_eq!(text_of(&i), "açãX ");
        // Caracteres de controle não entram; newline entra.
        i.insert_char('\x1b');
        i.insert_char('\n');
        assert_eq!(text_of(&i), "açãX\n ");
    }

    #[test]
    fn movimentacao_por_palavras_e_linhas() {
        let mut i = InputState::new();
        i.set_text("um dois três");
        assert!(i.move_word_left());
        assert_eq!(i.cursor(), "um dois ".len());
        assert!(i.move_word_left());
        assert_eq!(i.cursor(), "um ".len());
        assert!(i.move_word_left());
        assert_eq!(i.cursor(), 0);
        assert!(!i.move_word_left());
        i.move_line_start();
        assert_eq!(i.cursor(), 0);
        i.move_line_end();
        assert_eq!(i.cursor(), i.text().len());
        i.move_word_right();
        assert_eq!(i.cursor(), i.text().len());
        let mut multi = InputState::new();
        multi.set_text("linha um\nlinha dois");
        multi.move_line_start();
        multi.move_up(40);
        assert_eq!(multi.cursor(), 0);
        multi.move_down(40);
        assert_eq!(multi.cursor(), "linha um\n".len());
    }

    #[test]
    fn kill_apaga_ate_o_limite_da_linha() {
        let mut i = InputState::new();
        i.set_text("abc def\nghi jkl");
        i.move_word_left();
        i.kill_to_line_start();
        assert_eq!(text_of(&i), "abc def\njkl");
        i.set_text("abc def ghi");
        i.move_line_start();
        i.move_word_right();
        i.kill_to_line_end();
        assert_eq!(text_of(&i), "abc");
        i.set_text("um dois três");
        i.kill_word_before();
        assert_eq!(text_of(&i), "um dois ");
    }

    #[test]
    fn layout_quebra_linhas_e_mapeia_cursor() {
        let mut i = InputState::new();
        i.set_text("abcdefghij");
        let layout = i.layout(4);
        assert_eq!(layout.rows.len(), 3);
        assert_eq!(layout.rows[0].text, "abcd");
        assert!(!layout.rows[0].ends_line);
        assert_eq!(layout.rows[2].text, "ij");
        assert_eq!((layout.cursor_row, layout.cursor_col), (2, 2));

        let mut multi = InputState::new();
        multi.set_text("abc\ndefgh\n");
        let layout = multi.layout(10);
        assert_eq!(layout.rows.len(), 3);
        assert_eq!(layout.rows[1].text, "defgh");
        // O cursor após o último '\n' fica na linha vazia do fim.
        assert_eq!((layout.cursor_row, layout.cursor_col), (2, 0));
    }

    #[test]
    fn setas_sobem_e_descem_entre_linhas_visuais() {
        let mut i = InputState::new();
        i.set_text("abcdefghij");
        assert!(i.move_up(4));
        assert_eq!(i.cursor(), 6); // fim da linha "cd" (coluna 2)
        assert!(i.move_up(4));
        assert_eq!(i.cursor(), 2);
        assert!(!i.move_up(4));
        assert!(i.move_down(4));
        assert_eq!(i.cursor(), 6);
        assert!(i.move_down(4));
        assert_eq!(i.cursor(), 10);
        assert!(!i.move_down(4));
    }

    #[test]
    fn historico_navega_e_restaura_rascunho() {
        let mut i = InputState::new();
        i.push_history("primeiro");
        i.push_history("segundo");
        i.push_history("segundo"); // duplicado consecutivo é ignorado
        i.push_history("  "); // vazio é ignorado
        assert_eq!(
            i.history(),
            &["primeiro".to_string(), "segundo".to_string()]
        );
        i.set_text("rascunho");
        assert!(i.history_prev());
        assert_eq!(text_of(&i), "segundo");
        assert!(i.history_prev());
        assert_eq!(text_of(&i), "primeiro");
        assert!(!i.history_prev());
        assert!(i.history_next());
        assert_eq!(text_of(&i), "segundo");
        assert!(i.history_next());
        assert_eq!(text_of(&i), "rascunho");
        assert!(!i.history_next());
    }

    #[test]
    fn arquivo_de_historico_ida_e_volta() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sub/history.txt");
        let entries = vec![
            "linha simples".to_string(),
            "com\nquebra".to_string(),
            "com \\ barra".to_string(),
        ];
        save_history(&path, &entries).unwrap();
        let loaded = load_history(&path);
        assert_eq!(loaded, entries);
        assert!(load_history(&dir.path().join("nao_existe")).is_empty());
    }
}
