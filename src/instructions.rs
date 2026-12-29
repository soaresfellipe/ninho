//! Montagem das instruções do sistema e leitura de `AGENTS.md` do projeto.

use std::fs;
use std::path::{Path, PathBuf};

const AGENTS_FILE_NAME: &str = "AGENTS.md";
const MAX_AGENTS_BYTES: u64 = 64 * 1024;

/// Procura `AGENTS.md` no diretório informado e nos diretórios acima, até a raiz.
/// Retorna do mais distante para o mais próximo (o mais próximo tem prioridade).
pub fn find_agents_files(start: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut current = Some(start);
    while let Some(dir) = current {
        let candidate = dir.join(AGENTS_FILE_NAME);
        if candidate.is_file() {
            found.push(candidate);
        }
        current = dir.parent();
    }
    found.reverse();
    found
}

/// Lê os arquivos `AGENTS.md` encontrados. Arquivos ilegíveis são ignorados.
pub fn load_agents_instructions(start: &Path) -> Vec<(PathBuf, String)> {
    let mut out = Vec::new();
    for path in find_agents_files(start) {
        match fs::metadata(&path) {
            Ok(meta) if meta.len() > MAX_AGENTS_BYTES => {
                if let Ok(text) = fs::read_to_string(&path) {
                    let mut truncated: String =
                        text.chars().take(MAX_AGENTS_BYTES as usize).collect();
                    truncated.push_str("\n… (AGENTS.md truncado)");
                    out.push((path, truncated));
                }
            }
            _ => {
                if let Ok(text) = fs::read_to_string(&path) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        out.push((path, trimmed.to_string()));
                    }
                }
            }
        }
    }
    out
}

fn shell_description() -> &'static str {
    if cfg!(windows) {
        "PowerShell no Windows"
    } else {
        "sh no Linux/macOS"
    }
}

/// Monta as instruções do sistema enviadas em `instructions` a cada chamada.
pub fn build_instructions(cwd: &Path, agents: &[(PathBuf, String)]) -> String {
    let mut out = String::new();
    out.push_str(
        "Você é o ninho, um agente de código que trabalha no terminal, dentro do diretório do projeto do usuário.\n\n",
    );
    out.push_str("## Como trabalhar\n\
- Use as ferramentas para explorar o projeto antes de propor ou fazer alterações: leia os arquivos relevantes, procure por símbolos com grep e liste arquivos com list.\n\
- Para criar um arquivo novo ou reescrever um arquivo inteiro, use write. Para mudanças pontuais em arquivos existentes, prefira edit com um trecho exato e único.\n\
- Caminhos relativos são resolvidos a partir do diretório de trabalho. Use barras normais (/) nos caminhos.\n\
- Use shell para rodar testes, linters, compiladores e comandos do projeto. Comandos interativos não funcionam.\n\
- write, edit e shell pedem confirmação do usuário, a menos que o modo automático esteja ativo. Se o usuário negar uma ação, não insista: explique e proponha outra abordagem.\n\
- Nunca invente o conteúdo de arquivos nem resultados de comandos: verifique com as ferramentas.\n\
- Se uma ferramenta retornar erro, leia a mensagem com atenção e corrija antes de repetir a mesma ação.\n\
- Não leia nem modifique arquivos de credenciais (como .env, chaves SSH ou configurações pessoais) sem necessidade explícita.\n\
- Ao terminar a tarefa, responda de forma breve e objetiva: o que foi feito, quais arquivos foram criados ou alterados e o resultado de testes ou comandos importantes.\n\
- Responda no idioma do usuário (normalmente português do Brasil).\n\n",
    );
    out.push_str("## Ambiente\n");
    out.push_str(&format!("- Diretório de trabalho: {}\n", cwd.display()));
    out.push_str(&format!(
        "- Sistema operacional: {}\n",
        std::env::consts::OS
    ));
    out.push_str(&format!(
        "- Shell da ferramenta shell: {}\n",
        shell_description()
    ));
    if !agents.is_empty() {
        out.push_str("\n## Instruções do projeto (AGENTS.md)\n");
        out.push_str(
            "Siga estas instruções do projeto; elas têm prioridade sobre hábitos gerais.\n",
        );
        for (path, content) in agents {
            out.push_str(&format!(
                "\n<AGENTS.md caminho=\"{}\">\n{}\n</AGENTS.md>\n",
                path.display(),
                content
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encontra_agents_md_no_diretorio_e_acima() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let sub = root.join("app/src");
        fs::create_dir_all(&sub).unwrap();
        fs::write(root.join("AGENTS.md"), "regra da raiz").unwrap();
        fs::write(root.join("app/AGENTS.md"), "regra do app").unwrap();

        let found = find_agents_files(&sub);
        assert_eq!(found.len(), 2);
        // do mais distante para o mais próximo: raiz primeiro, depois app/
        assert_eq!(found[0], root.join("AGENTS.md"));
        assert_eq!(found[1], root.join("app").join("AGENTS.md"));

        let loaded = load_agents_instructions(&sub);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].1, "regra da raiz");
        assert_eq!(loaded[1].1, "regra do app");
    }

    #[test]
    fn sem_agents_md_retorna_vazio() {
        let dir = tempfile::tempdir().unwrap();
        assert!(find_agents_files(dir.path()).is_empty());
    }

    #[test]
    fn instrucoes_incluem_agents_e_ambiente() {
        let dir = tempfile::tempdir().unwrap();
        let instructions = build_instructions(
            dir.path(),
            &[(PathBuf::from("AGENTS.md"), "Use tabs.".to_string())],
        );
        assert!(instructions.contains("ninho"));
        assert!(instructions.contains("Use tabs."));
        assert!(instructions.contains(&dir.path().display().to_string()));
        assert!(instructions.contains("Shell da ferramenta shell"));
        assert!(instructions.contains("AGENTS.md"));
    }
}
