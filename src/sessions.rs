//! Histórico local, com um registro confirmado por linha.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::agent::SessionStats;
use crate::client::message_text_from_output;
use crate::sanitize::sanitize_terminal;

const VERSION: u32 = 1;
const RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Serialize, Deserialize)]
struct Header {
    version: u32,
    project: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub(crate) enum Record {
    Append {
        items: Vec<Value>,
        stats: Option<SessionStats>,
        model: Option<String>,
    },
    DiscardReasoning {
        before: usize,
    },
    Compact {
        removed: usize,
        summary: Value,
        stats: SessionStats,
        model: String,
    },
    Truncate {
        len: usize,
        stats: SessionStats,
    },
}

pub(crate) struct SavedSession {
    pub(crate) journal: Journal,
    pub(crate) history: Vec<Value>,
    pub(crate) stats: SessionStats,
    pub(crate) model: Option<String>,
    pub(crate) transcript: Option<Vec<Value>>,
}

pub struct SessionEntry {
    path: PathBuf,
    pub updated: SystemTime,
    pub preview: String,
}

pub fn format_session_entries(entries: &[SessionEntry]) -> String {
    use std::fmt::Write as _;
    let mut text = String::from("Sessões desta pasta (mais recente primeiro):");
    for (index, entry) in entries.iter().enumerate() {
        let _ = write!(
            text,
            "\n  {}. {} · {}",
            index + 1,
            relative_time(entry.updated),
            sanitize_terminal(&entry.preview)
        );
    }
    text
}

fn relative_time(updated: SystemTime) -> String {
    let elapsed = SystemTime::now()
        .duration_since(updated)
        .unwrap_or_default();
    let minutes = elapsed.as_secs() / 60;
    if minutes < 1 {
        "agora mesmo".to_string()
    } else if minutes < 60 {
        format!("há {minutes} min")
    } else if minutes < 24 * 60 {
        format!("há {} h", minutes / 60)
    } else {
        format!("há {} dias", minutes / (24 * 60))
    }
}

pub fn session_choice<'a>(
    choice: &str,
    entries: &'a [SessionEntry],
) -> io::Result<&'a SessionEntry> {
    choice
        .parse::<usize>()
        .ok()
        .and_then(|number| number.checked_sub(1))
        .and_then(|index| entries.get(index))
        .ok_or_else(|| io::Error::other("número de sessão inválido."))
}

/// Mensagens visíveis da conversa, sem argumentos de ferramentas nem blobs da API.
pub fn conversation_messages(history: &[Value]) -> impl Iterator<Item = (bool, String)> + '_ {
    history
        .iter()
        .filter_map(|item| match item["role"].as_str()? {
            "user" => item["content"].as_str().map(|text| (true, text.to_owned())),
            "assistant" => {
                let text = message_text_from_output(std::slice::from_ref(item));
                (!text.is_empty()).then_some((false, text))
            }
            _ => None,
        })
}

pub struct SessionStore {
    root: PathBuf,
    project: PathBuf,
    api_key: Option<String>,
}

impl SessionStore {
    pub fn new(root: PathBuf, project: &Path, api_key: Option<String>) -> io::Result<Self> {
        Ok(Self {
            root,
            project: project.canonicalize()?,
            api_key: api_key.filter(|key| !key.is_empty()),
        })
    }

