//! Configuração do ninho: padrões, arquivo TOML, variáveis de ambiente e flags da CLI.

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

use crate::usage::DEFAULT_BASE_URL;

pub const CONFIG_FILE_NAME: &str = "config.toml";
pub const DEFAULT_COMPACT_THRESHOLD_PERCENT: u8 = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasoningEffort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
}

impl ReasoningEffort {
    pub const ALL: [ReasoningEffort; 6] = [
        ReasoningEffort::None,
        ReasoningEffort::Minimal,
        ReasoningEffort::Low,
        ReasoningEffort::Medium,
        ReasoningEffort::High,
        ReasoningEffort::Xhigh,
    ];

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "none" | "nenhum" | "off" | "desligado" => Some(Self::None),
            "minimal" | "minimo" | "mínimo" => Some(Self::Minimal),
            "low" | "baixo" => Some(Self::Low),
            "medium" | "medio" | "médio" => Some(Self::Medium),
            "high" | "alto" => Some(Self::High),
            "xhigh" | "max" | "maximo" | "máximo" => Some(Self::Xhigh),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
        }
    }
}

impl fmt::Display for ReasoningEffort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct FileConfig {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub max_output_tokens: Option<u32>,
    pub show_reasoning: Option<bool>,
    pub auto_approve: Option<bool>,
    pub shell_timeout_secs: Option<u64>,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub compact_threshold_percent: Option<u8>,
}

impl fmt::Debug for FileConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileConfig")
            .field("model", &self.model)
            .field("reasoning_effort", &self.reasoning_effort)
            .field("max_output_tokens", &self.max_output_tokens)
            .field("show_reasoning", &self.show_reasoning)
            .field("auto_approve", &self.auto_approve)
            .field("shell_timeout_secs", &self.shell_timeout_secs)
            .field("api_key", &self.api_key.as_ref().map(|_| "<redigida>"))
            .field("base_url", &self.base_url)
            .field("compact_threshold_percent", &self.compact_threshold_percent)
            .finish()
    }
}

#[derive(Debug, Clone, Default)]
pub struct ConfigOverrides {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub auto_approve: bool,
    pub show_reasoning: bool,
    pub max_output_tokens: Option<u32>,
    pub base_url: Option<String>,
}

#[derive(Clone)]
pub struct Config {
    pub api_key: Option<String>,
    pub model: String,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub max_output_tokens: Option<u32>,
    pub show_reasoning: bool,
    pub auto_approve: bool,
    pub shell_timeout: Duration,
    pub base_url: String,
    pub config_path: Option<PathBuf>,
    pub compact_threshold_percent: u8,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("api_key", &self.api_key.as_ref().map(|_| "<redigida>"))
            .field("model", &self.model)
            .field("reasoning_effort", &self.reasoning_effort)
            .field("max_output_tokens", &self.max_output_tokens)
            .field("show_reasoning", &self.show_reasoning)
            .field("auto_approve", &self.auto_approve)
            .field("shell_timeout", &self.shell_timeout)
            .field("base_url", &self.base_url)
            .field("config_path", &self.config_path)
            .field("compact_threshold_percent", &self.compact_threshold_percent)
            .finish()
    }
}

#[derive(Debug)]
pub enum ConfigError {
    Invalid {
        key: String,
        value: String,
        expected: &'static str,
    },
    ConfigFile {
        path: PathBuf,
        message: String,
    },
    MissingConfigFile(PathBuf),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::Invalid {
                key,
                value,
                expected,
            } => write!(
                f,
                "Valor inválido para {key}: \"{value}\" (esperado: {expected})."
            ),
            ConfigError::ConfigFile { path, message } => {
                write!(
                    f,
                    "Erro ao ler a configuração em {}: {message}",
                    path.display()
                )
            }
            ConfigError::MissingConfigFile(path) => write!(
                f,
                "Arquivo de configuração não encontrado: {} (indicado por NINHO_CONFIG).",
                path.display()
            ),
        }
    }
}

impl std::error::Error for ConfigError {}

