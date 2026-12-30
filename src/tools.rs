//! Ferramentas locais do agente: read, write, edit, list/glob, grep e shell.

use std::ffi::OsString;
use std::fmt::Write as _;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
#[cfg(windows)]
use std::sync::OnceLock;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use glob::{MatchOptions, Pattern};
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{Value, json};

use crate::sanitize::sanitize_terminal;

const MAX_READ_LINES_DEFAULT: usize = 2000;
const MAX_READ_LINES_HARD: usize = 5000;
const MAX_LIST_ENTRIES: usize = 500;
const MAX_GREP_MATCHES: usize = 200;
const MAX_OUTPUT_CHARS: usize = 60_000;
const MAX_GREP_FILE_BYTES: u64 = 2_000_000;
const MAX_READ_FILE_BYTES: u64 = 2_000_000;
const MAX_EDIT_FILE_BYTES: u64 = 2_000_000;
const MAX_WRITE_FILE_BYTES: u64 = 2_000_000;
const MAX_SHELL_TIMEOUT_SECS: u64 = 600;
/// Limites da prévia de confirmação; o que for omitido é avisado explicitamente.
const PREVIEW_MAX_LINES: usize = 40;
const PREVIEW_MAX_LINE_CHARS: usize = 200;
const PREVIEW_EXISTING_LINES: usize = 8;
const PREVIEW_EDIT_CONTEXT: usize = 2;

#[derive(Debug, Clone)]
pub struct ToolContext {
    pub cwd: PathBuf,
    pub shell_timeout: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutcome {
    pub content: String,
    pub success: bool,
}

impl ToolOutcome {
    pub fn ok(content: impl Into<String>) -> Self {
        Self {
            content: content.into(),
            success: true,
        }
    }

    pub fn err(content: impl Into<String>) -> Self {
        Self {
            content: content.into(),
            success: false,
        }
    }
}

/// Ferramentas que alteram arquivos ou executam comandos e precisam de confirmação.
pub fn is_mutating_tool(name: &str) -> bool {
    matches!(name, "write" | "edit" | "shell")
}

/// Definições das ferramentas no formato da Responses API (function tools).
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "name": "read",
            "description": "Lê um arquivo de texto do projeto e devolve as linhas numeradas. Use offset e limit para arquivos grandes.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Caminho do arquivo, relativo ao diretório de trabalho ou absoluto."},
                    "offset": {"type": "integer", "description": "Linha inicial, começando em 1 (padrão: 1)."},
                    "limit": {"type": "integer", "description": "Número máximo de linhas a retornar (padrão: 2000)."}
                },
                "required": ["path"]
            }
        }),
        json!({
            "type": "function",
            "name": "write",
            "description": "Cria ou sobrescreve um arquivo com o conteúdo informado (cria os diretórios necessários). Para alterações pequenas em arquivos existentes, prefira edit.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Caminho do arquivo, relativo ao diretório de trabalho ou absoluto."},
                    "content": {"type": "string", "description": "Conteúdo completo a gravar no arquivo."}
                },
                "required": ["path", "content"]
            }
        }),
        json!({
            "type": "function",
            "name": "edit",
            "description": "Edita um arquivo existente substituindo um trecho exato (old_string) por outro (new_string). O trecho deve ser único, a não ser que replace_all seja true.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Caminho do arquivo, relativo ao diretório de trabalho ou absoluto."},
                    "old_string": {"type": "string", "description": "Texto exato a ser substituído, incluindo espaços e quebras de linha."},
                    "new_string": {"type": "string", "description": "Texto que entra no lugar de old_string."},
                    "replace_all": {"type": "boolean", "description": "Se true, substitui todas as ocorrências de old_string (padrão: false)."}
                },
                "required": ["path", "old_string", "new_string"]
            }
        }),
        json!({
            "type": "function",
            "name": "list",
            "description": "Lista o conteúdo de um diretório ou encontra arquivos por padrão glob (ex.: \"**/*.rs\").",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Diretório base (padrão: diretório de trabalho atual)."},
                    "pattern": {"type": "string", "description": "Padrão glob relativo a path, por exemplo \"src/**/*.rs\" ou \"*.md\". Se omitido, lista as entradas do diretório."}
                }
            }
        }),
        json!({
            "type": "function",
            "name": "grep",
            "description": "Busca expressões regulares no conteúdo dos arquivos do projeto, respeitando .gitignore, e devolve as linhas encontradas no formato caminho:linha: texto.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "Expressão regular a procurar em cada linha."},
                    "path": {"type": "string", "description": "Arquivo ou diretório onde buscar (padrão: diretório de trabalho atual)."},
                    "glob": {"type": "string", "description": "Filtro glob para os arquivos, por exemplo \"*.rs\" ou \"src/**/*.ts\"."},
                    "ignore_case": {"type": "boolean", "description": "Se true, ignora maiúsculas e minúsculas (padrão: false)."},
                    "literal": {"type": "boolean", "description": "Se true, trata o padrão como texto literal em vez de expressão regular (padrão: false)."}
                },
                "required": ["pattern"]
            }
        }),
        json!({
            "type": "function",
            "name": "shell",
            "description": "Executa um comando no shell do sistema (PowerShell no Windows, sh no Linux/macOS) dentro do diretório de trabalho e devolve a saída e o código de saída. Comandos interativos não são suportados.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Comando a executar."},
                    "timeout_secs": {"type": "integer", "description": "Tempo máximo de execução em segundos (padrão: configuração do ninho, 120 s; máximo 600)."}
                },
                "required": ["command"]
            }
        }),
    ]
}

/// Resolve um caminho relativo ao diretório de trabalho e normaliza `.` e `..`.
pub fn resolve_path(cwd: &Path, raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    let raw_path = if trimmed.is_empty() {
        Path::new(".")
    } else {
        Path::new(trimmed)
    };
    let joined = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        cwd.join(raw_path)
    };
    let mut out = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !out.has_root() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Caminho relativo ao diretório de trabalho, com barras normais. O próprio
/// diretório de trabalho aparece como `"."`.
pub fn display_path(cwd: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(cwd).unwrap_or(path);
    let shown = rel.to_string_lossy().replace('\\', "/");
    if shown.is_empty() {
        ".".to_string()
    } else {
        shown
    }
}

/// Canonicaliza o caminho resolvendo links simbólicos e junções. Se o caminho
/// ainda não existe, canonicaliza o ancestral existente mais próximo e
/// reanexa o restante.
fn canonicalize_lenient(path: &Path) -> PathBuf {
    let mut suffix: Vec<OsString> = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Ok(canonical) = fs::canonicalize(&current) {
            let mut out = canonical;
            for part in suffix.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match current.file_name() {
            Some(name) => {
                suffix.push(name.to_os_string());
                match current.parent() {
                    Some(parent) if parent != current => current = parent.to_path_buf(),
                    _ => break,
                }
            }
            None => break,
        }
    }
    path.to_path_buf()
}

/// `true` quando o caminho resolvido fica dentro de `root` (já resolvido),
/// considerando links simbólicos e junções.
fn is_within_root(root: &Path, path: &Path) -> bool {
    let canonical_root = canonicalize_lenient(root);
    let canonical_path = canonicalize_lenient(path);
    canonical_path.starts_with(&canonical_root)
}

/// `true` quando o caminho resolvido fica dentro do diretório de trabalho,
/// considerando `..`, caminhos absolutos, links simbólicos e junções.
pub fn is_within_cwd(cwd: &Path, resolved: &Path) -> bool {
    is_within_root(cwd, resolved)
}

fn raw_tool_path(args: &Value) -> String {
    args.get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(".")
        .to_string()
}

/// Lista os caminhos que uma chamada de ferramenta de arquivo acessaria fora
/// do diretório de trabalho. O agente usa isso para exigir confirmação.
pub fn outside_cwd_paths(name: &str, args: &Value, cwd: &Path) -> Vec<String> {
    if !matches!(name, "read" | "write" | "edit" | "list" | "grep") {
        return Vec::new();
    }
    let raw = raw_tool_path(args);
    let resolved = resolve_path(cwd, &raw);
    if is_within_cwd(cwd, &resolved) {
        return Vec::new();
    }
    vec![raw]
}

/// Lê o arquivo somente se ele couber em `max_bytes`. Acima do limite devolve
/// `Ok(None)` sem carregar o conteúdo na memória.
fn read_within_limit(path: &Path, max_bytes: u64) -> std::io::Result<Option<Vec<u8>>> {
    let file = fs::File::open(path)?;
    if file.metadata()?.len() > max_bytes {
        return Ok(None);
    }
    let mut buf = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)?;
    if buf.len() as u64 > max_bytes {
        return Ok(None);
    }
    Ok(Some(buf))
}

fn arg_str(args: &Value, key: &str) -> Result<String, ToolOutcome> {
    match args.get(key).and_then(Value::as_str) {
        Some(s) => Ok(s.to_string()),
        None => Err(ToolOutcome::err(format!(
            "Argumento obrigatório ausente ou inválido: \"{key}\" deve ser uma string."
        ))),
    }
}

fn arg_opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(|s| s.to_string())
        .filter(|s| !s.trim().is_empty())
}

fn arg_opt_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(|v| v.as_u64())
}

fn arg_opt_bool(args: &Value, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn truncate_middle(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    let head_len = max_chars * 2 / 3;
    let tail_len = max_chars - head_len;
    let head: String = s.chars().take(head_len).collect();
    let tail: String = s.chars().skip(count - tail_len).collect();
    format!("{head}\n… (saída truncada: {count} caracteres no total) …\n{tail}")
}

fn truncate_line(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let head: String = s.chars().take(max_chars).collect();
        format!("{head}…")
    }
}

/// Executa uma ferramenta pelo nome com os argumentos JSON vindos do modelo.
pub fn execute_tool(name: &str, args: &Value, ctx: &ToolContext) -> ToolOutcome {
    if !args.is_object() && !args.is_null() {
        return ToolOutcome::err(format!("Argumentos de {name} devem ser um objeto JSON."));
    }
    let args = if args.is_null() { &json!({}) } else { args };
    match name {
        "read" => tool_read(args, ctx),
        "write" => tool_write(args, ctx),
        "edit" => tool_edit(args, ctx),
        "list" => tool_list(args, ctx),
        "grep" => tool_grep(args, ctx),
        "shell" => tool_shell(args, ctx),
        other => ToolOutcome::err(format!("Ferramenta desconhecida: \"{other}\".")),
    }
}