    pub(crate) fn create(&self, first: Record) -> io::Result<Journal> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&self.root)?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        for sequence in 0.. {
            let path = self.root.join(format!(
                "sessao-{:032x}-{:08x}-{sequence}.jsonl",
                now.as_nanos(),
                std::process::id()
            ));
            let file = match options.open(&path) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            };
            lock(&file)?;
            let mut journal = Journal {
                path: path.clone(),
                file,
                valid_end: 0,
                failed: false,
            };
            let mut bytes = encode(&Header {
                version: VERSION,
                project: self.project.clone(),
            })?;
            bytes.extend(encode(&self.redact_record(first))?);
            journal.write(&bytes)?;
            #[cfg(unix)]
            File::open(&self.root)?.sync_all()?;
            return Ok(journal);
        }
        unreachable!()
    }

    /// Lista as sessões disponíveis nesta pasta. Uma sessão em uso não pode ser aberta duas vezes.
    pub fn list(&self) -> io::Result<Vec<SessionEntry>> {
        let mut entries = Vec::new();
        for path in session_paths(&self.root)? {
            let Some(file) = available_file(&path) else {
                continue;
            };
            let updated = file.metadata()?.modified()?;
            let mut reader = BufReader::new(file);
            let Some(header) = header(&mut reader)? else {
                continue;
            };
            if header.project != self.project {
                continue;
            }
            let Ok(Some(Record::Append { items, .. })) = read_record(&mut reader) else {
                continue;
            };
            let preview_source = items
                .iter()
                .find_map(|item| {
                    (item["role"] == "user")
                        .then(|| item["content"].as_str())
                        .flatten()
                })
                .unwrap_or("Sem mensagem")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            let mut preview: String = preview_source.chars().take(90).collect();
            if preview_source.chars().count() > 90 {
                preview.push('…');
            }
            entries.push(SessionEntry {
                path,
                updated,
                preview,
            });
        }
        entries.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| b.path.cmp(&a.path)));
        Ok(entries)
    }

    pub(crate) fn open(&self, entry: &SessionEntry) -> io::Result<SavedSession> {
        let file = open_session_file(&entry.path)?
            .ok_or_else(|| io::Error::other("a sessão está em uso ou foi removida."))?;
        let mut reader = BufReader::new(file);
        if header(&mut reader)?.is_none_or(|header| header.project != self.project) {
            return Err(io::Error::other(
                "a sessão não pertence a esta pasta ou tem formato incompatível.",
            ));
        }
        let mut history = Vec::new();
        let mut transcript: Option<Vec<Value>> = None;
        let mut stats = SessionStats::new();
        let mut model = None;
        let end = loop {
            let position = reader.stream_position()?;
            match read_record(&mut reader)? {
                Some(Record::Append {
                    items,
                    stats: snapshot,
                    model: last_model,
                }) => {
                    if let Some(transcript) = &mut transcript {
                        transcript.extend(items.iter().cloned());
                    }
                    history.extend(items);
                    if let Some(snapshot) = snapshot {
                        stats = snapshot;
                    }
                    if last_model.is_some() {
                        model = last_model;
                    }
                }
                Some(Record::DiscardReasoning { before }) => {
                    discard_reasoning(&mut history, before)
                }
                Some(Record::Compact {
                    removed,
                    summary,
                    stats: snapshot,
                    model: name,
                }) => {
                    if removed == 0 || removed >= history.len() {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "compactação fora dos limites do histórico.",
                        ));
                    }
                    transcript.get_or_insert_with(|| history.clone());
                    history.splice(..removed, [summary]);
                    stats = snapshot;
                    model = Some(name);
                }
                Some(Record::Truncate {
                    len,
                    stats: snapshot,
                }) => {
                    // Invariante do alinhamento: o transcript lateral acompanha o
                    // histórico porque cada lote de Append mantém os itens de
                    // raciocínio imediatamente antes dos itens visíveis do mesmo
                    // passo, e Compact/DiscardReasoning removem das duas estruturas
                    // na mesma proporção. Um Truncate após um Compact remove o
                    // mesmo número de itens visíveis em cada uma.
                    if let Some(transcript) = &mut transcript {
                        transcript.truncate(
                            transcript
                                .len()
                                .saturating_sub(history.len().saturating_sub(len)),
                        );
                    }
                    history.truncate(len);
                    stats = snapshot;
                }
                None => break position,
            }
        };
        let mut file = reader.into_inner();
        // Uma queda pode deixar só parte da última linha; não altere os registros anteriores.
        if file.metadata()?.len() != end {
            file.set_len(end)?;
        }
        file.seek(io::SeekFrom::Start(end))?;
        Ok(SavedSession {
            journal: Journal {
                path: entry.path.clone(),
                file,
                valid_end: end,
                failed: false,
            },
            history,
            stats,
            model,
            transcript,
        })
    }

    fn redact_record(&self, mut record: Record) -> Record {
        if let Some(key) = &self.api_key {
            match &mut record {
                Record::Append { items, model, .. } => {
                    for item in items {
                        redact(item, key);
                    }
                    if let Some(model) = model {
                        *model = model.replace(key, "[chave omitida]");
                    }
                }
                Record::Compact { summary, model, .. } => {
                    redact(summary, key);
                    *model = model.replace(key, "[chave omitida]");
                }
                Record::DiscardReasoning { .. } | Record::Truncate { .. } => {}
            }
        }
        record
    }
}

pub(crate) fn discard_reasoning(history: &mut Vec<Value>, before: usize) {
    let mut index = 0;
    history.retain(|item| {
        let keep = index >= before || item["type"] != "reasoning";
        index += 1;
        keep
    });
}

/// Remove sessões inativas com mais de 30 dias, de qualquer pasta.
pub fn clean_old(root: &Path) -> io::Result<usize> {
    let mut removed = 0;
    let now = SystemTime::now();
    for path in session_paths(root)? {
        let Some(file) = available_file(&path) else {
            continue;
        };
        if now
            .duration_since(file.metadata()?.modified()?)
            .unwrap_or_default()
            <= RETENTION
        {
            continue;
        }
        let mut reader = BufReader::new(file);
        if header(&mut reader)?.is_some() {
            fs::remove_file(path)?;
            removed += 1;
        }
    }
    Ok(removed)
}