fn env_non_empty(env: &dyn Fn(&str) -> Option<String>, key: &str) -> Option<String> {
    env(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn parse_bool(key: &str, raw: &str) -> Result<bool, ConfigError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "sim" | "yes" | "on" => Ok(true),
        "0" | "false" | "nao" | "não" | "no" | "off" => Ok(false),
        _ => Err(ConfigError::Invalid {
            key: key.to_string(),
            value: raw.to_string(),
            expected: "sim ou não (true/false)",
        }),
    }
}

/// Diretório principal de configuração do usuário.
/// Windows: `%APPDATA%\ninho`; Unix: `$XDG_CONFIG_HOME/ninho` ou `~/.config/ninho`.
pub fn config_dir(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if cfg!(windows) {
        env_non_empty(env, "APPDATA").map(|v| PathBuf::from(v).join("ninho"))
    } else {
        env_non_empty(env, "XDG_CONFIG_HOME")
            .map(|v| PathBuf::from(v).join("ninho"))
            .or_else(|| {
                env_non_empty(env, "HOME").map(|v| PathBuf::from(v).join(".config").join("ninho"))
            })
    }
}

/// Caminhos onde o arquivo de configuração é procurado, em ordem de prioridade.
pub fn config_candidates(env: &dyn Fn(&str) -> Option<String>) -> Vec<PathBuf> {
    if let Some(explicit) = env_non_empty(env, "NINHO_CONFIG") {
        return vec![PathBuf::from(explicit)];
    }
    let mut paths = Vec::new();
    if cfg!(windows) {
        if let Some(appdata) = env_non_empty(env, "APPDATA") {
            paths.push(PathBuf::from(&appdata).join("ninho").join(CONFIG_FILE_NAME));
        }
        let profile = env_non_empty(env, "USERPROFILE").or_else(|| env_non_empty(env, "HOME"));
        if let Some(profile) = profile {
            paths.push(
                PathBuf::from(profile)
                    .join(".config")
                    .join("ninho")
                    .join(CONFIG_FILE_NAME),
            );
        }
    } else {
        if let Some(xdg) = env_non_empty(env, "XDG_CONFIG_HOME") {
            paths.push(PathBuf::from(&xdg).join("ninho").join(CONFIG_FILE_NAME));
        }
        if let Some(home) = env_non_empty(env, "HOME") {
            paths.push(
                PathBuf::from(home)
                    .join(".config")
                    .join("ninho")
                    .join(CONFIG_FILE_NAME),
            );
        }
    }
    paths
}

/// Caminho exibido nas mensagens de ajuda.
pub fn primary_config_path(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if let Some(explicit) = env_non_empty(env, "NINHO_CONFIG") {
        return Some(PathBuf::from(explicit));
    }
    config_candidates(env).into_iter().next()
}

pub fn history_path(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    config_dir(env).map(|d| d.join("history.txt"))
}