fn tool_read(args: &Value, ctx: &ToolContext) -> ToolOutcome {
    let raw_path = match arg_str(args, "path") {
        Ok(p) => p,
        Err(e) => return e,
    };
    let path = resolve_path(&ctx.cwd, &raw_path);
    let shown = display_path(&ctx.cwd, &path);
    if path.is_dir() {
        return ToolOutcome::err(format!(
            "{shown} é um diretório; use a ferramenta list para ver seu conteúdo."
        ));
    }
    let bytes = match read_within_limit(&path, MAX_READ_FILE_BYTES) {
        Ok(Some(b)) => b,
        Ok(None) => {
            let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            return ToolOutcome::err(format!(
                "{shown} é grande demais para read ({size} bytes; limite de {MAX_READ_FILE_BYTES} bytes). \
                 Use grep ou a ferramenta shell para inspecionar partes do arquivo."
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ToolOutcome::err(format!("Arquivo não encontrado: {shown}"));
        }
        Err(e) => return ToolOutcome::err(format!("Não foi possível ler {shown}: {e}")),
    };
    if bytes.contains(&0) {
        return ToolOutcome::err(format!(
            "{shown} parece ser um arquivo binário ({} bytes) e não pode ser lido como texto.",
            bytes.len()
        ));
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    if total == 0 {
        return ToolOutcome::ok(format!("{shown} está vazio (0 linhas)."));
    }
    let offset = arg_opt_u64(args, "offset").unwrap_or(1).max(1) as usize;
    let limit = arg_opt_u64(args, "limit")
        .map(|v| v as usize)
        .filter(|v| *v > 0)
        .unwrap_or(MAX_READ_LINES_DEFAULT)
        .min(MAX_READ_LINES_HARD);
    if offset > total {
        return ToolOutcome::ok(format!(
            "offset {offset} está além do fim de {shown}, que tem {total} linhas."
        ));
    }
    let start = offset - 1;
    let end = (start + limit).min(total);
    let mut out = String::new();
    for (i, line) in lines[start..end].iter().enumerate() {
        let line_no = start + i + 1;
        let clean = line.trim_end_matches('\r');
        let _ = writeln!(out, "{line_no:>6}| {clean}");
    }
    if end < total {
        let _ = write!(
            out,
            "[mostrando linhas {}-{} de {}; use offset={} para continuar]",
            start + 1,
            end,
            total,
            end + 1
        );
    }
    ToolOutcome::ok(out.trim_end().to_string())
}

fn tool_write(args: &Value, ctx: &ToolContext) -> ToolOutcome {
    let raw_path = match arg_str(args, "path") {
        Ok(p) => p,
        Err(e) => return e,
    };
    let content = match args.get("content").and_then(Value::as_str) {
        Some(c) => c,
        None => {
            return ToolOutcome::err(
                "Argumento obrigatório ausente ou inválido: \"content\" deve ser uma string.",
            );
        }
    };
    let path = resolve_path(&ctx.cwd, &raw_path);
    let shown = display_path(&ctx.cwd, &path);
    if path.is_dir() {
        return ToolOutcome::err(format!(
            "{shown} é um diretório; informe o caminho de um arquivo."
        ));
    }
    if content.len() as u64 > MAX_WRITE_FILE_BYTES {
        return ToolOutcome::err(format!(
            "Conteúdo grande demais para write ({} bytes; limite de {MAX_WRITE_FILE_BYTES} bytes).",
            content.len()
        ));
    }
    match fs::metadata(&path) {
        Ok(meta) => {
            if meta.len() > MAX_WRITE_FILE_BYTES {
                return ToolOutcome::err(format!(
                    "{shown} já existe e é grande demais para write ({} bytes; limite de {MAX_WRITE_FILE_BYTES} bytes). \
                     Arquivos acima desse limite não podem ser sobrescritos nem editados pelo ninho; \
                     reduza ou trunque o arquivo fora dele (ou use shell conscientemente).",
                    meta.len()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return ToolOutcome::err(format!("Não foi possível verificar {shown}: {e}")),
    }
    let existed = path.exists();
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
        && let Err(e) = fs::create_dir_all(parent)
    {
        return ToolOutcome::err(format!(
            "Não foi possível criar o diretório de {shown}: {e}"
        ));
    }
    if let Err(e) = fs::write(&path, content.as_bytes()) {
        return ToolOutcome::err(format!("Não foi possível escrever {shown}: {e}"));
    }
    let lines = content.lines().count();
    let verb = if existed {
        "Arquivo sobrescrito"
    } else {
        "Arquivo criado"
    };
    ToolOutcome::ok(format!(
        "{verb}: {shown} ({} bytes, {lines} linhas).",
        content.len()
    ))
}

fn tool_edit(args: &Value, ctx: &ToolContext) -> ToolOutcome {
    let raw_path = match arg_str(args, "path") {
        Ok(p) => p,
        Err(e) => return e,
    };
    let old_string = match arg_str(args, "old_string") {
        Ok(s) => s,
        Err(e) => return e,
    };
    let new_string = match args.get("new_string").and_then(Value::as_str) {
        Some(s) => s.to_string(),
        None => {
            return ToolOutcome::err(
                "Argumento obrigatório ausente ou inválido: \"new_string\" deve ser uma string.",
            );
        }
    };
    let replace_all = arg_opt_bool(args, "replace_all");
    let path = resolve_path(&ctx.cwd, &raw_path);
    let shown = display_path(&ctx.cwd, &path);
    if old_string.is_empty() {
        return ToolOutcome::err("old_string não pode ser vazio.");
    }
    if old_string == new_string {
        return ToolOutcome::err("old_string e new_string são iguais; nada a alterar.");
    }
    if path.is_dir() {
        return ToolOutcome::err(format!(
            "{shown} é um diretório; informe o caminho de um arquivo."
        ));
    }
    let bytes = match read_within_limit(&path, MAX_EDIT_FILE_BYTES) {
        Ok(Some(b)) => b,
        Ok(None) => {
            let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            return ToolOutcome::err(format!(
                "{shown} é grande demais para edit ({size} bytes; limite de {MAX_EDIT_FILE_BYTES} bytes)."
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ToolOutcome::err(format!("Arquivo não encontrado: {shown}"));
        }
        Err(e) => return ToolOutcome::err(format!("Não foi possível ler {shown}: {e}")),
    };
    if bytes.contains(&0) {
        return ToolOutcome::err(format!("{shown} parece ser um arquivo binário."));
    }
    // Nunca reescreve o arquivo com perdas: se não for UTF-8 válido, recusa.
    let original = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => {
            return ToolOutcome::err(format!(
                "{shown} não está em UTF-8 válido e não pode ser editado por edit sem risco de \
                 corromper o conteúdo. Use write para reescrevê-lo por completo ou converta o arquivo antes."
            ));
        }
    };
    let crlf = original.contains("\r\n");
    // Compara e substitui com quebras LF; na gravação, restaura o CRLF do arquivo.
    let content = if crlf {
        original.replace("\r\n", "\n")
    } else {
        original
    };
    let old = old_string.replace("\r\n", "\n");
    let new = new_string.replace("\r\n", "\n");
    let count = content.matches(old.as_str()).count();
    if count == 0 {
        return ToolOutcome::err(format!(
            "Trecho não encontrado em {shown}. Confira o texto exato de old_string (inclusive espaços e quebras de linha) lendo o arquivo novamente."
        ));
    }
    if count > 1 && !replace_all {
        return ToolOutcome::err(format!(
            "O trecho de old_string aparece {count} vezes em {shown}. Inclua mais contexto para que fique único ou use replace_all=true."
        ));
    }
    let updated = if replace_all {
        content.replace(old.as_str(), new.as_str())
    } else {
        content.replacen(old.as_str(), new.as_str(), 1)
    };
    let updated = if crlf {
        updated.replace('\n', "\r\n")
    } else {
        updated
    };
    if updated.len() as u64 > MAX_EDIT_FILE_BYTES {
        return ToolOutcome::err(format!(
            "A edição deixaria {shown} com {} bytes, acima do limite de {MAX_EDIT_FILE_BYTES} bytes; \
             o arquivo não foi alterado.",
            updated.len()
        ));
    }
    if let Err(e) = fs::write(&path, updated.as_bytes()) {
        return ToolOutcome::err(format!("Não foi possível escrever {shown}: {e}"));
    }
    let substituted = if replace_all { count } else { 1 };
    ToolOutcome::ok(format!(
        "Arquivo editado: {shown} ({substituted} substituição(ões))."
    ))
}

fn tool_list(args: &Value, ctx: &ToolContext) -> ToolOutcome {
    let raw_path = arg_opt_str(args, "path").unwrap_or_else(|| ".".to_string());
    let base = resolve_path(&ctx.cwd, &raw_path);
    if !base.exists() {
        return ToolOutcome::err(format!(
            "Diretório não encontrado: {}",
            display_path(&ctx.cwd, &base)
        ));
    }
    if let Some(pattern) = arg_opt_str(args, "pattern") {
        let pattern_path = Path::new(&pattern);
        if pattern_path.is_absolute()
            || pattern_path.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return ToolOutcome::err(format!(
                "Padrão glob inválido \"{pattern}\": use um padrão relativo ao diretório consultado, sem \"..\" nem caminho absoluto."
            ));
        }
        let base_str = base.to_string_lossy().replace('\\', "/");
        let full = format!(
            "{}/{}",
            base_str.trim_end_matches('/'),
            pattern.trim_start_matches('/')
        );
        let entries = match glob::glob(&full) {
            Ok(paths) => paths,
            Err(e) => return ToolOutcome::err(format!("Padrão glob inválido \"{pattern}\": {e}")),
        };
        let mut found: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            // Não segue links para fora do diretório consultado.
            if entry.is_file() && is_within_root(&base, &entry) {
                found.push(display_path(&ctx.cwd, &entry));
            }
        }
        found.sort();
        found.dedup();
        if found.is_empty() {
            return ToolOutcome::ok(format!(
                "Nenhum arquivo encontrado para o padrão \"{pattern}\"."
            ));
        }
        let total = found.len();
        let mut out = found
            .into_iter()
            .take(MAX_LIST_ENTRIES)
            .collect::<Vec<_>>()
            .join("\n");
        if total > MAX_LIST_ENTRIES {
            out.push_str(&format!(
                "\n… e mais {} arquivos (limite de {MAX_LIST_ENTRIES} entradas).",
                total - MAX_LIST_ENTRIES
            ));
        }
        return ToolOutcome::ok(out);
    }
    if base.is_file() {
        return ToolOutcome::ok(display_path(&ctx.cwd, &base));
    }
    let mut entries: Vec<(bool, String)> = Vec::new();
    let read_dir = match fs::read_dir(&base) {
        Ok(rd) => rd,
        Err(e) => {
            return ToolOutcome::err(format!(
                "Não foi possível listar {}: {e}",
                display_path(&ctx.cwd, &base)
            ));
        }
    };
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        entries.push((is_dir, if is_dir { format!("{name}/") } else { name }));
    }
    entries.sort_by_key(|entry| entry.1.to_lowercase());
    if entries.is_empty() {
        return ToolOutcome::ok(format!(
            "Diretório vazio: {}",
            display_path(&ctx.cwd, &base)
        ));
    }
    let total = entries.len();
    let mut out = entries
        .into_iter()
        .take(MAX_LIST_ENTRIES)
        .map(|(_, name)| name)
        .collect::<Vec<_>>()
        .join("\n");
    if total > MAX_LIST_ENTRIES {
        out.push_str(&format!(
            "\n… e mais {} entradas (limite de {MAX_LIST_ENTRIES}).",
            total - MAX_LIST_ENTRIES
        ));
    }
    ToolOutcome::ok(out)
}

fn tool_grep(args: &Value, ctx: &ToolContext) -> ToolOutcome {
    let pattern = match arg_str(args, "pattern") {
        Ok(p) => p,
        Err(e) => return e,
    };
    if pattern.is_empty() {
        return ToolOutcome::err("pattern não pode ser vazio.");
    }
    let literal = arg_opt_bool(args, "literal");
    let ignore_case = arg_opt_bool(args, "ignore_case");
    let regex_src = if literal {
        regex::escape(&pattern)
    } else {
        pattern.clone()
    };
    let regex = match RegexBuilder::new(&regex_src)
        .case_insensitive(ignore_case)
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            return ToolOutcome::err(format!("Expressão regular inválida \"{pattern}\": {e}"));
        }
    };
    let glob_filter = match arg_opt_str(args, "glob") {
        Some(g) => match Pattern::new(&g) {
            Ok(p) => Some(p),
            Err(e) => return ToolOutcome::err(format!("Padrão glob inválido \"{g}\": {e}")),
        },
        None => None,
    };
    let raw_root = arg_opt_str(args, "path").unwrap_or_else(|| ".".to_string());
    let root = resolve_path(&ctx.cwd, &raw_root);
    if !root.exists() {
        return ToolOutcome::err(format!(
            "Caminho não encontrado: {}",
            display_path(&ctx.cwd, &root)
        ));
    }

    let match_opts = MatchOptions {
        case_sensitive: false,
        require_literal_separator: false,
        require_literal_leading_dot: false,
    };
    let mut files: Vec<PathBuf> = Vec::new();
    if root.is_file() {
        files.push(root.clone());
    } else {
        // `require_git(false)`: o .gitignore vale mesmo fora de um repositório git.
        let walker = WalkBuilder::new(&root).require_git(false).build();
        for entry in walker.flatten() {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false)
                && is_within_root(&root, entry.path())
            {
                files.push(entry.path().to_path_buf());
            }
        }
    }

    let mut lines_out: Vec<String> = Vec::new();
    let mut truncated = false;
    'outer: for file in files {
        if let Some(filter) = &glob_filter {
            let name = file
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let rel = display_path(&ctx.cwd, &file);
            if !filter.matches_with(&name, match_opts) && !filter.matches_with(&rel, match_opts) {
                continue;
            }
        }
        let meta = match fs::metadata(&file) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.len() > MAX_GREP_FILE_BYTES {
            continue;
        }
        let bytes = match fs::read(&file) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let shown = display_path(&ctx.cwd, &file);
        for (idx, line) in text.lines().enumerate() {
            let clean = line.trim_end_matches('\r');
            if regex.is_match(clean) {
                lines_out.push(format!(
                    "{shown}:{}: {}",
                    idx + 1,
                    truncate_line(clean, 400)
                ));
                if lines_out.len() >= MAX_GREP_MATCHES {
                    truncated = true;
                    break 'outer;
                }
            }
        }
    }
    if lines_out.is_empty() {
        return ToolOutcome::ok(format!("Nenhuma ocorrência de \"{pattern}\"."));
    }
    let mut out = lines_out.join("\n");
    if truncated {
        out.push_str(&format!(
            "\n… (limite de {MAX_GREP_MATCHES} ocorrências atingido; refine a busca)"
        ));
    }
    ToolOutcome::ok(out)
}

#[cfg(windows)]
fn find_in_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

#[cfg(windows)]
fn powershell_exe() -> &'static str {
    static SHELL: OnceLock<&'static str> = OnceLock::new();
    SHELL.get_or_init(|| {
        if find_in_path("pwsh.exe").is_some() {
            "pwsh"
        } else {
            "powershell"
        }
    })
}

