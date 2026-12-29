//! Ferramentas locais do agente: read, write, edit, list/glob, grep e shell.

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

const MAX_READ_LINES_DEFAULT: usize = 2000;
const MAX_READ_LINES_HARD: usize = 5000;
const MAX_LIST_ENTRIES: usize = 500;
const MAX_GREP_MATCHES: usize = 200;
const MAX_OUTPUT_CHARS: usize = 60_000;
const MAX_GREP_FILE_BYTES: u64 = 2_000_000;
const MAX_SHELL_TIMEOUT_SECS: u64 = 600;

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

/// Caminho relativo ao diretório de trabalho, com barras normais.
pub fn display_path(cwd: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(cwd).unwrap_or(path);
    rel.to_string_lossy().replace('\\', "/")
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
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ToolOutcome::err(format!("Arquivo não encontrado: {shown}"));
        }
        Err(e) => return ToolOutcome::err(format!("Não foi possível ler {shown}: {e}")),
    };
    if path.is_dir() {
        return ToolOutcome::err(format!(
            "{shown} é um diretório; use a ferramenta list para ver seu conteúdo."
        ));
    }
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
    use std::fmt::Write as _;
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
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ToolOutcome::err(format!("Arquivo não encontrado: {shown}"));
        }
        Err(e) => return ToolOutcome::err(format!("Não foi possível ler {shown}: {e}")),
    };
    if bytes.contains(&0) {
        return ToolOutcome::err(format!("{shown} parece ser um arquivo binário."));
    }
    let content = String::from_utf8_lossy(&bytes).into_owned();
    let mut old = old_string.clone();
    let mut new = new_string.clone();
    let mut count = content.matches(old.as_str()).count();
    if count == 0 && content.contains("\r\n") && !old.contains('\n') {
        // old_string de uma linha só pode não bater com um arquivo com quebras CRLF.
        let crlf_old = old.replace("\r\n", "\n").replace('\n', "\r\n");
        let crlf_new = new.replace("\r\n", "\n").replace('\n', "\r\n");
        let crlf_count = content.matches(crlf_old.as_str()).count();
        if crlf_count > 0 {
            old = crlf_old;
            new = crlf_new;
            count = crlf_count;
        }
    }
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
        let base_str = base.to_string_lossy().replace('\\', "/");
        let full = if Path::new(&pattern).is_absolute() {
            pattern.replace('\\', "/")
        } else {
            format!(
                "{}/{}",
                base_str.trim_end_matches('/'),
                pattern.trim_start_matches('/')
            )
        };
        let entries = match glob::glob(&full) {
            Ok(paths) => paths,
            Err(e) => return ToolOutcome::err(format!("Padrão glob inválido \"{pattern}\": {e}")),
        };
        let mut found: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            if entry.is_file() {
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
        let walker = WalkBuilder::new(&root).build();
        for entry in walker.flatten() {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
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
    cmd
}

#[cfg(not(windows))]
fn build_shell_command(command: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.arg("-c").arg(command);
    cmd
}

struct RawShellOutput {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    exit_code: Option<i32>,
    timed_out: bool,
}

fn run_shell_raw(command: &str, cwd: &Path, timeout: Duration) -> Result<RawShellOutput, String> {
    let mut cmd = build_shell_command(command);
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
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
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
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

/// Prévia para o pedido de confirmação (write/edit/shell).
pub fn preview_call(name: &str, args: &Value) -> String {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    let mut lines: Vec<String> = Vec::new();
    match name {
        "write" => {
            let content = s("content");
            let all: Vec<&str> = content.lines().collect();
            for line in all.iter().take(10) {
                lines.push(format!("+ {}", truncate_line(line, 160)));
            }
            if all.len() > 10 {
                lines.push(format!("  … ({} linhas no total)", all.len()));
            }
            if content.is_empty() {
                lines.push("  (arquivo vazio)".to_string());
            }
        }
        "edit" => {
            for line in s("old_string").lines().take(8) {
                lines.push(format!("- {}", truncate_line(line, 160)));
            }
            for line in s("new_string").lines().take(8) {
                lines.push(format!("+ {}", truncate_line(line, 160)));
            }
        }
        "shell" => {
            let command = s("command");
            let all: Vec<&str> = command.lines().collect();
            for line in all.iter().take(8) {
                lines.push(format!("$ {}", truncate_line(line, 160)));
            }
            if all.len() > 8 {
                lines.push(format!("  … ({} linhas no total)", all.len()));
            }
        }
        _ => {}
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
        let cwd = Path::new("/proj");
        let desc = describe_call("shell", &json!({"command": "cargo test\ncargo build"}), cwd);
        assert_eq!(desc, "shell cargo test");
        let prev = preview_call("shell", &json!({"command": "cargo test\ncargo build"}));
        assert!(prev.contains("$ cargo test\n$ cargo build"));

        let prev = preview_call(
            "edit",
            &json!({"path": "a.rs", "old_string": "velho", "new_string": "novo"}),
        );
        assert!(prev.contains("- velho"));
        assert!(prev.contains("+ novo"));

        let prev = preview_call("write", &json!({"path": "a.txt", "content": "um\ndois"}));
        assert!(prev.contains("+ um"));
        assert!(prev.contains("+ dois"));

        assert_eq!(
            describe_call("read", &json!({"path": "./src/main.rs"}), cwd),
            "read src/main.rs"
        );
        assert_eq!(
            describe_call("read", &json!({"path": "/proj/src/main.rs"}), cwd),
            "read src/main.rs"
        );
        assert_eq!(
            describe_call("grep", &json!({"pattern": "fn main", "path": "src"}), cwd),
            "grep \"fn main\" em src"
        );
        assert_eq!(
            describe_call("list", &json!({"pattern": "*.md"}), cwd),
            "list . *.md"
        );
    }
}
