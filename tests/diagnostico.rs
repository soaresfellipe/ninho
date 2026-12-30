use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

fn ninho(dir: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_ninho"));
    cmd.current_dir(dir)
        .env("NINHO_CONFIG", dir.join("config.toml"))
        .env_remove("MARITACA_API_KEY");
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("NINHO_") && key != "NINHO_CONFIG" {
            cmd.env_remove(key);
        }
    }
    fs::write(dir.join("config.toml"), "").unwrap();
    cmd
}

#[test]
fn gera_log_e_rascunho_sem_copiar_prompt_chave_ou_corpo_http() {
    let dir = tempfile::tempdir().unwrap();
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}", server.server_addr().to_ip().unwrap());
    let responder = std::thread::spawn(move || {
        let req = server
            .recv_timeout(Duration::from_secs(8))
            .unwrap()
            .unwrap();
        req.respond(
            tiny_http::Response::from_string("fixture-corpo-secreto").with_status_code(401),
        )
        .unwrap();
    });
    let out = ninho(dir.path())
        .args([
            "--log",
            "sessao.jsonl",
            "--base-url",
            &base_url,
            "-p",
            "fixture-prompt-privado",
        ])
        .env("MARITACA_API_KEY", "fixture-chave-ficticia")
        .env("NO_PROXY", "127.0.0.1")
        .output()
        .unwrap();
    responder.join().unwrap();
    assert_eq!(out.status.code(), Some(1));
    let log = fs::read_to_string(dir.path().join("sessao.jsonl")).unwrap();
    let eventos: Vec<_> = log
        .lines()
        .map(|linha| {
            serde_json::from_str::<serde_json::Value>(linha).unwrap()["evento"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    assert_eq!(eventos, ["inicio", "acesso_nao_autorizado"]);

    let out = ninho(dir.path())
        .args(["relatar-erro", "--log", "sessao.jsonl"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let rascunho = String::from_utf8(out.stdout).unwrap();
    assert!(rascunho.contains("Credencial recusada pela API (401)"));
    assert!(rascunho.contains(env!("CARGO_PKG_VERSION")));
    assert!(rascunho.contains(std::env::consts::OS));
    assert!(!log.contains("fixture-"));
    assert!(!rascunho.contains("fixture-"));
    assert_eq!(
        fs::read_to_string(dir.path().join("sessao.jsonl")).unwrap(),
        log
    );
}

#[test]
fn log_e_opcional_e_nao_sobrescreve_arquivos_existentes() {
    let dir = tempfile::tempdir().unwrap();
    let out = ninho(dir.path()).args(["-p", "teste"]).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);

    let arquivo = dir.path().join("existente.jsonl");
    fs::write(&arquivo, "não sobrescrever").unwrap();
    let out = ninho(dir.path())
        .args(["-p", "teste"])
        .env("NINHO_LOG", &arquivo)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert_eq!(fs::read_to_string(arquivo).unwrap(), "não sobrescrever");
}