#[cfg(windows)]
fn build_shell_command(command: &str) -> Command {
    let exe = powershell_exe();
    let mut cmd = Command::new(exe);
    cmd.arg("-NoLogo")
        .arg("-NoProfile")
        .arg("-NonInteractive")
        .arg("-Command");
    if exe == "powershell" {
        // Windows PowerShell 5.1 usa a página de código do console por padrão.
        cmd.arg(format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; {command}"
        ));
    } else {
        cmd.arg(command);
    }
    scrub_secret_env(&mut cmd);
    cmd
}

#[cfg(not(windows))]
fn build_shell_command(command: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.arg("-c").arg(command);
    scrub_secret_env(&mut cmd);
    cmd
}

/// Nome de variável que nunca deve chegar aos comandos executados pelo shell.
fn is_secret_env_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper == "MARITACA_API_KEY" || upper.starts_with("NINHO_")
}

/// Remove do processo filho a chave da API e as variáveis `NINHO_*`.
fn scrub_secret_env(cmd: &mut Command) {
    let names: Vec<OsString> = std::env::vars_os()
        .map(|(k, _)| k)
        .filter(|k| is_secret_env_name(&k.to_string_lossy()))
        .collect();
    for name in names {
        cmd.env_remove(name);
    }
    // Garante a remoção mesmo que a variável não esteja no ambiente atual.
    cmd.env_remove("MARITACA_API_KEY");
}

struct RawShellOutput {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    exit_code: Option<i32>,
    timed_out: bool,
}

#[cfg(windows)]
fn kill_process_tree(child: &mut std::process::Child) {
    let pid = child.id().to_string();
    // O shell gera descendentes (cmdlets, compiladores); taskkill /T encerra a árvore.
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &pid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
}

#[cfg(unix)]
fn kill_process_tree(child: &mut std::process::Child) {
    let pid = child.id() as i32;
    // O filho é líder do próprio grupo (process_group(0)); o pid negativo
    // atinge o processo e todos os descendentes do grupo.
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
    let _ = child.kill();
}

fn run_shell_raw(command: &str, cwd: &Path, timeout: Duration) -> Result<RawShellOutput, String> {
    let mut cmd = build_shell_command(command);
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("não foi possível iniciar o shell: {e}"))?;

    let (tx_out, rx_out) = mpsc::channel::<Vec<u8>>();
    let (tx_err, rx_err) = mpsc::channel::<Vec<u8>>();
    if let Some(mut stdout) = child.stdout.take() {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout.read_to_end(&mut buf);
            let _ = tx_out.send(buf);
        });
    }
    if let Some(mut stderr) = child.stderr.take() {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.read_to_end(&mut buf);
            let _ = tx_err.send(buf);
        });
    }

    let start = Instant::now();
    let mut timed_out = false;
    let mut exit_code = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    timed_out = true;
                    kill_process_tree(&mut child);
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                kill_process_tree(&mut child);
                return Err(format!("erro ao aguardar o comando: {e}"));
            }
        }
    }
    let collect =
        |rx: mpsc::Receiver<Vec<u8>>| rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    let stdout = collect(rx_out);
    let stderr = collect(rx_err);
    Ok(RawShellOutput {
        stdout,
        stderr,
        exit_code,
        timed_out,
    })
}

fn tool_shell(args: &Value, ctx: &ToolContext) -> ToolOutcome {
    let command = match arg_str(args, "command") {
        Ok(c) => c,
        Err(e) => return e,
    };
    if command.trim().is_empty() {
        return ToolOutcome::err("O comando não pode ser vazio.");
    }
    let timeout_secs = arg_opt_u64(args, "timeout_secs")
        .map(|v| v.clamp(1, MAX_SHELL_TIMEOUT_SECS))
        .unwrap_or_else(|| ctx.shell_timeout.as_secs().clamp(1, MAX_SHELL_TIMEOUT_SECS));
    let raw = match run_shell_raw(&command, &ctx.cwd, Duration::from_secs(timeout_secs)) {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(e),
    };
    let stdout = String::from_utf8_lossy(&raw.stdout);
    let stderr = String::from_utf8_lossy(&raw.stderr);
    let mut body = String::new();
    let out_trimmed = stdout.trim_end();
    let err_trimmed = stderr.trim_end();
    if !out_trimmed.is_empty() {
        body.push_str(out_trimmed);
    }
    if !err_trimmed.is_empty() {
        if !body.is_empty() {
            body.push_str("\n--- stderr ---\n");
        }
        body.push_str(err_trimmed);
    }
    if body.is_empty() {
        body.push_str("(sem saída)");
    }
    let mut out = truncate_middle(&body, MAX_OUTPUT_CHARS);
    if raw.timed_out {
        out.push_str(&format!(
            "\n[tempo esgotado após {timeout_secs} s; comando interrompido]"
        ));
    } else if let Some(code) = raw.exit_code {
        out.push_str(&format!("\n[código de saída: {code}]"));
    } else {
        out.push_str("\n[processo terminado sem código de saída]");
    }
    let success = !raw.timed_out && raw.exit_code == Some(0);
    ToolOutcome {
        content: out,
        success,
    }
}