fn load_file_config(
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<(Option<PathBuf>, FileConfig), ConfigError> {
    let candidates = config_candidates(env);
    let explicit = env_non_empty(env, "NINHO_CONFIG").is_some();
    for path in &candidates {
        if !path.exists() {
            continue;
        }
        let text = std::fs::read_to_string(path).map_err(|e| ConfigError::ConfigFile {
            path: path.clone(),
            message: e.to_string(),
        })?;
        let parsed = toml::from_str::<FileConfig>(&text).map_err(|e| ConfigError::ConfigFile {
            path: path.clone(),
            message: e.message().to_string(),
        })?;
        return Ok((Some(path.clone()), parsed));
    }
    if explicit && let Some(path) = candidates.into_iter().next() {
        return Err(ConfigError::MissingConfigFile(path));
    }
    Ok((None, FileConfig::default()))
}

/// Resolve a configuração final: arquivo < variáveis de ambiente < flags da CLI.
pub fn resolve(
    overrides: ConfigOverrides,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Config, ConfigError> {
    let (config_path, file) = load_file_config(env)?;

    let api_key = env_non_empty(env, "MARITACA_API_KEY").or_else(|| {
        file.api_key
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
    });

    let model = overrides
        .model
        .or_else(|| env_non_empty(env, "NINHO_MODEL"))
        .or(file.model)
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| "S5".to_string());

    let effort_raw = overrides
        .effort
        .or_else(|| env_non_empty(env, "NINHO_REASONING_EFFORT"))
        .or(file.reasoning_effort);
    let reasoning_effort = match effort_raw {
        Some(raw) => Some(ReasoningEffort::parse(&raw).ok_or(ConfigError::Invalid {
            key: "reasoning_effort".to_string(),
            value: raw,
            expected: "none, minimal, low, medium, high ou xhigh",
        })?),
        None => None,
    };

    let max_output_tokens = match overrides.max_output_tokens {
        Some(v) => Some(v),
        None => match env_non_empty(env, "NINHO_MAX_OUTPUT_TOKENS") {
            Some(raw) => Some(raw.parse::<u32>().map_err(|_| ConfigError::Invalid {
                key: "NINHO_MAX_OUTPUT_TOKENS".to_string(),
                value: raw,
                expected: "um número inteiro positivo",
            })?),
            None => file.max_output_tokens,
        },
    };
    if max_output_tokens == Some(0) {
        return Err(ConfigError::Invalid {
            key: "max_output_tokens".to_string(),
            value: "0".to_string(),
            expected: "um número inteiro positivo",
        });
    }

    let show_reasoning = if overrides.show_reasoning {
        true
    } else if let Some(raw) = env_non_empty(env, "NINHO_SHOW_REASONING") {
        parse_bool("NINHO_SHOW_REASONING", &raw)?
    } else {
        file.show_reasoning.unwrap_or(false)
    };

    let auto_approve = if overrides.auto_approve {
        true
    } else if let Some(raw) = env_non_empty(env, "NINHO_AUTO_APPROVE") {
        parse_bool("NINHO_AUTO_APPROVE", &raw)?
    } else {
        file.auto_approve.unwrap_or(false)
    };

    let shell_timeout_secs = match env_non_empty(env, "NINHO_SHELL_TIMEOUT_SECS") {
        Some(raw) => raw.parse::<u64>().map_err(|_| ConfigError::Invalid {
            key: "NINHO_SHELL_TIMEOUT_SECS".to_string(),
            value: raw,
            expected: "um número inteiro de segundos (1 a 3600)",
        })?,
        None => file.shell_timeout_secs.unwrap_or(120),
    };
    if !(1..=3600).contains(&shell_timeout_secs) {
        return Err(ConfigError::Invalid {
            key: "shell_timeout_secs".to_string(),
            value: shell_timeout_secs.to_string(),
            expected: "um número inteiro de segundos (1 a 3600)",
        });
    }

    let base_url = overrides
        .base_url
        .or_else(|| env_non_empty(env, "NINHO_BASE_URL"))
        .or(file.base_url)
        .map(|u| u.trim().trim_end_matches('/').to_string())
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| DEFAULT_BASE_URL.to_string());
    validate_base_url(&base_url)?;

    let compact_threshold_percent = file
        .compact_threshold_percent
        .unwrap_or(DEFAULT_COMPACT_THRESHOLD_PERCENT);
    if !(1..=100).contains(&compact_threshold_percent) {
        return Err(ConfigError::Invalid {
            key: "compact_threshold_percent".into(),
            value: compact_threshold_percent.to_string(),
            expected: "um percentual inteiro de 1 a 100",
        });
    }

    Ok(Config {
        api_key,
        model,
        reasoning_effort,
        max_output_tokens,
        show_reasoning,
        auto_approve,
        shell_timeout: Duration::from_secs(shell_timeout_secs),
        base_url,
        config_path,
        compact_threshold_percent,
    })
}

fn validate_base_url(url: &str) -> Result<(), ConfigError> {
    let valid = match reqwest::Url::parse(url) {
        Ok(parsed) => matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
        Err(_) => false,
    };
    if valid {
        Ok(())
    } else {
        Err(ConfigError::Invalid {
            key: "base_url".to_string(),
            value: url.to_string(),
            expected: "uma URL http(s) válida, ex.: https://chat.maritaca.ai/api",
        })
    }
}

