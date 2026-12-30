//! Comandos `/`, autocompletar de comandos e de arquivos (`@`) e navegação
//! de menus (lista de completude e menu de confirmação).

use std::path::Path;

/// Opções do menu de confirmação (a ordem é a exibida na tela).
pub const APPROVAL_OPTIONS: [&str; 3] = ["Sim", "Sim, liberar nesta sessão", "Não"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandSpec {
    pub name: &'static str,
    pub aliases: &'static [&'static str],
    pub args: &'static str,
    pub summary: &'static str,
}

pub const COMMANDS: &[CommandSpec] = &[
    CommandSpec {
        name: "/ajuda",
        aliases: &["/help", "/?"],
        args: "",
        summary: "mostra a ajuda e os atalhos",
    },
    CommandSpec {
        name: "/modelo",
        aliases: &["/model"],
        args: "[nome]",
        summary: "mostra ou troca o modelo da sessão",
    },
    CommandSpec {
        name: "/esforco",
        aliases: &["/effort"],
        args: "[nivel]",
        summary: "mostra ou define o esforço de raciocínio",
    },
    CommandSpec {
        name: "/raciocinio",
        aliases: &["/reasoning"],
        args: "",
        summary: "mostra ou oculta o raciocínio do modelo",
    },
    CommandSpec {
        name: "/auto",
        aliases: &[],
        args: "",
        summary: "liga ou desliga a aprovação automática",
    },
    CommandSpec {
        name: "/mouse",
        aliases: &[],
        args: "",
        summary: "liga ou desliga a captura do mouse para copiar texto",
    },
    CommandSpec {
        name: "/custo",
        aliases: &["/stats"],
        args: "",
        summary: "mostra tokens e custo estimado da sessão",
    },
    CommandSpec {
        name: "/compactar",
        aliases: &[],
        args: "[foco]",
        summary: "resume os turnos antigos e preserva os recentes",
    },
    CommandSpec {
        name: "/sessoes",
        aliases: &[],
        args: "[número]",
        summary: "lista ou retoma as sessões desta pasta",
    },
    CommandSpec {
        name: "/nova",
        aliases: &[],
        args: "",
        summary: "inicia outra conversa sem apagar a anterior",
    },
    CommandSpec {
        name: "/limpar",
        aliases: &["/clear"],
        args: "",
        summary: "limpa a tela e começa uma conversa nova",
    },
    CommandSpec {
        name: "/sair",
        aliases: &["/exit", "/quit"],
        args: "",
        summary: "encerra o ninho",
    },
];

/// Normaliza o nome do comando para comparação (minúsculas).
fn lower(s: &str) -> String {
    s.to_lowercase()
}

impl CommandSpec {
    pub fn takes_args(&self) -> bool {
        !self.args.is_empty()
    }

    pub fn display(&self) -> String {
        if self.args.is_empty() {
            self.name.to_string()
        } else {
            format!("{} {}", self.name, self.args)
        }
    }
}

/// Filtra comandos pelo texto digitado depois de `/`.
/// Sem texto, devolve todos na ordem definida. Texto com espaço não abre menu.
pub fn filter_commands(query: &str) -> Vec<&'static CommandSpec> {
    if query.chars().any(char::is_whitespace) {
        return Vec::new();
    }
    let q = lower(query);
    let q = q.strip_prefix('/').unwrap_or(&q);
    if q.is_empty() {
        return COMMANDS.iter().collect();
    }
    let mut matches: Vec<(u8, usize, &'static CommandSpec)> = Vec::new();
    for (idx, cmd) in COMMANDS.iter().enumerate() {
        let name = cmd.name.trim_start_matches('/').to_lowercase();
        let score = if name.starts_with(q) {
            Some(0)
        } else if cmd
            .aliases
            .iter()
            .any(|a| a.trim_start_matches('/').to_lowercase().starts_with(q))
        {
            Some(1)
        } else if cmd.summary.to_lowercase().contains(q) {
            Some(2)
        } else {
            None
        };
        if let Some(score) = score {
            matches.push((score, idx, cmd));
        }
    }
    matches.sort_by_key(|(score, idx, _)| (*score, *idx));
    matches.into_iter().map(|(_, _, cmd)| cmd).collect()
}

/// Trecho do texto sob o cursor que pode ser autocompletado.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trigger {
    /// Início do token no texto (inclui `/` ou `@`).
    pub start: usize,
    /// Fim do token no texto (exclusivo).
    pub end: usize,
    /// Texto digitado depois do gatilho até o cursor.
    pub query: String,
    pub kind: TriggerKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriggerKind {
    Slash,
    At,
}