/// Resumo curto da chamada para exibir no terminal. Caminhos dentro do diretório
/// de trabalho aparecem relativos.
pub fn describe_call(name: &str, args: &Value, cwd: &Path) -> String {
    let s = |k: &str| {
        args.get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let shown = |raw: &str| {
        if raw.trim().is_empty() {
            String::new()
        } else {
            display_path(cwd, &resolve_path(cwd, raw))
        }
    };
    match name {
        "read" => format!("read {}", shown(&s("path"))),
        "write" => format!("write {}", shown(&s("path"))),
        "edit" => format!("edit {}", shown(&s("path"))),
        "list" => {
            let raw_path = s("path");
            let path = if raw_path.trim().is_empty() {
                ".".to_string()
            } else {
                shown(&raw_path)
            };
            let pattern = s("pattern");
            if pattern.is_empty() {
                format!("list {path}")
            } else {
                format!("list {path} {pattern}")
            }
        }
        "grep" => {
            let raw_path = s("path");
            let pattern = s("pattern");
            if raw_path.trim().is_empty() || raw_path == "." {
                format!("grep \"{}\"", truncate_line(&pattern, 60))
            } else {
                format!(
                    "grep \"{}\" em {}",
                    truncate_line(&pattern, 60),
                    shown(&raw_path)
                )
            }
        }
        "shell" => {
            let first = s("command").lines().next().unwrap_or("").trim().to_string();
            format!("shell {}", truncate_line(&first, 80))
        }
        _ => format!("{name} {}", truncate_line(&args.to_string(), 80)),
    }
}

/// O que a interface precisa saber de uma chamada de ferramenta para exibi-la
/// de forma estruturada (ex.: `● Editar(src/main.rs)` com diff das mudanças).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCallInfo {
    /// Nome interno da ferramenta (`read`, `edit`, `shell`, ...).
    pub name: String,
    /// Descrição textual usada no modo texto e na confirmação.
    pub description: String,
    /// Argumento curto mostrado entre parênteses no cabeçalho.
    pub arg: String,
    /// Mudança proposta por `edit`, para mostrar diff colorido.
    pub change: Option<FileChange>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileChange {
    pub path: String,
    pub old: String,
    pub new: String,
}

/// Monta a visão estruturada de uma chamada de ferramenta.
pub fn tool_call_info(name: &str, args: &Value, cwd: &Path, description: &str) -> ToolCallInfo {
    let s = |k: &str| {
        args.get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let shown = |raw: &str| {
        if raw.trim().is_empty() {
            "(caminho vazio)".to_string()
        } else {
            display_path(cwd, &resolve_path(cwd, raw))
        }
    };
    let arg = match name {
        "read" | "write" | "edit" => shown(&s("path")),
        "list" => {
            let raw_path = s("path");
            let path = if raw_path.trim().is_empty() {
                ".".to_string()
            } else {
                shown(&raw_path)
            };
            let pattern = s("pattern");
            if pattern.is_empty() {
                path
            } else {
                format!("{path} {pattern}")
            }
        }
        "grep" => {
            let raw_path = s("path");
            let pattern = truncate_line(&s("pattern"), 60);
            if raw_path.trim().is_empty() || raw_path == "." {
                format!("\"{pattern}\"")
            } else {
                format!("\"{pattern}\" em {}", shown(&raw_path))
            }
        }
        "shell" => {
            let first = s("command").lines().next().unwrap_or("").trim().to_string();
            truncate_line(&first, 80)
        }
        _ => truncate_line(&args.to_string(), 80),
    };
    let change = if name == "edit" {
        Some(FileChange {
            path: shown(&s("path")),
            old: s("old_string"),
            new: s("new_string"),
        })
    } else {
        None
    };
    ToolCallInfo {
        name: name.to_string(),
        description: description.to_string(),
        arg,
        change,
    }
}

fn push_preview_line(lines: &mut Vec<String>, prefix: &str, raw: &str) {
    let clean = sanitize_terminal(raw);
    let truncated = clean.chars().count() > PREVIEW_MAX_LINE_CHARS;
    let shown = truncate_line(&clean, PREVIEW_MAX_LINE_CHARS);
    if truncated {
        lines.push(format!("{prefix} {shown} [linha truncada]"));
    } else {
        lines.push(format!("{prefix} {shown}"));
    }
}

/// Mostra até `max_lines` linhas de um bloco e avisa explicitamente o que foi omitido.
fn preview_block(lines: &mut Vec<String>, prefix: &str, text: &str, max_lines: usize) {
    let all: Vec<&str> = text.lines().collect();
    if all.is_empty() {
        lines.push(format!("{prefix} (vazio)"));
        return;
    }
    for line in all.iter().take(max_lines) {
        push_preview_line(lines, prefix, line);
    }
    if all.len() > max_lines {
        let omitted = all.len() - max_lines;
        let label = if omitted == 1 {
            "linha omitida"
        } else {
            "linhas omitidas"
        };
        lines.push(format!(
            "  … prévia truncada: {omitted} {label} de {}",
            all.len()
        ));
    }
}

/// Caminho canônico em formato de exibição (sem o prefixo `\\?\` do Windows).
fn canonical_display(path: &Path) -> String {
    let canonical = canonicalize_lenient(path);
    let shown = canonical.to_string_lossy().replace('\\', "/");
    if let Some(rest) = shown.strip_prefix("//?/UNC/") {
        format!("//{rest}")
    } else if let Some(rest) = shown.strip_prefix("//?/") {
        rest.to_string()
    } else {
        shown
    }
}

/// Converte dias desde 1970-01-01 para (ano, mês, dia) do calendário gregoriano.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { y + 1 } else { y }, month, day)
}

/// Data de modificação em UTC, no formato `AAAA-MM-DD HH:MM:SS UTC`.
fn format_modified(modified: std::io::Result<std::time::SystemTime>) -> String {
    let Ok(time) = modified else {
        return "desconhecida".to_string();
    };
    let Ok(duration) = time.duration_since(std::time::UNIX_EPOCH) else {
        return "desconhecida".to_string();
    };
    let secs = duration.as_secs();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02} UTC",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60
    )
}

/// Metadados de um arquivo fora do diretório do projeto: caminho canônico,
/// tamanho e data de modificação. O conteúdo não é lido antes da confirmação.
fn push_outside_metadata(lines: &mut Vec<String>, path: &Path, max_bytes: u64) {
    lines.push(format!("  caminho canônico: {}", canonical_display(path)));
    match fs::metadata(path) {
        Ok(meta) if meta.is_dir() => lines.push("  (é um diretório)".to_string()),
        Ok(meta) => {
            lines.push(format!("  tamanho: {} bytes", meta.len()));
            lines.push(format!(
                "  modificado em: {}",
                format_modified(meta.modified())
            ));
            if meta.len() > max_bytes {
                lines.push(format!(
                    "  (acima do limite de {max_bytes} bytes; a operação será recusada)"
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            lines.push("  (arquivo ainda não existe)".to_string());
        }
        Err(e) => lines.push(format!("  (não foi possível obter metadados: {e})")),
    }
}

/// Contexto do arquivo atual ao redor do trecho que `edit` vai substituir.
/// Só é chamado para arquivos dentro do diretório do projeto.
fn add_edit_context(lines: &mut Vec<String>, path: &Path, shown: &str, old: &str) {
    let meta = match fs::metadata(path) {
        Ok(meta) if meta.is_dir() => {
            lines.push(format!("  ({shown} é um diretório)"));
            return;
        }
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            lines.push(format!("  (o arquivo {shown} ainda não existe)"));
            return;
        }
        Err(e) => {
            lines.push(format!(
                "  (não foi possível obter metadados de {shown}: {e})"
            ));
            return;
        }
    };
    if meta.len() > MAX_EDIT_FILE_BYTES {
        lines.push(format!(
            "  (arquivo atual com {} bytes, acima do limite de {MAX_EDIT_FILE_BYTES} bytes: conteúdo não exibido e edit será recusado)",
            meta.len()
        ));
        return;
    }
    let bytes = match read_within_limit(path, MAX_EDIT_FILE_BYTES) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            lines.push(format!(
                "  (arquivo atual acima do limite de {MAX_EDIT_FILE_BYTES} bytes: conteúdo não exibido e edit será recusado)"
            ));
            return;
        }
        Err(e) => {
            lines.push(format!("  (não foi possível ler {shown}: {e})"));
            return;
        }
    };
    if bytes.contains(&0) {
        lines.push(format!(
            "  (conteúdo atual de {shown} não pôde ser exibido na prévia)"
        ));
        return;
    }
    let Ok(text) = String::from_utf8(bytes) else {
        lines.push(format!(
            "  (conteúdo atual de {shown} não está em UTF-8; edit será recusado)"
        ));
        return;
    };
    let content = if text.contains("\r\n") {
        text.replace("\r\n", "\n")
    } else {
        text
    };
    let old_norm = old.replace("\r\n", "\n");
    let old_lines = old_norm.lines().count().max(1);
    let Some(pos) = content.find(&old_norm) else {
        lines.push(format!(
            "  (o trecho de old_string não foi encontrado em {shown})"
        ));
        return;
    };
    let file_lines: Vec<&str> = content.lines().collect();
    let total = file_lines.len();
    let start_line = content[..pos].matches('\n').count();
    let first = start_line.saturating_sub(PREVIEW_EDIT_CONTEXT);
    let last = (start_line + old_lines + PREVIEW_EDIT_CONTEXT).min(total);
    lines.push(format!(
        "  --- contexto atual de {shown} (linhas {}-{} de {total}) ---",
        first + 1,
        last
    ));
    for (idx, line) in file_lines.iter().enumerate().take(last).skip(first) {
        push_preview_line(lines, &format!("  {:>4}|", idx + 1), line);
    }
    if first > 0 || last < total {
        let omitted = total - (last - first);
        let unit = if omitted == 1 { "linha" } else { "linhas" };
        lines.push(format!("  … ({omitted} {unit} do arquivo fora da prévia)"));
    }
}

