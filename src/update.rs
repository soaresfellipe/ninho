use std::error::Error;
use std::fs;
use std::io::{self, Cursor};
use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::Url;
use reqwest::blocking::Client;
use reqwest::redirect::{Attempt, Policy};
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use zip::ZipArchive;

const LATEST: &str = "https://api.github.com/repos/soaresfellipe/ninho/releases/latest";
const DOWNLOADS: &str = "https://github.com/soaresfellipe/ninho/releases/download";
const BINARY: &str = if cfg!(windows) { "ninho.exe" } else { "ninho" };
/// Origens confiáveis: HTTPS e um destes hosts em cada salto de redirecionamento.
const ORIGENS: &[&str] = &[
    "https://github.com",
    "https://api.github.com",
    "https://objects.githubusercontent.com",
    "https://release-assets.githubusercontent.com",
];
const CARGO_ADVICE: &str = "Este ninho foi instalado pelo Cargo. Atualize com \
    `cargo install --force --git https://github.com/soaresfellipe/ninho` \
    ou, no clone atualizado, `cargo install --force --path .`.";
type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
struct Release {
    tag_name: String,
}

pub fn run() -> Result<String> {
    let exe = fs::canonicalize(std::env::current_exe()?)?;
    if is_cargo_install(&exe) {
        return Ok(CARGO_ADVICE.into());
    }
    let client = Client::builder()
        .user_agent(concat!("ninho/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(120))
        .redirect(politica(ORIGENS))
        .build()?;
    update(
        &client,
        &exe,
        env!("CARGO_PKG_VERSION"),
        LATEST,
        DOWNLOADS,
        ORIGENS,
    )
}

fn is_cargo_install(exe: &Path) -> bool {
    let Some(bin) = exe.parent() else {
        return false;
    };
    let Some(root) = bin.parent() else {
        return false;
    };
    let cargo_home = std::env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".cargo")));
    [
        cargo_home,
        std::env::var_os("CARGO_INSTALL_ROOT").map(PathBuf::from),
    ]
    .into_iter()
    .flatten()
    .any(|root| fs::canonicalize(root.join("bin")).is_ok_and(|path| path == bin))
        || (bin.ends_with("bin") && cargo_tracks(root, exe))
}

fn cargo_tracks(root: &Path, exe: &Path) -> bool {
    let manifest = fs::read_to_string(root.join(".crates.toml"))
        .ok()
        .and_then(|text| text.parse::<toml::Table>().ok());
    manifest
        .as_ref()
        .and_then(|manifest| manifest.get("v1")?.as_table())
        .is_some_and(|packages| {
            packages.iter().any(|(package, files)| {
                package.starts_with("ninho ")
                    && files.as_array().is_some_and(|files| {
                        files
                            .iter()
                            .any(|file| file.as_str().map(std::ffi::OsStr::new) == exe.file_name())
                    })
            })
        })
}

fn release_target() -> Result<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Ok("x86_64-pc-windows-msvc"),
        ("linux", "x86_64") => Ok("x86_64-unknown-linux-gnu"),
        ("macos", "x86_64") => Ok("x86_64-apple-darwin"),
        ("macos", "aarch64") => Ok("aarch64-apple-darwin"),
        _ => Err("não há um binário do GitHub Releases para este sistema e arquitetura".into()),
    }
}

/// Origem confiável: esquema e host exatos da lista (HTTPS em produção).
fn confiavel(url: &Url, origens: &[&str]) -> bool {
    match (url.scheme(), url.host_str()) {
        (esquema, Some(host)) => origens.contains(&format!("{esquema}://{host}").as_str()),
        _ => false,
    }
}

/// Política do cliente: prova a origem de cada salto de redirecionamento
/// antes da requisição seguinte e recusa qualquer origem fora da lista.
fn politica(origens: &'static [&'static str]) -> Policy {
    Policy::custom(move |attempt: Attempt| {
        if confiavel(attempt.url(), origens) {
            return attempt.follow();
        }
        let url = attempt.url().clone();
        attempt.error(format!("origem não confiável: {url}"))
    })
}

/// Valida a origem da URL inicial e envia a requisição.
fn buscar(client: &Client, url: &str, origens: &[&str]) -> Result<reqwest::blocking::Response> {
    let url = Url::parse(url)?;
    if !confiavel(&url, origens) {
        return Err(format!("origem não confiável: {url}").into());
    }
    client.get(url).send().map_err(|erro| {
        // O Display do reqwest não inclui a mensagem da política.
        if erro.is_redirect() {
            format!("origem não confiável ({erro}).").into()
        } else {
            erro.into()
        }
    })
}