/// Lê um arquivo de configuração específico (usado para diagnóstico e testes).
pub fn read_config_file(path: &Path) -> Result<FileConfig, ConfigError> {
    let text = std::fs::read_to_string(path).map_err(|e| ConfigError::ConfigFile {
        path: path.to_path_buf(),
        message: e.to_string(),
    })?;
    toml::from_str::<FileConfig>(&text).map_err(|e| ConfigError::ConfigFile {
        path: path.to_path_buf(),
        message: e.message().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_map(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k: &str| map.get(k).cloned()
    }

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn padroes_sem_arquivo_nem_env() {
        let env = env_map(&[]);
        let cfg = resolve(ConfigOverrides::default(), &env).unwrap();
        assert_eq!(cfg.model, "S5");
        assert_eq!(cfg.reasoning_effort, None);
        assert_eq!(cfg.base_url, DEFAULT_BASE_URL);
        assert!(!cfg.auto_approve);
        assert!(!cfg.show_reasoning);
        assert_eq!(cfg.shell_timeout, Duration::from_secs(120));
        assert_eq!(cfg.api_key, None);
        assert_eq!(cfg.max_output_tokens, None);
        assert_eq!(cfg.compact_threshold_percent, 80);
    }

    #[test]
    fn le_arquivo_toml_e_env_e_cli_nessa_ordem() {
        let dir = temp_dir();
        let file = dir.path().join("config.toml");
        std::fs::write(
            &file,
            r#"
model = "S5-nano"
reasoning_effort = "low"
max_output_tokens = 4096
show_reasoning = true
auto_approve = false
shell_timeout_secs = 30
compact_threshold_percent = 30
api_key = "chave-do-arquivo"
"#,
        )
        .unwrap();
        let file_str = file.to_string_lossy().to_string();
        let env = env_map(&[
            ("NINHO_CONFIG", &file_str),
            ("MARITACA_API_KEY", "chave-do-env"),
            ("NINHO_MODEL", "sabia-4"),
        ]);
        let cfg = resolve(ConfigOverrides::default(), &env).unwrap();
        assert_eq!(cfg.model, "sabia-4"); // env vence arquivo
        assert_eq!(cfg.reasoning_effort, Some(ReasoningEffort::Low));
        assert_eq!(cfg.max_output_tokens, Some(4096));
        assert!(cfg.show_reasoning);
        assert_eq!(cfg.shell_timeout, Duration::from_secs(30));
        assert_eq!(cfg.compact_threshold_percent, 30);
        assert_eq!(cfg.api_key.as_deref(), Some("chave-do-env"));
        assert_eq!(cfg.config_path.as_deref(), Some(file.as_path()));

        let cli = ConfigOverrides {
            model: Some("S5".to_string()),
            effort: Some("medium".to_string()),
            max_output_tokens: Some(1000),
            ..Default::default()
        };
        let cfg = resolve(cli, &env).unwrap();
        assert_eq!(cfg.model, "S5");
        assert_eq!(cfg.reasoning_effort, Some(ReasoningEffort::Medium));
        assert_eq!(cfg.max_output_tokens, Some(1000));
    }

    #[test]
    fn erro_quando_ninho_config_nao_existe() {
        let env = env_map(&[("NINHO_CONFIG", "C:/nao/existe/config.toml")]);
        let err = resolve(ConfigOverrides::default(), &env).unwrap_err();
        assert!(matches!(err, ConfigError::MissingConfigFile(_)));
        assert!(err.to_string().contains("não encontrado"));
    }

    #[test]
    fn erro_em_toml_invalido() {
        let dir = temp_dir();
        let file = dir.path().join("config.toml");
        std::fs::write(&file, "model = [").unwrap();
        let file_str = file.to_string_lossy().to_string();
        let env = env_map(&[("NINHO_CONFIG", &file_str)]);
        let err = resolve(ConfigOverrides::default(), &env).unwrap_err();
        assert!(matches!(err, ConfigError::ConfigFile { .. }));
    }

    #[test]
    fn valida_effort_e_numeros() {
        let env = env_map(&[("NINHO_REASONING_EFFORT", "turbo")]);
        let err = resolve(ConfigOverrides::default(), &env).unwrap_err();
        assert!(err.to_string().contains("xhigh"));

        for (raw, expected) in [
            ("none", ReasoningEffort::None),
            ("MINIMAL", ReasoningEffort::Minimal),
            ("low", ReasoningEffort::Low),
            ("médio", ReasoningEffort::Medium),
            ("high", ReasoningEffort::High),
            ("xhigh", ReasoningEffort::Xhigh),
        ] {
            assert_eq!(ReasoningEffort::parse(raw), Some(expected));
        }

        let env = env_map(&[("NINHO_MAX_OUTPUT_TOKENS", "abc")]);
        assert!(resolve(ConfigOverrides::default(), &env).is_err());

        let env = env_map(&[("NINHO_SHELL_TIMEOUT_SECS", "0")]);
        assert!(resolve(ConfigOverrides::default(), &env).is_err());

        let env = env_map(&[("NINHO_AUTO_APPROVE", "talvez")]);
        assert!(resolve(ConfigOverrides::default(), &env).is_err());
        let env = env_map(&[("NINHO_AUTO_APPROVE", "sim")]);
        assert!(
            resolve(ConfigOverrides::default(), &env)
                .unwrap()
                .auto_approve
        );
    }

    #[test]
    fn base_url_normalizada() {
        let env = env_map(&[("NINHO_BASE_URL", "https://exemplo.test/api/")]);
        let cfg = resolve(ConfigOverrides::default(), &env).unwrap();
        assert_eq!(cfg.base_url, "https://exemplo.test/api");
    }

    #[test]
    fn base_url_invalida_e_rejeitada() {
        for bad in [
            "nao-e-url",
            "ftp://exemplo.test",
            "http://",
            "chat.maritaca.ai",
        ] {
            let env = env_map(&[("NINHO_BASE_URL", bad)]);
            let err = resolve(ConfigOverrides::default(), &env).unwrap_err();
            let msg = err.to_string();
            assert!(msg.contains("base_url"), "para {bad}: {msg}");
            assert!(msg.contains("http"), "para {bad}: {msg}");
        }
        let cli = ConfigOverrides {
            base_url: Some("nao-e-url".to_string()),
            ..Default::default()
        };
        assert!(resolve(cli, &env_map(&[])).is_err());
    }

    #[test]
    fn chave_desconhecida_no_toml_e_erro() {
        let dir = temp_dir();
        let file = dir.path().join("config.toml");
        std::fs::write(&file, "auto_aproved = true\n").unwrap();
        let file_str = file.to_string_lossy().to_string();
        let env = env_map(&[("NINHO_CONFIG", &file_str)]);
        let err = resolve(ConfigOverrides::default(), &env).unwrap_err();
        let msg = err.to_string();
        assert!(matches!(err, ConfigError::ConfigFile { .. }));
        assert!(msg.contains("auto_aproved"), "{msg}");
    }

    #[test]
    fn debug_redige_api_key() {
        let env = env_map(&[("MARITACA_API_KEY", "segredo-super-secreto")]);
        let cfg = resolve(ConfigOverrides::default(), &env).unwrap();
        let rendered = format!("{cfg:?}");
        assert!(!rendered.contains("segredo-super-secreto"), "{rendered}");
        assert!(rendered.contains("redigida"), "{rendered}");

        let file = FileConfig {
            api_key: Some("outro-segredo".to_string()),
            ..Default::default()
        };
        let rendered = format!("{file:?}");
        assert!(!rendered.contains("outro-segredo"), "{rendered}");
    }

    #[test]
    fn candidatos_de_config_por_sistema() {
        let env = env_map(&[
            ("APPDATA", "/appdata"),
            ("USERPROFILE", "/perfil"),
            ("HOME", "/home/antigo"),
            ("XDG_CONFIG_HOME", "/xdg"),
        ]);
        let candidates = config_candidates(&env);
        if cfg!(windows) {
            assert_eq!(candidates[0], Path::new("/appdata/ninho/config.toml"));
            assert_eq!(
                candidates[1],
                Path::new("/perfil/.config/ninho/config.toml"),
                "fallback do Windows deve usar USERPROFILE: {candidates:?}"
            );
        } else {
            assert_eq!(candidates[0], Path::new("/xdg/ninho/config.toml"));
            assert_eq!(
                candidates[1],
                Path::new("/home/antigo/.config/ninho/config.toml")
            );
        }

        // Sem USERPROFILE, o Windows aceita HOME como último recurso.
        let env = env_map(&[("APPDATA", "/appdata"), ("HOME", "/home")]);
        let candidates = config_candidates(&env);
        if cfg!(windows) {
            assert_eq!(candidates[1], Path::new("/home/.config/ninho/config.toml"));
        }
    }
}