fn preview_write(lines: &mut Vec<String>, args: &Value, cwd: &Path) {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    let raw = raw_tool_path(args);
    let path = resolve_path(cwd, &raw);
    let shown = display_path(cwd, &path);
    let content = s("content");

    if !is_within_cwd(cwd, &path) {
        lines.push(format!(
            "⚠ ATENÇÃO: caminho FORA do diretório do projeto: {raw}"
        ));
        lines.push(
            "  O conteúdo atual do arquivo não é exibido antes da confirmação (arquivo fora do projeto)."
                .to_string(),
        );
        push_outside_metadata(lines, &path, MAX_WRITE_FILE_BYTES);
    } else if path.is_file() {
        let meta = fs::metadata(&path).ok();
        let total_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let modified = meta
            .as_ref()
            .map(|m| format_modified(m.modified()))
            .unwrap_or_else(|| "desconhecida".to_string());
        lines.push(format!(
            "⚠ O arquivo {shown} já existe ({total_bytes} bytes) e será SOBRESCRITO por completo."
        ));
        lines.push(format!("  modificado em: {modified}"));
        if total_bytes > MAX_WRITE_FILE_BYTES {
            lines.push(format!(
                "  (arquivo atual acima do limite de {MAX_WRITE_FILE_BYTES} bytes: conteúdo não exibido e write será recusado)"
            ));
        } else {
            match read_within_limit(&path, MAX_WRITE_FILE_BYTES) {
                Ok(Some(bytes)) => {
                    let text = String::from_utf8_lossy(&bytes);
                    let all: Vec<&str> = text.lines().collect();
                    if all.is_empty() {
                        lines.push("  (arquivo atual vazio)".to_string());
                    } else {
                        lines.push("  --- conteúdo atual (início) ---".to_string());
                        for line in all.iter().take(PREVIEW_EXISTING_LINES) {
                            push_preview_line(lines, "  -", line);
                        }
                        if all.len() > PREVIEW_EXISTING_LINES {
                            lines.push(format!(
                                "  … ({} linhas atuais omitidas de {})",
                                all.len() - PREVIEW_EXISTING_LINES,
                                all.len()
                            ));
                        }
                    }
                }
                Ok(None) => lines.push(format!(
                    "  (arquivo atual acima do limite de {MAX_WRITE_FILE_BYTES} bytes: conteúdo não exibido e write será recusado)"
                )),
                Err(e) => lines.push(format!("  (não foi possível ler o conteúdo atual: {e})")),
            }
        }
    }
    if content.len() as u64 > MAX_WRITE_FILE_BYTES {
        lines.push(format!(
            "  ⚠ conteúdo novo com {} bytes, acima do limite de {MAX_WRITE_FILE_BYTES} bytes: write será recusado.",
            content.len()
        ));
    }
    lines.push("  --- conteúdo novo ---".to_string());
    preview_block(lines, "+", content, PREVIEW_MAX_LINES);
}

fn preview_edit(lines: &mut Vec<String>, args: &Value, cwd: &Path) {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    let raw = raw_tool_path(args);
    let path = resolve_path(cwd, &raw);
    let shown = display_path(cwd, &path);
    if !is_within_cwd(cwd, &path) {
        lines.push(format!(
            "⚠ ATENÇÃO: caminho FORA do diretório do projeto: {raw}"
        ));
        lines.push(
            "  O conteúdo atual do arquivo não é exibido antes da confirmação (arquivo fora do projeto)."
                .to_string(),
        );
        push_outside_metadata(lines, &path, MAX_EDIT_FILE_BYTES);
    } else {
        add_edit_context(lines, &path, &shown, s("old_string"));
    }
    preview_block(lines, "-", s("old_string"), PREVIEW_MAX_LINES);
    preview_block(lines, "+", s("new_string"), PREVIEW_MAX_LINES);
}