fn update(
    client: &Client,
    exe: &Path,
    current: &str,
    latest: &str,
    downloads: &str,
    origens: &[&str],
) -> Result<String> {
    let target = release_target()?;
    let response = buscar(client, latest, origens)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("nenhuma versão pública encontrada no GitHub Releases".into());
    }
    let release: Release = response.error_for_status()?.json()?;
    let available = release
        .tag_name
        .strip_prefix('v')
        .and_then(|version| Version::parse(version).ok())
        .ok_or("a última release não tem uma tag de versão no formato vX.Y.Z")?;
    if available.cmp_precedence(&Version::parse(current)?).is_le() {
        return Ok(format!("O ninho já está atualizado (v{current})."));
    }

    let asset = format!("ninho-{target}.zip");
    let base = format!("{downloads}/{}", release.tag_name);
    let sums = buscar(client, &format!("{base}/SHA256SUMS"), origens)?
        .error_for_status()?
        .text()?;
    let expected = checksum(&sums, &asset)?;
    let archive = buscar(client, &format!("{base}/{asset}"), origens)?
        .error_for_status()?
        .bytes()?;
    if !sha256(&archive).eq_ignore_ascii_case(expected) {
        return Err(format!("checksum SHA-256 não confere para {asset}").into());
    }

    let mut zip = ZipArchive::new(Cursor::new(archive))?;
    let mut binary = zip.by_name(BINARY)?;
    let mut staged = NamedTempFile::new_in(exe.parent().ok_or("pasta do executável inválida")?)?;
    io::copy(&mut binary, &mut staged)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        staged
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o755))?;
    }
    staged.as_file().sync_all()?;
    replace(staged, exe)?;
    Ok(format!("Ninho atualizado: v{current} → v{available}."))
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn checksum<'a>(sums: &'a str, asset: &str) -> Result<&'a str> {
    let mut matches = sums.lines().filter_map(|line| {
        let (hash, name) = line.split_once(char::is_whitespace)?;
        (name.trim_start().trim_start_matches('*') == asset).then_some(hash)
    });
    let expected = matches
        .next()
        .filter(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or("SHA256SUMS não contém um checksum válido para este binário")?;
    if matches.next().is_some() {
        return Err("SHA256SUMS tem mais de um checksum para este binário".into());
    }
    Ok(expected)
}

#[cfg(not(windows))]
fn replace(staged: NamedTempFile, exe: &Path) -> Result<()> {
    staged.persist(exe)?;
    Ok(())
}