/// Encontra o token em edição: do último espaço antes do cursor até o próximo
/// espaço depois do cursor.
fn token_bounds(text: &str, cursor: usize) -> (usize, usize) {
    let cursor = cursor.min(text.len());
    let before = &text[..cursor];
    let start = before
        .char_indices()
        .rev()
        .find(|(_, c)| c.is_whitespace())
        .map(|(i, c)| i + c.len_utf8())
        .unwrap_or(0);
    let end = text[cursor..]
        .char_indices()
        .find(|(_, c)| c.is_whitespace())
        .map(|(i, _)| cursor + i)
        .unwrap_or(text.len());
    (start, end)
}

/// Gatilho `/` quando o token atual começa com `/`.
pub fn slash_trigger(text: &str, cursor: usize) -> Option<Trigger> {
    let (start, end) = token_bounds(text, cursor);
    let token_before_cursor = &text[start..cursor.min(text.len())];
    if !token_before_cursor.starts_with('/') {
        return None;
    }
    let query = token_before_cursor[1..].to_string();
    if query.chars().any(char::is_whitespace) {
        return None;
    }
    Some(Trigger {
        start,
        end,
        query,
        kind: TriggerKind::Slash,
    })
}

/// Gatilho `@` quando o token atual começa com `@`.
pub fn at_trigger(text: &str, cursor: usize) -> Option<Trigger> {
    let (start, end) = token_bounds(text, cursor);
    let token_before_cursor = &text[start..cursor.min(text.len())];
    if !token_before_cursor.starts_with('@') {
        return None;
    }
    let query = token_before_cursor[1..].to_string();
    Some(Trigger {
        start,
        end,
        query,
        kind: TriggerKind::At,
    })
}

/// Item da lista de autocompletar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuItem {
    Command {
        name: String,
        args: String,
        summary: String,
        takes_args: bool,
    },
    File {
        path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MenuState {
    pub kind: TriggerKind,
    pub items: Vec<MenuItem>,
    pub selected: usize,
    pub trigger: Trigger,
}

impl MenuState {
    pub fn move_selection(&mut self, delta: isize) {
        if self.items.is_empty() {
            return;
        }
        self.selected = move_selection(self.selected, self.items.len(), delta);
    }

    pub fn selected_item(&self) -> Option<&MenuItem> {
        self.items.get(self.selected)
    }
}

/// Move a seleção em lista circular.
pub fn move_selection(current: usize, len: usize, delta: isize) -> usize {
    if len == 0 {
        return 0;
    }
    let len_i = len as isize;
    let next = (current as isize + delta).rem_euclid(len_i);
    next as usize
}

/// Monta o menu de autocompletar para o texto e cursor atuais.
pub fn build_menu(text: &str, cursor: usize, files: &[String]) -> Option<MenuState> {
    if let Some(trigger) = slash_trigger(text, cursor) {
        let specs = filter_commands(&trigger.query);
        if specs.is_empty() {
            return None;
        }
        let items = specs
            .into_iter()
            .map(|c| MenuItem::Command {
                name: c.name.to_string(),
                args: c.args.to_string(),
                summary: c.summary.to_string(),
                takes_args: c.takes_args(),
            })
            .collect();
        return Some(MenuState {
            kind: TriggerKind::Slash,
            items,
            selected: 0,
            trigger,
        });
    }
    if let Some(trigger) = at_trigger(text, cursor)
        && !files.is_empty()
    {
        let matched = file_matches(files, &trigger.query, 12);
        if matched.is_empty() {
            return None;
        }
        return Some(MenuState {
            kind: TriggerKind::At,
            items: matched
                .into_iter()
                .map(|path| MenuItem::File { path })
                .collect(),
            selected: 0,
            trigger,
        });
    }
    None
}

/// Filtra e ordena arquivos para o `@`: primeiro quem tem o nome começando
/// pela busca, depois caminho começando, depois qualquer ocorrência.
pub fn file_matches(files: &[String], query: &str, limit: usize) -> Vec<String> {
    let q = query.trim().replace('\\', "/").to_lowercase();
    let q = q.strip_prefix("./").unwrap_or(&q).to_string();
    let mut scored: Vec<(u8, usize, usize, &String)> = Vec::new();
    for (idx, path) in files.iter().enumerate() {
        let lower_path = path.to_lowercase();
        let name = lower_path.rsplit('/').next().unwrap_or(&lower_path);
        let score = if q.is_empty() || name.starts_with(&q) {
            Some(0)
        } else if lower_path.starts_with(&q) {
            Some(1)
        } else if name.contains(&q) {
            Some(2)
        } else if lower_path.contains(&q) {
            Some(3)
        } else {
            None
        };
        if let Some(score) = score {
            scored.push((score, lower_path.len(), idx, path));
        }
    }
    scored.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2)));
    scored
        .into_iter()
        .take(limit)
        .map(|(_, _, _, p)| p.clone())
        .collect()
}