/// Prévia para o pedido de confirmação (write/edit/shell e caminhos fora do projeto).
pub fn preview_call(name: &str, args: &Value, cwd: &Path) -> String {
    let mut lines: Vec<String> = Vec::new();
    match name {
        "write" => preview_write(&mut lines, args, cwd),
        "edit" => preview_edit(&mut lines, args, cwd),
        "shell" => preview_block(
            &mut lines,
            "$",
            args.get("command").and_then(Value::as_str).unwrap_or(""),
            PREVIEW_MAX_LINES,
        ),
        _ => {
            // read/list/grep fora do projeto: só o cabeçalho de atenção.
            if !is_mutating_tool(name) {
                let raw = raw_tool_path(args);
                lines.push(format!(
                    "⚠ ATENÇÃO: caminho FORA do diretório do projeto: {raw}"
                ));
            }
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(dir: &Path) -> ToolContext {
        ToolContext {
            cwd: dir.to_path_buf(),
            shell_timeout: Duration::from_secs(30),
        }
    }

    fn setup() -> (tempfile::TempDir, ToolContext) {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ctx(dir.path());
        (dir, ctx)
    }

    #[test]
    fn definicoes_tem_as_seis_ferramentas() {
        let defs = tool_definitions();
        let names: Vec<&str> = defs.iter().map(|d| d["name"].as_str().unwrap()).collect();
        assert_eq!(
            names,
            vec!["read", "write", "edit", "list", "grep", "shell"]
        );
        for d in &defs {
            assert_eq!(d["type"], "function");
            assert_eq!(d["parameters"]["type"], "object");
        }
    }

    #[test]
    fn write_cria_diretorios_e_read_numera_linhas() {
        let (_dir, ctx) = setup();
        let res = execute_tool(
            "write",
            &json!({"path": "sub/nota.txt", "content": "linha um\nlinha dois\nlinha três"}),
            &ctx,
        );
        assert!(res.success, "{}", res.content);
        assert!(res.content.contains("Arquivo criado: sub/nota.txt"));

        let res = execute_tool("read", &json!({"path": "sub/nota.txt"}), &ctx);
        assert!(res.success);
        assert!(res.content.contains("     1| linha um"));
        assert!(res.content.contains("     3| linha três"));

        let res = execute_tool(
            "read",
            &json!({"path": "sub/nota.txt", "offset": 2, "limit": 1}),
            &ctx,
        );
        assert!(res.success);
        assert!(res.content.contains("     2| linha dois"));
        assert!(!res.content.contains("linha um"));
        assert!(res.content.contains("use offset=3"));

        // sobrescrever
        let res = execute_tool(
            "write",
            &json!({"path": "sub/nota.txt", "content": "novo"}),
            &ctx,
        );
        assert!(res.success);
        assert!(res.content.contains("Arquivo sobrescrito"));
    }

    #[test]
    fn read_de_arquivo_inexistente_e_binario() {
        let (dir, ctx) = setup();
        let res = execute_tool("read", &json!({"path": "nao.txt"}), &ctx);
        assert!(!res.success);
        assert!(
            res.content.contains("Não foi encontrado") || res.content.contains("não encontrado")
        );

        std::fs::write(dir.path().join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        let res = execute_tool("read", &json!({"path": "bin.dat"}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("binário"));
    }

    #[test]
    fn edit_substitui_trecho_unico() {
        let (_dir, ctx) = setup();
        execute_tool(
            "write",
            &json!({"path": "a.txt", "content": "alpha\nbeta\ngamma\n"}),
            &ctx,
        );
        let res = execute_tool(
            "edit",
            &json!({"path": "a.txt", "old_string": "beta", "new_string": "BETA"}),
            &ctx,
        );
        assert!(res.success, "{}", res.content);
        let content = std::fs::read_to_string(ctx.cwd.join("a.txt")).unwrap();
        assert_eq!(content, "alpha\nBETA\ngamma\n");
    }

    #[test]
    fn edit_falha_quando_trecho_nao_existe_ou_e_ambiguo() {
        let (_dir, ctx) = setup();
        execute_tool(
            "write",
            &json!({"path": "a.txt", "content": "repete\nrepete\núnico\n"}),
            &ctx,
        );
        let res = execute_tool(
            "edit",
            &json!({"path": "a.txt", "old_string": "inexistente", "new_string": "x"}),
            &ctx,
        );
        assert!(!res.success);
        assert!(res.content.contains("Trecho não encontrado"));

        let res = execute_tool(
            "edit",
            &json!({"path": "a.txt", "old_string": "repete", "new_string": "x"}),
            &ctx,
        );
        assert!(!res.success);
        assert!(res.content.contains("2 vezes"));

        let res = execute_tool(
            "edit",
            &json!({"path": "a.txt", "old_string": "repete", "new_string": "troca", "replace_all": true}),
            &ctx,
        );
        assert!(res.success, "{}", res.content);
        assert!(res.content.contains("2 substituição"));
        let content = std::fs::read_to_string(ctx.cwd.join("a.txt")).unwrap();
        assert_eq!(content, "troca\ntroca\núnico\n");
    }

    #[test]
    fn edit_lida_com_crlf() {
        let (dir, ctx) = setup();
        std::fs::write(dir.path().join("win.txt"), "linha1\r\nlinha2\r\nlinha3\r\n").unwrap();
        let res = execute_tool(
            "edit",
            &json!({"path": "win.txt", "old_string": "linha2", "new_string": "LINHA2"}),
            &ctx,
        );
        assert!(res.success, "{}", res.content);
        let content = std::fs::read_to_string(dir.path().join("win.txt")).unwrap();
        assert_eq!(content, "linha1\r\nLINHA2\r\nlinha3\r\n");
    }

    #[test]
    fn edit_em_arquivo_inexistente() {
        let (_dir, ctx) = setup();
        let res = execute_tool(
            "edit",
            &json!({"path": "nao.txt", "old_string": "a", "new_string": "b"}),
            &ctx,
        );
        assert!(!res.success);
        assert!(res.content.contains("não encontrado"));
    }

    #[test]
    fn list_lista_diretorio_e_glob() {
        let (dir, ctx) = setup();
        std::fs::create_dir_all(dir.path().join("src/inner")).unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(dir.path().join("src/inner/lib.rs"), "pub fn x() {}").unwrap();
        std::fs::write(dir.path().join("README.md"), "# oi").unwrap();
        std::fs::write(dir.path().join("a.txt"), "oi").unwrap();

        let res = execute_tool("list", &json!({}), &ctx);
        assert!(res.success);
        assert!(res.content.contains("src/"));
        assert!(res.content.contains("README.md"));
        assert!(res.content.contains("a.txt"));

        let res = execute_tool("list", &json!({"path": "src", "pattern": "**/*.rs"}), &ctx);
        assert!(res.success, "{}", res.content);
        assert!(res.content.contains("src/main.rs"));
        assert!(res.content.contains("src/inner/lib.rs"));
        assert!(!res.content.contains("README.md"));

        let res = execute_tool("list", &json!({"pattern": "*.md"}), &ctx);
        assert!(res.success);
        assert_eq!(res.content.trim(), "README.md");

        let res = execute_tool("list", &json!({"pattern": "*.xyz"}), &ctx);
        assert!(res.success);
        assert!(res.content.contains("Nenhum arquivo encontrado"));
    }

    #[test]
    fn grep_encontra_ocorrencias_com_filtro_e_case() {
        let (dir, ctx) = setup();
        std::fs::write(
            dir.path().join("a.rs"),
            "fn main() {\n    println!(\"Olá\");\n}\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("b.txt"), "Outra linha\nsem nada\n").unwrap();

        let res = execute_tool("grep", &json!({"pattern": "fn\\s+main"}), &ctx);
        assert!(res.success, "{}", res.content);
        assert!(res.content.contains("a.rs:1: fn main() {"));
        assert!(!res.content.contains("b.txt"));

        let res = execute_tool(
            "grep",
            &json!({"pattern": "olá", "ignore_case": true}),
            &ctx,
        );
        assert!(res.success);
        assert!(res.content.contains("a.rs:2:"));

        let res = execute_tool("grep", &json!({"pattern": "nada", "glob": "*.txt"}), &ctx);
        assert!(res.success);
        assert!(res.content.contains("b.txt:2: sem nada"));
        assert!(!res.content.contains("a.rs"));

        let res = execute_tool("grep", &json!({"pattern": "a.b", "literal": true}), &ctx);
        assert!(res.success);
        assert!(res.content.contains("Nenhuma ocorrência"));

        let res = execute_tool("grep", &json!({"pattern": "([inválido"}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("Expressão regular inválida"));
    }

    #[test]
    fn grep_respeita_limite_de_ocorrencias() {
        let (dir, ctx) = setup();
        let big = "linha\n".repeat(MAX_GREP_MATCHES + 50);
        std::fs::write(dir.path().join("big.txt"), big).unwrap();
        let res = execute_tool("grep", &json!({"pattern": "linha"}), &ctx);
        assert!(res.success);
        assert!(res.content.contains("limite de 200"));
        assert_eq!(res.content.lines().count(), MAX_GREP_MATCHES + 1);
    }

    #[test]
    fn shell_executa_comando_e_devolve_saida_e_codigo() {
        let (_dir, ctx) = setup();
        let res = execute_tool("shell", &json!({"command": "echo ola-ninho"}), &ctx);
        assert!(res.success, "{}", res.content);
        assert!(res.content.contains("ola-ninho"));
        assert!(res.content.contains("[código de saída: 0]"));

        let res = execute_tool("shell", &json!({"command": "exit 3"}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("[código de saída: 3]"));
    }

    #[test]
    fn shell_roda_no_diretorio_de_trabalho() {
        let (dir, ctx) = setup();
        std::fs::write(dir.path().join("marcador.txt"), "x").unwrap();
        #[cfg(windows)]
        let cmd =
            "if (Test-Path marcador.txt) { Write-Output 'achou' } else { Write-Output 'sumiu' }";
        #[cfg(not(windows))]
        let cmd = "if [ -f marcador.txt ]; then echo achou; else echo sumiu; fi";
        let res = execute_tool("shell", &json!({"command": cmd}), &ctx);
        assert!(res.success, "{}", res.content);
        assert!(res.content.contains("achou"));
    }

    #[test]
    fn shell_respeita_timeout() {
        let (_dir, ctx) = setup();
        #[cfg(windows)]
        let cmd = "Start-Sleep -Seconds 10";
        #[cfg(not(windows))]
        let cmd = "sleep 10";
        let start = Instant::now();
        let res = execute_tool("shell", &json!({"command": cmd, "timeout_secs": 1}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("tempo esgotado"), "{}", res.content);
        assert!(start.elapsed() < Duration::from_secs(8));
    }

    #[test]
    fn shell_inexistente_ou_vazio_da_erro_claro() {
        let (_dir, ctx) = setup();
        let res = execute_tool("shell", &json!({"command": "   "}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("não pode ser vazio"));
        let res = execute_tool("shell", &json!({}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("command"));
    }

    #[test]
    fn ferramenta_desconhecida_e_argumentos_invalidos() {
        let (_dir, ctx) = setup();
        let res = execute_tool("voar", &json!({}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("Ferramenta desconhecida"));

        let res = execute_tool("read", &json!({}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("path"));
    }

    #[test]
    fn mutating_classifica_ferramentas() {
        assert!(is_mutating_tool("write"));
        assert!(is_mutating_tool("edit"));
        assert!(is_mutating_tool("shell"));
        assert!(!is_mutating_tool("read"));
        assert!(!is_mutating_tool("list"));
        assert!(!is_mutating_tool("grep"));
    }

    #[test]
    fn resolve_path_normaliza_e_mostra_relativo() {
        let cwd = Path::new("/proj/sub");
        assert_eq!(resolve_path(cwd, "a.txt"), Path::new("/proj/sub/a.txt"));
        assert_eq!(resolve_path(cwd, "../a.txt"), Path::new("/proj/a.txt"));
        assert_eq!(
            resolve_path(cwd, "./x/./y.txt"),
            Path::new("/proj/sub/x/y.txt")
        );
        assert_eq!(display_path(cwd, Path::new("/proj/sub/a/b.txt")), "a/b.txt");
    }

    #[test]
    fn preview_e_descricao_das_chamadas() {
        let (_dir, ctx) = setup();
        let cwd = ctx.cwd.as_path();
        let desc = describe_call("shell", &json!({"command": "cargo test\ncargo build"}), cwd);
        assert_eq!(desc, "shell cargo test");
        let prev = preview_call("shell", &json!({"command": "cargo test\ncargo build"}), cwd);
        assert!(prev.contains("$ cargo test\n$ cargo build"));

        let prev = preview_call(
            "edit",
            &json!({"path": "a.rs", "old_string": "velho", "new_string": "novo"}),
            cwd,
        );
        assert!(prev.contains("- velho"));
        assert!(prev.contains("+ novo"));

        let prev = preview_call(
            "write",
            &json!({"path": "a.txt", "content": "um\ndois"}),
            cwd,
        );
        assert!(prev.contains("+ um"));
        assert!(prev.contains("+ dois"));

        assert_eq!(
            describe_call("read", &json!({"path": "./src/main.rs"}), cwd),
            "read src/main.rs"
        );
        // Caminho fora do diretório de trabalho aparece como está.
        let expected_abs = if cfg!(windows) {
            "read C:/proj/src/main.rs"
        } else {
            "read /proj/src/main.rs"
        };
        assert_eq!(
            describe_call("read", &json!({"path": "/proj/src/main.rs"}), cwd),
            expected_abs
        );
        assert_eq!(
            describe_call("grep", &json!({"pattern": "fn main", "path": "src"}), cwd),
            "grep \"fn main\" em src"
        );
        assert_eq!(
            describe_call("list", &json!({"pattern": "*.md"}), cwd),
            "list . *.md"
        );
        assert_eq!(
            display_path(cwd, cwd),
            ".",
            "o próprio diretório de trabalho aparece como ponto"
        );
    }

    #[cfg(windows)]
    fn make_dir_link(target: &Path, link: &Path) -> bool {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("cmd");
        cmd.arg("/C").raw_arg(format!(
            "mklink /J \"{}\" \"{}\"",
            link.display(),
            target.display()
        ));
        cmd.status().map(|s| s.success()).unwrap_or(false)
    }

    #[cfg(unix)]
    fn make_dir_link(target: &Path, link: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    #[test]
    fn caminhos_fora_do_cwd_sao_detectados_por_ponto_ponto_absoluto_e_link() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("proj");
        fs::create_dir_all(cwd.join("sub")).unwrap();
        fs::write(cwd.join("dentro.txt"), "ok").unwrap();
        fs::write(root.path().join("fora.txt"), "segredo").unwrap();
        let fora_dir = root.path().join("fora_dir");
        fs::create_dir_all(&fora_dir).unwrap();
        fs::write(fora_dir.join("alvo.txt"), "x").unwrap();
        assert!(
            make_dir_link(&fora_dir, &cwd.join("atalho")),
            "não foi possível criar o link de teste"
        );

        // dentro do cwd: nada a confirmar
        assert!(outside_cwd_paths("read", &json!({"path": "dentro.txt"}), &cwd).is_empty());
        assert!(
            outside_cwd_paths("read", &json!({"path": "./sub/../dentro.txt"}), &cwd).is_empty()
        );
        assert!(outside_cwd_paths("list", &json!({}), &cwd).is_empty());
        assert!(outside_cwd_paths("list", &json!({"path": "."}), &cwd).is_empty());
        assert!(outside_cwd_paths("grep", &json!({"pattern": "x"}), &cwd).is_empty());
        assert!(outside_cwd_paths("shell", &json!({"command": "pwd"}), &cwd).is_empty());

        // ".."
        assert_eq!(
            outside_cwd_paths("read", &json!({"path": "../fora.txt"}), &cwd),
            vec!["../fora.txt".to_string()]
        );
        assert_eq!(
            outside_cwd_paths(
                "write",
                &json!({"path": "../novo.txt", "content": "x"}),
                &cwd
            ),
            vec!["../novo.txt".to_string()]
        );
        assert_eq!(
            outside_cwd_paths("edit", &json!({"path": "sub/../../fora.txt"}), &cwd),
            vec!["sub/../../fora.txt".to_string()]
        );
        assert_eq!(
            outside_cwd_paths("grep", &json!({"pattern": "x", "path": ".."}), &cwd),
            vec!["..".to_string()]
        );

        // caminho absoluto
        let abs = root.path().join("fora.txt");
        assert_eq!(
            outside_cwd_paths("read", &json!({"path": abs.display().to_string()}), &cwd),
            vec![abs.display().to_string()]
        );
        let abs_dir = root.path().display().to_string();
        assert_eq!(
            outside_cwd_paths("list", &json!({"path": abs_dir}), &cwd),
            vec![root.path().display().to_string()]
        );

        // link simbólico/junção dentro do cwd apontando para fora
        assert_eq!(
            outside_cwd_paths("read", &json!({"path": "atalho/alvo.txt"}), &cwd),
            vec!["atalho/alvo.txt".to_string()]
        );
        assert_eq!(
            outside_cwd_paths(
                "write",
                &json!({"path": "atalho/novo.txt", "content": "x"}),
                &cwd
            ),
            vec!["atalho/novo.txt".to_string()]
        );
        assert_eq!(
            outside_cwd_paths("list", &json!({"path": "atalho"}), &cwd),
            vec!["atalho".to_string()]
        );

        // dentro, de verdade, não é sinalizado
        assert!(is_within_cwd(&cwd, &cwd.join("dentro.txt")));
        assert!(!is_within_cwd(&cwd, &root.path().join("fora.txt")));
        assert!(!is_within_cwd(&cwd, &cwd.join("atalho/alvo.txt")));
    }

    #[test]
    fn read_de_diretorio_da_erro_claro_com_caminho() {
        let (dir, ctx) = setup();
        fs::create_dir_all(dir.path().join("pasta")).unwrap();
        let res = execute_tool("read", &json!({"path": "pasta"}), &ctx);
        assert!(!res.success);
        assert!(
            res.content.contains("pasta é um diretório"),
            "{}",
            res.content
        );
        assert!(res.content.contains("list"), "{}", res.content);
        assert!(!res.content.contains("Não foi possível ler"));

        let res = execute_tool("read", &json!({"path": "."}), &ctx);
        assert!(!res.success);
        assert!(
            res.content.starts_with(". é um diretório"),
            "{}",
            res.content
        );
    }

    #[test]
    fn read_edit_e_write_recusam_arquivos_grandes_demais() {
        let (dir, ctx) = setup();
        let big = vec![b'a'; (MAX_READ_FILE_BYTES + 1) as usize];
        fs::write(dir.path().join("grande.txt"), &big).unwrap();
        let res = execute_tool("read", &json!({"path": "grande.txt"}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("grande demais"), "{}", res.content);
        assert!(res.content.contains("limite"), "{}", res.content);

        let res = execute_tool(
            "edit",
            &json!({"path": "grande.txt", "old_string": "a", "new_string": "b"}),
            &ctx,
        );
        assert!(!res.success);
        assert!(res.content.contains("grande demais"), "{}", res.content);

        // write: sobrescrever um arquivo grande existente é recusado e o arquivo fica intacto.
        let res = execute_tool(
            "write",
            &json!({"path": "grande.txt", "content": "pequeno"}),
            &ctx,
        );
        assert!(!res.success, "{}", res.content);
        assert!(res.content.contains("grande demais"), "{}", res.content);
        assert!(
            !res.content.contains("use edit"),
            "a mensagem não pode sugerir edit: {}",
            res.content
        );
        assert_eq!(
            fs::metadata(dir.path().join("grande.txt")).unwrap().len(),
            big.len() as u64
        );

        // write: conteúdo novo acima do limite é recusado.
        let huge = "b".repeat((MAX_WRITE_FILE_BYTES + 1) as usize);
        let res = execute_tool(
            "write",
            &json!({"path": "novo_grande.txt", "content": huge}),
            &ctx,
        );
        assert!(!res.success, "{}", res.content);
        assert!(res.content.contains("grande demais"), "{}", res.content);
        assert!(!dir.path().join("novo_grande.txt").exists());
    }

    #[test]
    fn edit_que_ultrapassa_o_limite_e_recusado_sem_alterar_o_arquivo() {
        let (dir, ctx) = setup();
        let mut original = String::from("Z");
        original.push_str(&"a".repeat((MAX_EDIT_FILE_BYTES as usize) - 11));
        fs::write(dir.path().join("quase.txt"), &original).unwrap();
        let new_string = format!("Z{}", "b".repeat(100));
        let res = execute_tool(
            "edit",
            &json!({"path": "quase.txt", "old_string": "Z", "new_string": new_string}),
            &ctx,
        );
        assert!(!res.success, "{}", res.content);
        assert!(res.content.contains("acima do limite"), "{}", res.content);
        assert_eq!(
            fs::read_to_string(dir.path().join("quase.txt")).unwrap(),
            original
        );
    }

    #[test]
    fn read_within_limit_nao_carrega_arquivo_acima_do_limite() {
        let (dir, ctx) = setup();
        fs::write(dir.path().join("ok.txt"), b"12345").unwrap();
        fs::write(dir.path().join("grande.txt"), vec![b'x'; 11]).unwrap();
        assert_eq!(
            read_within_limit(&ctx.cwd.join("ok.txt"), 5).unwrap(),
            Some(b"12345".to_vec())
        );
        assert_eq!(
            read_within_limit(&ctx.cwd.join("grande.txt"), 10).unwrap(),
            None
        );
        let err = read_within_limit(&ctx.cwd.join("nao_existe.txt"), 10).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }

    #[test]
    fn preview_nao_exibe_conteudo_de_arquivo_acima_do_limite() {
        let (dir, ctx) = setup();
        let mut big = vec![b'z'; (MAX_EDIT_FILE_BYTES + 1) as usize];
        big.extend_from_slice(b"\nMARCADOR-GIGANTE\n");
        fs::write(dir.path().join("grande.txt"), &big).unwrap();

        let prev = preview_call(
            "write",
            &json!({"path": "grande.txt", "content": "novo"}),
            &ctx.cwd,
        );
        assert!(prev.contains("já existe"), "{prev}");
        assert!(prev.contains("acima do limite"), "{prev}");
        assert!(prev.contains("write será recusado"), "{prev}");
        assert!(!prev.contains("conteúdo atual (início)"), "{prev}");
        assert!(!prev.contains("zzzz"), "{prev}");

        let prev = preview_call(
            "edit",
            &json!({"path": "grande.txt", "old_string": "MARCADOR-GIGANTE", "new_string": "x"}),
            &ctx.cwd,
        );
        assert!(prev.contains("acima do limite"), "{prev}");
        assert!(prev.contains("edit será recusado"), "{prev}");
        assert!(!prev.contains("contexto atual"), "{prev}");
        assert!(!prev.contains("zzzz"), "{prev}");
        assert!(prev.contains("- MARCADOR-GIGANTE"), "{prev}");
        assert!(prev.contains("+ x"), "{prev}");
    }

    #[test]
    fn data_de_modificacao_e_caminho_canonico_sao_formatados() {
        use std::time::{Duration, UNIX_EPOCH};
        assert_eq!(format_modified(Ok(UNIX_EPOCH)), "1970-01-01 00:00:00 UTC");
        assert_eq!(
            format_modified(Ok(UNIX_EPOCH + Duration::from_secs(1_700_000_000))),
            "2023-11-14 22:13:20 UTC"
        );
        assert_eq!(
            format_modified(Err(std::io::Error::other("sem data"))),
            "desconhecida"
        );

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("fora.txt");
        fs::write(&file, "x").unwrap();
        let shown = canonical_display(&file);
        assert!(shown.ends_with("fora.txt"), "{shown}");
        assert!(!shown.contains("//?/"), "{shown}");
        assert!(!shown.contains('\\'), "{shown}");
    }

    #[test]
    fn edit_recusa_arquivo_nao_utf8_sem_corromper() {
        let (dir, ctx) = setup();
        let original: &[u8] = b"a\xe7\xe3o com latin-1\n";
        fs::write(dir.path().join("latin.txt"), original).unwrap();
        let res = execute_tool(
            "edit",
            &json!({"path": "latin.txt", "old_string": "a", "new_string": "b"}),
            &ctx,
        );
        assert!(!res.success);
        assert!(res.content.contains("UTF-8"), "{}", res.content);
        assert_eq!(
            fs::read(dir.path().join("latin.txt")).unwrap(),
            original,
            "o arquivo não pode ser reescrito com perdas"
        );
    }

    #[test]
    fn edit_multilinha_preserva_crlf() {
        let (dir, ctx) = setup();
        fs::write(
            dir.path().join("win.txt"),
            "linha1\r\nlinha2\r\nlinha3\r\nlinha4\r\n",
        )
        .unwrap();
        // old_string com quebras LF (como o modelo costuma enviar)
        let res = execute_tool(
            "edit",
            &json!({
                "path": "win.txt",
                "old_string": "linha2\nlinha3",
                "new_string": "A\nB\nC"
            }),
            &ctx,
        );
        assert!(res.success, "{}", res.content);
        let bytes = fs::read(dir.path().join("win.txt")).unwrap();
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "linha1\r\nA\r\nB\r\nC\r\nlinha4\r\n"
        );

        // old_string com CRLF também funciona
        let res = execute_tool(
            "edit",
            &json!({
                "path": "win.txt",
                "old_string": "A\r\nB",
                "new_string": "X\r\nY"
            }),
            &ctx,
        );
        assert!(res.success, "{}", res.content);
        let content = fs::read_to_string(dir.path().join("win.txt")).unwrap();
        assert_eq!(content, "linha1\r\nX\r\nY\r\nC\r\nlinha4\r\n");
    }

    #[test]
    fn grep_respeita_gitignore_mesmo_sem_repositorio_git() {
        let (dir, ctx) = setup();
        fs::write(dir.path().join(".gitignore"), "ignorado.txt\n").unwrap();
        fs::write(dir.path().join("ignorado.txt"), "agulha aqui\n").unwrap();
        fs::write(dir.path().join("visivel.txt"), "agulha aqui\n").unwrap();
        assert!(!dir.path().join(".git").exists());

        let res = execute_tool("grep", &json!({"pattern": "agulha"}), &ctx);
        assert!(res.success, "{}", res.content);
        assert!(res.content.contains("visivel.txt"), "{}", res.content);
        assert!(!res.content.contains("ignorado.txt"), "{}", res.content);
    }

    #[test]
    fn list_recusa_padrao_que_sai_do_diretorio() {
        let (dir, ctx) = setup();
        fs::write(dir.path().join("a.txt"), "x").unwrap();
        let res = execute_tool("list", &json!({"pattern": "../*"}), &ctx);
        assert!(!res.success);
        assert!(
            res.content.contains("Padrão glob inválido"),
            "{}",
            res.content
        );

        let abs_pattern = dir.path().join("*.txt").display().to_string();
        let res = execute_tool("list", &json!({"pattern": abs_pattern}), &ctx);
        assert!(!res.success);
        assert!(
            res.content.contains("Padrão glob inválido"),
            "{}",
            res.content
        );
    }

    #[test]
    fn preview_de_write_avisa_sobrescrita_e_mostra_conteudo_atual() {
        let (dir, ctx) = setup();
        fs::write(
            dir.path().join("existente.txt"),
            "linha atual 1\nlinha atual 2\n",
        )
        .unwrap();
        let prev = preview_call(
            "write",
            &json!({"path": "existente.txt", "content": "conteúdo novo"}),
            &ctx.cwd,
        );
        assert!(prev.contains("já existe"), "{prev}");
        assert!(prev.contains("SOBRESCRITO"), "{prev}");
        assert!(prev.contains("- linha atual 1"), "{prev}");
        assert!(prev.contains("- linha atual 2"), "{prev}");
        assert!(prev.contains("+ conteúdo novo"), "{prev}");

        let prev = preview_call(
            "write",
            &json!({"path": "novo.txt", "content": "conteúdo novo"}),
            &ctx.cwd,
        );
        assert!(!prev.contains("SOBRESCRITO"), "{prev}");
    }

    #[test]
    fn preview_avisa_quando_trunca_linhas() {
        let (dir, ctx) = setup();
        let existing: String = (1..=20).map(|i| format!("atual {i}\n")).collect();
        fs::write(dir.path().join("a.txt"), &existing).unwrap();
        let prev = preview_call("write", &json!({"path": "a.txt", "content": "x"}), &ctx.cwd);
        assert!(prev.contains("linhas atuais omitidas de 20"), "{prev}");

        let many: Vec<String> = (1..=60).map(|i| format!("nova {i}")).collect();
        let prev = preview_call(
            "write",
            &json!({"path": "novo.txt", "content": many.join("\n")}),
            &ctx.cwd,
        );
        assert!(prev.contains("+ nova 1\n"), "{prev}");
        assert!(
            prev.contains("prévia truncada: 20 linhas omitidas de 60"),
            "{prev}"
        );
        assert!(!prev.contains("+ nova 60"));

        let command: Vec<String> = (1..=50).map(|i| format!("echo {i}")).collect();
        let prev = preview_call("shell", &json!({"command": command.join("\n")}), &ctx.cwd);
        assert!(prev.contains("$ echo 1\n"), "{prev}");
        assert!(
            prev.contains("prévia truncada: 10 linhas omitidas de 50"),
            "{prev}"
        );

        let prev = preview_call(
            "edit",
            &json!({"path": "a.txt", "old_string": many.join("\n"), "new_string": "y"}),
            &ctx.cwd,
        );
        assert!(
            prev.contains("prévia truncada: 20 linhas omitidas de 60"),
            "{prev}"
        );
    }

    #[test]
    fn preview_de_edit_mostra_contexto_e_linhas_fora_da_previa() {
        let (dir, ctx) = setup();
        let file: String = (1..=30).map(|i| format!("linha {i}\n")).collect();
        fs::write(dir.path().join("ctx.txt"), file).unwrap();
        let prev = preview_call(
            "edit",
            &json!({"path": "ctx.txt", "old_string": "linha 15", "new_string": "LINHA 15"}),
            &ctx.cwd,
        );
        assert!(prev.contains("contexto atual de ctx.txt"), "{prev}");
        assert!(prev.contains("  13| linha 13"), "{prev}");
        assert!(prev.contains("  15| linha 15"), "{prev}");
        assert!(prev.contains("  17| linha 17"), "{prev}");
        assert!(!prev.contains("  18| linha 18"), "{prev}");
        assert!(prev.contains("- linha 15"), "{prev}");
        assert!(prev.contains("+ LINHA 15"), "{prev}");
        assert!(prev.contains("linhas do arquivo fora da prévia"), "{prev}");
    }

    #[test]
    fn preview_para_caminho_fora_do_cwd_mostra_so_metadados_sem_conteudo() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path().join("proj");
        fs::create_dir_all(&cwd).unwrap();
        let outside = root.path().join("fora.txt");
        let secret = "CONTEUDO-ATUAL-EXTERNO-777";
        fs::write(&outside, format!("{secret}\nsegunda linha\n")).unwrap();
        let size = fs::metadata(&outside).unwrap().len();
        let size_line = format!("tamanho: {size} bytes");
        let raw = "../fora.txt";

        let prev = preview_call("write", &json!({"path": raw, "content": "x"}), &cwd);
        assert!(prev.contains("FORA do diretório do projeto"), "{prev}");
        assert!(prev.contains(raw), "{prev}");
        assert!(prev.contains("caminho canônico:"), "{prev}");
        assert!(
            prev.contains("fora.txt") && prev.contains("proj"),
            "caminho canônico completo: {prev}"
        );
        assert!(prev.contains(&size_line), "{prev}");
        assert!(
            prev.contains("modificado em: ") && prev.contains(" UTC"),
            "{prev}"
        );
        assert!(
            !prev.contains(secret),
            "prévia externa não pode ler conteúdo: {prev}"
        );
        assert!(!prev.contains("conteúdo atual (início)"), "{prev}");
        assert!(!prev.contains("segunda linha"), "{prev}");
        assert!(prev.contains("+ x"), "{prev}");

        // edit fora do projeto: sem contexto/conteúdo, só metadados e a mudança proposta.
        let prev = preview_call(
            "edit",
            &json!({"path": raw, "old_string": "segunda linha", "new_string": "terceira linha"}),
            &cwd,
        );
        assert!(prev.contains("FORA do diretório do projeto"), "{prev}");
        assert!(prev.contains("caminho canônico:"), "{prev}");
        assert!(prev.contains(&size_line), "{prev}");
        assert!(prev.contains("modificado em: "), "{prev}");
        assert!(
            !prev.contains(secret),
            "prévia externa não pode ler conteúdo: {prev}"
        );
        assert!(!prev.contains("contexto atual"), "{prev}");
        assert!(prev.contains("- segunda linha"), "{prev}");
        assert!(prev.contains("+ terceira linha"), "{prev}");

        // destino externo que ainda não existe: só metadados do caminho canônico.
        let prev = preview_call(
            "write",
            &json!({"path": "../novo.txt", "content": "novo"}),
            &cwd,
        );
        assert!(prev.contains("FORA do diretório do projeto"), "{prev}");
        assert!(prev.contains("caminho canônico:"), "{prev}");
        assert!(prev.contains("arquivo ainda não existe"), "{prev}");

        let prev = preview_call("read", &json!({"path": raw}), &cwd);
        assert!(prev.contains("FORA do diretório do projeto"), "{prev}");
        assert!(prev.contains(raw), "{prev}");
    }

    #[test]
    fn preview_sanitiza_escape_e_avisa_linha_cortada() {
        let (_dir, ctx) = setup();
        let long_line = "a".repeat(PREVIEW_MAX_LINE_CHARS + 50);
        let prev = preview_call(
            "write",
            &json!({"path": "a.txt", "content": format!("\x1b[31mvermelho\x1b[0m\n{long_line}")}),
            &ctx.cwd,
        );
        assert!(
            !prev.contains('\x1b'),
            "prévia não pode conter ESC: {prev:?}"
        );
        assert!(prev.contains("+ vermelho"), "{prev}");
        assert!(prev.contains("[linha truncada]"), "{prev}");

        let prev = preview_call(
            "shell",
            &json!({"command": "echo \x1b[2Japagou\u{0007}"}),
            &ctx.cwd,
        );
        assert!(!prev.contains('\x1b'), "{prev:?}");
        assert!(!prev.contains('\u{0007}'), "{prev:?}");
        assert!(prev.contains("echo apagou"), "{prev}");
    }

    #[test]
    fn nomes_de_variaveis_secretas_sao_reconhecidos() {
        assert!(is_secret_env_name("MARITACA_API_KEY"));
        assert!(is_secret_env_name("maritaca_api_key"));
        assert!(is_secret_env_name("NINHO_BASE_URL"));
        assert!(is_secret_env_name("ninho_api_key"));
        assert!(is_secret_env_name("NINHO_CONFIG"));
        assert!(!is_secret_env_name("PATH"));
        assert!(!is_secret_env_name("HOME"));
        assert!(!is_secret_env_name("NINHO"));
    }

    #[test]
    fn shell_sempre_remove_a_chave_da_api_do_ambiente() {
        let cmd = build_shell_command("echo ok");
        let removed: Vec<&std::ffi::OsStr> = cmd
            .get_envs()
            .filter(|(_, v)| v.is_none())
            .map(|(k, _)| k)
            .collect();
        assert!(
            removed
                .iter()
                .any(|k| k.to_string_lossy().eq_ignore_ascii_case("MARITACA_API_KEY")),
            "{removed:?}"
        );
        // Nenhuma variável NINHO_* do ambiente atual pode passar pelo filtro.
        for (k, v) in cmd.get_envs() {
            if let Some(value) = v {
                let name = k.to_string_lossy();
                assert!(!is_secret_env_name(&name), "{name} = {value:?}");
            }
        }
    }

    #[test]
    fn shell_timeout_encerra_arvore_de_processos() {
        let (dir, ctx) = setup();
        let marker = dir.path().join("neto.txt");
        #[cfg(windows)]
        let cmd = "Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 3; Set-Content -Path neto.txt -Value vivo' -WindowStyle Hidden; Start-Sleep -Seconds 30";
        #[cfg(not(windows))]
        let cmd = "(sleep 3; echo vivo > neto.txt) & sleep 30";

        let start = Instant::now();
        let res = execute_tool("shell", &json!({"command": cmd, "timeout_secs": 2}), &ctx);
        assert!(!res.success);
        assert!(res.content.contains("tempo esgotado"), "{}", res.content);
        assert!(start.elapsed() < Duration::from_secs(8));

        // O processo neto tentaria escrever o marcador ~3 s após o início.
        thread::sleep(Duration::from_millis(4500));
        assert!(
            !marker.exists(),
            "o processo neto sobreviveu ao timeout e escreveu {}",
            marker.display()
        );
    }
}