#[cfg(windows)]
fn replace(staged: NamedTempFile, exe: &Path) -> Result<()> {
    // O Windows deixa renomear a imagem em execução, mas não sobrescrevê-la.
    let mut backup = exe.as_os_str().to_owned();
    backup.push(".old");
    let backup = PathBuf::from(backup);
    match fs::remove_file(&backup) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    fs::rename(exe, &backup)?;
    if let Err(error) = staged.persist_noclobber(exe) {
        if let Err(rollback) = fs::rename(&backup, exe) {
            return Err(format!(
                "falha ao instalar ({error}) e restaurar ({rollback}); o binário anterior está em {}",
                backup.display()
            )
            .into());
        }
        return Err(error.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::thread;
    use tempfile::tempdir;
    use tiny_http::{Response, Server};

    // Origem de teste: http://127.0.0.1 em qualquer porta (o servidor local).
    const LOCAL: &[&str] = &["http://127.0.0.1"];

    fn mocked_update(
        current: &str,
        tag: &str,
        valid_checksum: bool,
        requests: usize,
        origens: &'static [&'static str],
        redirect: Option<String>,
        exe: &Path,
    ) -> (Result<String>, Vec<String>) {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file(BINARY, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"binario novo").unwrap();
        let archive = zip.finish().unwrap().into_inner();
        let hash = if valid_checksum {
            sha256(&archive)
        } else {
            "0".repeat(64)
        };
        let asset = format!("ninho-{}.zip", release_target().unwrap());
        let server = Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let tag = tag.to_owned();
        let worker = thread::spawn(move || {
            let mut paths = Vec::new();
            for _ in 0..requests {
                let Some(request) = server.recv_timeout(Duration::from_secs(5)).unwrap() else {
                    break;
                };
                let path = request.url().to_owned();
                let response = match path.as_str() {
                    "/latest" if redirect.is_some() => {
                        let mut response = Response::from_data(Vec::new()).with_status_code(302);
                        response.add_header(
                            tiny_http::Header::from_bytes(
                                &b"Location"[..],
                                redirect.as_ref().unwrap().as_bytes(),
                            )
                            .unwrap(),
                        );
                        response
                    }
                    "/latest" => Response::from_data(
                        serde_json::json!({ "tag_name": tag })
                            .to_string()
                            .into_bytes(),
                    ),
                    "/v0.2.0/latest-redirected" => Response::from_data(
                        serde_json::json!({ "tag_name": tag })
                            .to_string()
                            .into_bytes(),
                    ),
                    path if path == format!("/{tag}/SHA256SUMS") => {
                        Response::from_data(format!("{hash}  {asset}\n").into_bytes())
                    }
                    path if path == format!("/{tag}/{asset}") => {
                        Response::from_data(archive.clone())
                    }
                    _ => Response::from_data(Vec::new()).with_status_code(404),
                };
                request.respond(response).unwrap();
                paths.push(path);
            }
            paths
        });
        let client = Client::builder()
            .no_proxy()
            .redirect(politica(origens))
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let result = update(
            &client,
            exe,
            current,
            &format!("{base}/latest"),
            &base,
            origens,
        );
        (result, worker.join().unwrap())
    }

    #[test]
    fn upgrades_to_newer_version_with_verified_checksum() {
        let dir = tempdir().unwrap();
        let exe = dir.path().join("executable");
        fs::write(&exe, b"binario antigo").unwrap();
        let (result, paths) = mocked_update("0.9.0", "v0.10.0", true, 3, LOCAL, None, &exe);
        assert!(result.unwrap().contains("v0.9.0 → v0.10.0"));
        assert_eq!(paths.len(), 3);
        assert_eq!(fs::read(&exe).unwrap(), b"binario novo");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(exe).unwrap().permissions().mode() & 0o777,
                0o755
            );
        }
    }

    #[test]
    fn rejects_bad_checksum_without_touching_the_executable() {
        let dir = tempdir().unwrap();
        let exe = dir.path().join("executable");
        fs::write(&exe, b"binario antigo").unwrap();
        let (result, _) = mocked_update("0.1.0", "v0.2.0", false, 3, LOCAL, None, &exe);
        assert!(result.unwrap_err().to_string().contains("não confere"));
        assert_eq!(fs::read(&exe).unwrap(), b"binario antigo");
    }

    #[test]
    fn does_not_download_same_or_older_versions() {
        for current in ["0.2.0", "0.3.0", "0.2.0+local"] {
            let (result, paths) =
                mocked_update(current, "v0.2.0", true, 1, LOCAL, None, Path::new("unused"));
            assert!(result.unwrap().contains("já está atualizado"));
            assert_eq!(paths, ["/latest"]);
        }
    }

    #[test]
    fn follows_redirect_to_an_allowed_origin() {
        let dir = tempdir().unwrap();
        let exe = dir.path().join("executable");
        fs::write(&exe, b"binario antigo").unwrap();
        let (result, paths) = mocked_update(
            "0.9.0",
            "v0.10.0",
            true,
            4,
            LOCAL,
            Some("/v0.2.0/latest-redirected".into()),
            &exe,
        );
        assert!(result.unwrap().contains("v0.9.0 → v0.10.0"));
        assert_eq!(paths[0], "/latest");
        assert_eq!(paths[1], "/v0.2.0/latest-redirected");
        assert_eq!(paths.len(), 4);
        assert_eq!(fs::read(&exe).unwrap(), b"binario novo");
    }

    #[test]
    fn refuses_redirect_to_untrusted_origin_before_requesting_it() {
        let dir = tempdir().unwrap();
        let exe = dir.path().join("executable");
        fs::write(&exe, b"binario antigo").unwrap();
        let (result, paths) = mocked_update(
            "0.1.0",
            "v0.2.0",
            true,
            1,
            LOCAL,
            Some("https://evil.invalid/x".into()),
            &exe,
        );
        assert!(result.unwrap_err().to_string().contains("não confiável"));
        assert_eq!(paths, ["/latest"]);
        assert_eq!(fs::read(&exe).unwrap(), b"binario antigo");
    }

    #[test]
    fn refuses_plain_http_origin_outside_the_allowlist() {
        let dir = tempdir().unwrap();
        let exe = dir.path().join("executable");
        fs::write(&exe, b"binario antigo").unwrap();
        // Só https://github.com é permitido: o primeiro salto (http local) é
        // recusado antes de qualquer requisição.
        let (result, paths) = mocked_update(
            "0.1.0",
            "v0.2.0",
            true,
            0,
            &["https://github.com"],
            None,
            &exe,
        );
        assert!(result.unwrap_err().to_string().contains("não confiável"));
        assert_eq!(paths, Vec::<String>::new());
        assert_eq!(fs::read(&exe).unwrap(), b"binario antigo");
    }

    #[test]
    fn only_allows_https_origins_from_the_list() {
        assert!(confiavel(
            &Url::parse("https://github.com/x").unwrap(),
            ORIGENS
        ));
        assert!(!confiavel(
            &Url::parse("http://github.com/x").unwrap(),
            ORIGENS
        ));
        assert!(!confiavel(
            &Url::parse("https://evil.invalid/x").unwrap(),
            ORIGENS
        ));
        assert!(!confiavel(
            &Url::parse("https://github.com.evil.invalid/x").unwrap(),
            ORIGENS
        ));
    }

    #[test]
    fn recognizes_cargo_tracking_at_custom_root() {
        let dir = tempdir().unwrap();
        let bin = dir.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let name = BINARY;
        let exe = fs::canonicalize(bin).unwrap().join(name);
        assert!(!is_cargo_install(&exe));
        fs::write(
            dir.path().join(".crates.toml"),
            format!("[v1]\n\"ninho 0.1.0 (path+file:///dev/ninho)\" = [\"{name}\"]\n"),
        )
        .unwrap();
        assert!(is_cargo_install(&exe));
        assert!(!is_cargo_install(&exe.with_file_name("other")));
    }
}