/// Aplica um autocompletar substituindo o token do gatilho.
pub fn apply_completion(text: &str, trigger: &Trigger, replacement: &str) -> (String, usize) {
    let start = trigger.start.min(text.len());
    let end = trigger.end.min(text.len()).max(start);
    let mut out = String::with_capacity(text.len() + replacement.len());
    out.push_str(&text[..start]);
    out.push_str(replacement);
    out.push_str(&text[end..]);
    let cursor = start + replacement.len();
    (out, cursor)
}

/// Lista arquivos do projeto para o autocompletar `@`, respeitando `.gitignore`
/// mesmo fora de um repositório git.
pub fn collect_project_files(cwd: &Path, limit: usize) -> Vec<String> {
    const SKIP_DIRS: &[&str] = &[
        ".git",
        "node_modules",
        "target",
        "vendor",
        "Pods",
        ".venv",
        "venv",
        "__pycache__",
        "dist",
        "build",
        "out",
        "coverage",
        ".next",
        ".cache",
        ".turbo",
        ".gradle",
        ".idea",
        ".vscode",
        ".terraform",
        "bower_components",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
    ];
    let mut files = Vec::new();
    let root = cwd.to_path_buf();
    let walker = ignore::WalkBuilder::new(cwd)
        .hidden(false)
        .follow_links(false)
        .git_global(false)
        .require_git(false)
        .filter_entry(move |entry| {
            // A raiz não é podada mesmo que se chame "target", "build" etc.
            if entry.path() != root && entry.file_type().is_some_and(|t| t.is_dir()) {
                let name = entry.file_name().to_string_lossy();
                !SKIP_DIRS.contains(&name.as_ref())
            } else {
                true
            }
        })
        .build();
    for entry in walker.flatten() {
        if files.len() >= limit {
            break;
        }
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(cwd) else {
            continue;
        };
        let shown = rel.to_string_lossy().replace('\\', "/");
        if !shown.is_empty() {
            files.push(shown);
        }
    }
    files.sort();
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comandos_tem_nomes_em_minusculas_e_sem_duplicatas() {
        let mut names: Vec<&str> = COMMANDS.iter().map(|c| c.name).collect();
        names.sort_unstable();
        let before = names.len();
        names.dedup();
        assert_eq!(names.len(), before);
        for cmd in COMMANDS {
            assert_eq!(cmd.name, cmd.name.to_lowercase(), "{}", cmd.name);
            assert!(cmd.name.starts_with('/'));
        }
        assert!(COMMANDS.iter().any(|c| c.name == "/mouse"));
    }

    #[test]
    fn filtro_de_comandos_por_prefixo_alias_e_resumo() {
        let all = filter_commands("");
        assert_eq!(all.len(), COMMANDS.len());
        let prefix = filter_commands("mo");
        assert_eq!(prefix[0].name, "/modelo");
        let alias = filter_commands("clear");
        assert!(alias.iter().any(|c| c.name == "/limpar"));
        let by_summary = filter_commands("mouse");
        assert!(by_summary.iter().any(|c| c.name == "/mouse"));
        // Com espaço (argumentos digitados) não abre menu.
        assert!(filter_commands("modelo S5").is_empty());
        assert!(filter_commands("zzzzz").is_empty());
    }

    #[test]
    fn gatilho_barra_no_inicio_e_no_meio_do_texto() {
        let t = slash_trigger("/esf", 4).unwrap();
        assert_eq!(t.kind, TriggerKind::Slash);
        assert_eq!((t.start, t.end, t.query.as_str()), (0, 4, "esf"));
        let mid = "explique /esf agora";
        let t = slash_trigger(mid, 13).unwrap();
        assert_eq!((t.start, t.end, t.query.as_str()), (9, 13, "esf"));
        assert!(slash_trigger("sem barra", 4).is_none());
        assert!(slash_trigger("/modelo S5", 10).is_none());
    }

    #[test]
    fn gatilho_arroba_detecta_token() {
        let text = "leia @src/ma";
        let t = at_trigger(text, text.len()).unwrap();
        assert_eq!(t.kind, TriggerKind::At);
        assert_eq!(t.query, "src/ma");
        assert_eq!(&text[t.start..t.end], "@src/ma");
        assert!(at_trigger("email@exemplo.com", 17).is_none());
        let t2 = at_trigger("veja @", 6).unwrap();
        assert_eq!(t2.query, "");
    }

    #[test]
    fn completar_comando_sem_argumentos_nao_pede_espaco() {
        let menu = build_menu("/aju", 4, &[]).unwrap();
        let item = menu.selected_item().unwrap();
        assert_eq!(
            item,
            &MenuItem::Command {
                name: "/ajuda".into(),
                args: "".into(),
                summary: "mostra a ajuda e os atalhos".into(),
                takes_args: false,
            }
        );

        let menu = build_menu("/mod", 4, &[]).unwrap();
        assert_eq!(
            menu.selected_item(),
            Some(&MenuItem::Command {
                name: "/modelo".into(),
                args: "[nome]".into(),
                summary: "mostra ou troca o modelo da sessão".into(),
                takes_args: true,
            })
        );
    }

    #[test]
    fn aplicar_completar_substitui_apenas_o_token() {
        let text = "explique /esf agora";
        let trigger = slash_trigger(text, 13).unwrap();
        let (new_text, cursor) = apply_completion(text, &trigger, "/esforco");
        assert_eq!(new_text, "explique /esforco agora");
        assert_eq!(cursor, 17);
        let text = "leia @sr";
        let trigger = at_trigger(text, text.len()).unwrap();
        let (new_text, cursor) = apply_completion(text, &trigger, "@src/main.rs ");
        assert_eq!(new_text, "leia @src/main.rs ");
        assert_eq!(cursor, new_text.len());
    }

    #[test]
    fn arquivos_sao_ordenados_por_relevancia() {
        let files: Vec<String> = [
            "src/utils/main_helper.rs",
            "docs/main.md",
            "src/main.rs",
            "README.md",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let matches = file_matches(&files, "main", 10);
        assert_eq!(
            matches,
            vec!["src/main.rs", "docs/main.md", "src/utils/main_helper.rs"]
        );
        let limited = file_matches(&files, "", 2);
        assert_eq!(limited.len(), 2);
        let sub = file_matches(&files, "utils", 10);
        assert_eq!(sub, vec!["src/utils/main_helper.rs"]);
    }

    #[test]
    fn menu_arroba_com_lista_de_arquivos() {
        let files = vec!["src/main.rs".to_string(), "src/lib.rs".to_string()];
        let text = "leia @li";
        let menu = build_menu(text, text.len(), &files).unwrap();
        assert_eq!(menu.kind, TriggerKind::At);
        assert_eq!(
            menu.selected_item(),
            Some(&MenuItem::File {
                path: "src/lib.rs".into()
            })
        );
        let trigger = menu.trigger.clone();
        let (new_text, _) = apply_completion(text, &trigger, "@src/lib.rs ");
        assert_eq!(new_text, "leia @src/lib.rs ");
    }

    #[test]
    fn selecao_circular_do_menu() {
        assert_eq!(move_selection(0, 3, -1), 2);
        assert_eq!(move_selection(2, 3, 1), 0);
        assert_eq!(move_selection(1, 3, 1), 2);
        assert_eq!(move_selection(0, 0, 1), 0);
        let mut menu = build_menu("/", 1, &[]).unwrap();
        menu.move_selection(-1);
        assert_eq!(menu.selected, menu.items.len() - 1);
        menu.move_selection(1);
        assert_eq!(menu.selected, 0);
    }

    #[test]
    fn coleta_de_arquivos_ignora_diretorios_pesados() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::create_dir_all(dir.path().join("node_modules/x")).unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(dir.path().join("README.md"), "# oi").unwrap();
        std::fs::write(dir.path().join("node_modules/x/i.js"), "x").unwrap();
        std::fs::write(dir.path().join(".git/HEAD"), "ref").unwrap();
        let files = collect_project_files(dir.path(), 100);
        assert_eq!(files, vec!["README.md", "src/main.rs"]);
    }

    #[test]
    fn coleta_mostra_dotfiles_e_respeita_gitignore_fora_de_repositorio() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".github/workflows")).unwrap();
        std::fs::write(dir.path().join(".gitignore"), "ignorado.txt\n").unwrap();
        std::fs::write(dir.path().join("ignorado.txt"), "x").unwrap();
        std::fs::write(dir.path().join("mantido.txt"), "x").unwrap();
        std::fs::write(dir.path().join(".env.example"), "CHAVE=\n").unwrap();
        std::fs::write(dir.path().join(".github/workflows/ci.yml"), "on: push\n").unwrap();
        let files = collect_project_files(dir.path(), 100);
        assert!(files.contains(&".env.example".to_string()), "{files:?}");
        assert!(
            files.contains(&".github/workflows/ci.yml".to_string()),
            "{files:?}"
        );
        assert!(files.contains(&"mantido.txt".to_string()), "{files:?}");
        assert!(!files.contains(&"ignorado.txt".to_string()), "{files:?}");
    }

    #[test]
    fn coleta_nao_poda_a_raiz_com_nome_de_diretorio_ignorado() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("target");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/lib.rs"), "pub fn x() {}").unwrap();
        let files = collect_project_files(&root, 100);
        assert_eq!(files, vec!["src/lib.rs"]);
    }
}