pub(crate) struct Journal {
    // Usado só pelos ganchos de teste que simulam e reparam a falha de escrita.
    #[cfg_attr(not(test), allow(dead_code))]
    path: PathBuf,
    file: File,
    /// Fim do último registro gravado com sucesso; base para descartar uma
    /// gravação pela metade e retomar sem reiniciar o processo.
    valid_end: u64,
    failed: bool,
}

impl Journal {
    pub(crate) fn append(&mut self, record: Record, store: &SessionStore) -> io::Result<()> {
        let bytes = encode(&store.redact_record(record))?;
        if self.failed {
            self.file.set_len(self.valid_end)?;
            self.file.seek(io::SeekFrom::Start(self.valid_end))?;
            self.failed = false;
        }
        self.write(&bytes)
    }

    fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let result = self
            .file
            .write_all(bytes)
            .and_then(|()| self.file.sync_data());
        match result {
            Ok(()) => {
                self.valid_end += bytes.len() as u64;
                Ok(())
            }
            Err(error) => {
                self.failed = true;
                let _ = self.file.set_len(self.valid_end);
                let _ = self.file.seek(io::SeekFrom::Start(self.valid_end));
                Err(error)
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn sabotage(&mut self) {
        self.file = OpenOptions::new().read(true).open(&self.path).unwrap();
    }

    #[cfg(test)]
    pub(crate) fn repair(&mut self) {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&self.path)
            .unwrap();
        lock(&file).unwrap();
        self.file = file;
        self.failed = true;
    }
}

fn lock(file: &File) -> io::Result<()> {
    fs2::FileExt::try_lock_exclusive(file)
}

/// Abre a sessão para leitura/escrita; `None` significa "em uso por outro
/// processo ou removida", e erros de abertura ou travamento são propagados.
fn open_session_file(path: &Path) -> io::Result<Option<File>> {
    let file = match OpenOptions::new().read(true).write(true).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    match lock(&file) {
        Ok(()) if path.is_file() => Ok(Some(file)),
        Ok(()) => Ok(None),
        Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// Como `open_session_file`, mas pula (em vez de propagar) arquivos que não
/// puderam ser abertos — por exemplo, bloqueados por outro programa no
/// Windows — para não derrubar a listagem ou a limpeza por causa de um.
fn available_file(path: &Path) -> Option<File> {
    open_session_file(path).ok().flatten()
}

fn session_paths(root: &Path) -> io::Result<Vec<PathBuf>> {
    let directory = match fs::read_dir(root) {
        Ok(directory) => directory,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut paths = Vec::new();
    for entry in directory {
        let entry = entry?;
        if entry.file_type()?.is_file()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with("sessao-") && name.ends_with(".jsonl"))
        {
            paths.push(entry.path());
        }
    }
    Ok(paths)
}

fn header(reader: &mut impl BufRead) -> io::Result<Option<Header>> {
    match read_record::<Header>(reader) {
        Ok(Some(header)) if header.version == VERSION => Ok(Some(header)),
        Ok(_) => Ok(None),
        Err(error) if error.kind() == io::ErrorKind::InvalidData => Ok(None),
        Err(error) => Err(error),
    }
}

fn read_record<T: DeserializeOwned>(reader: &mut impl BufRead) -> io::Result<Option<T>> {
    let mut line = Vec::new();
    reader.read_until(b'\n', &mut line)?;
    if line.last() != Some(&b'\n') {
        return Ok(None);
    }
    serde_json::from_slice(&line)
        .map(Some)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn encode(record: &impl Serialize) -> io::Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec(record)?;
    bytes.push(b'\n');
    Ok(bytes)
}

fn redact(value: &mut Value, key: &str) {
    match value {
        Value::String(text) if text.contains(key) => *text = text.replace(key, "[chave omitida]"),
        Value::Array(values) => values.iter_mut().for_each(|value| redact(value, key)),
        Value::Object(values) => {
            for (name, mut value) in std::mem::take(values) {
                redact(&mut value, key);
                values.insert(name.replace(key, "[chave omitida]"), value);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn prompt(content: &str) -> Record {
        Record::Append {
            items: vec![json!({"role": "user", "content": content})],
            stats: None,
            model: Some("S5-nano".into()),
        }
    }

    #[test]
    fn recupera_ultima_linha_incompleta_sem_perder_os_registros_confirmados() {
        let dir = tempfile::tempdir().unwrap();
        let store = SessionStore::new(dir.path().join("sessoes"), dir.path(), None).unwrap();
        drop(store.create(prompt("primeira mensagem")).unwrap());
        let entries = store.list().unwrap();
        let path = &entries[0].path;
        OpenOptions::new()
            .append(true)
            .open(path)
            .unwrap()
            .write_all(b"{\"event\":\"app")
            .unwrap();
        let mut saved = store.open(&entries[0]).unwrap();
        assert_eq!(saved.history[0]["content"], "primeira mensagem");
        assert!(store.open(&entries[0]).is_err());
        saved
            .journal
            .append(prompt("segunda mensagem"), &store)
            .unwrap();
        drop(saved);
        let saved = store.open(&entries[0]).unwrap();
        assert_eq!(saved.history.len(), 2);
        assert_eq!(saved.history[1]["content"], "segunda mensagem");
    }

    #[test]
    fn filtra_por_pasta_e_remove_apenas_sessoes_antigas_inativas() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sessoes");
        let another = dir.path().join("outro-projeto");
        fs::create_dir(&another).unwrap();
        let store = SessionStore::new(root.clone(), dir.path(), None).unwrap();
        let other = SessionStore::new(root.clone(), &another, None).unwrap();
        drop(store.create(prompt("antiga")).unwrap());
        drop(store.create(prompt("recente")).unwrap());
        drop(other.create(prompt("antiga de outra pasta")).unwrap());
        let active = other.create(prompt("em uso")).unwrap();
        let old = SystemTime::now() - RETENTION - Duration::from_secs(60);
        active.file.set_modified(old).unwrap();
        let entries = store.list().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].preview, "recente");
        assert_eq!(entries[1].preview, "antiga");
        let other_entries = other.list().unwrap();
        assert_eq!(other_entries.len(), 1);
        assert!(store.open(&other_entries[0]).is_err());
        for entry in [&entries[1], &other_entries[0]] {
            OpenOptions::new()
                .write(true)
                .open(&entry.path)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        let unrelated = root.join("sessao-nao-reconhecida.jsonl");
        fs::write(&unrelated, "não é uma sessão\n").unwrap();
        OpenOptions::new()
            .write(true)
            .open(&unrelated)
            .unwrap()
            .set_modified(old)
            .unwrap();
        assert_eq!(clean_old(&root).unwrap(), 2);
        assert_eq!(store.list().unwrap()[0].preview, "recente");
        assert!(unrelated.exists());
        assert!(other.list().unwrap().is_empty());
        drop(active);
        assert_eq!(other.list().unwrap()[0].preview, "em uso");
    }

    #[cfg(windows)]
    #[test]
    fn arquivo_bloqueado_por_outro_programa_nao_derruba_listagem_nem_limpeza() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sessoes");
        let store = SessionStore::new(root.clone(), dir.path(), None).unwrap();
        drop(store.create(prompt("bloqueada")).unwrap());
        drop(store.create(prompt("normal")).unwrap());
        let entries = store.list().unwrap();
        let bloqueada = entries
            .iter()
            .find(|entry| entry.preview == "bloqueada")
            .unwrap();
        // Handle sem compartilhamento: qualquer outra abertura falha no Windows.
        let _holder = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&bloqueada.path)
            .unwrap();

        let restantes = store.list().unwrap();
        assert_eq!(restantes.len(), 1);
        assert_eq!(restantes[0].preview, "normal");
        assert_eq!(clean_old(&root).unwrap(), 0);
        // Escolha explícita da sessão bloqueada continua falhando.
        assert!(store.open(bloqueada).is_err());
    }

    #[test]
    fn mantem_raciocinio_opaco_mas_remove_chave_dos_dados_salvos() {
        let dir = tempfile::tempdir().unwrap();
        let store =
            SessionStore::new(dir.path().into(), dir.path(), Some("chave-secreta".into())).unwrap();
        let mut journal = store.create(prompt("chave-secreta")).unwrap();
        journal
            .append(
                Record::Append {
                    items: vec![
                        json!({"type":"reasoning","encrypted_content":"blob-opaco","content":[]}),
                        json!({"type":"function_call","arguments":"{\"texto\":\"chave-secreta\"}"}),
                    ],
                    stats: None,
                    model: Some("S5".into()),
                },
                &store,
            )
            .unwrap();
        drop(journal);
        let entries = store.list().unwrap();
        assert!(
            !fs::read_to_string(&entries[0].path)
                .unwrap()
                .contains("chave-secreta")
        );
        let saved = store.open(&entries[0]).unwrap();
        assert_eq!(saved.history[1]["encrypted_content"], "blob-opaco");
        assert_eq!(saved.history[0]["content"], "[chave omitida]");
    }
}
