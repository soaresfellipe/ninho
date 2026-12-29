//! Testes de ponta a ponta do binário `ninho`, usando um servidor HTTP local
//! no lugar da API da Maritaca (sem rede e sem chave real).

use std::net::SocketAddr;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{Value, json};

const BIN: &str = env!("CARGO_BIN_EXE_ninho");

type MockResponse = (u16, Vec<(&'static str, String)>, String);

struct MockServer {
    addr: SocketAddr,
    server: Arc<tiny_http::Server>,
    captured: Arc<Mutex<Vec<(String, String, String)>>>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockServer {
    fn start(responses: Vec<MockResponse>) -> Self {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let addr = server.server_addr().to_ip().unwrap();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let server_clone = Arc::clone(&server);
        let captured_clone = Arc::clone(&captured);
        let handle = thread::spawn(move || {
            for (index, request) in server_clone.incoming_requests().enumerate() {
                let Some((status, headers, body)) = responses.get(index).cloned() else {
                    break;
                };
                let mut req = request;
                let mut buf = String::new();
                let _ = req.as_reader().read_to_string(&mut buf);
                let url = req.url().to_string();
                let auth = req
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Authorization"))
                    .map(|h| h.value.as_str().to_string())
                    .unwrap_or_default();
                captured_clone.lock().unwrap().push((url, auth, buf));
                let mut resp = tiny_http::Response::from_string(body).with_status_code(status);
                for (k, v) in headers {
                    resp = resp.with_header(
                        tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap(),
                    );
                }
                let _ = req.respond(resp);
            }
        });
        Self {
            addr,
            server,
            captured,
            handle: Some(handle),
        }
    }

    fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn captured(&self) -> Vec<(String, String, String)> {
        self.captured.lock().unwrap().clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.server.unblock();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn sse(events: &[(&str, String)]) -> String {
    let mut out = String::new();
    for (name, data) in events {
        out.push_str(&format!("event: {name}\ndata: {data}\n\n"));
    }
    out
}

fn empty_config(dir: &tempfile::TempDir) -> std::path::PathBuf {
    let path = dir.path().join("config.toml");
    std::fs::write(&path, "").unwrap();
    path
}

fn base_command(cwd: &std::path::Path, config: &std::path::Path) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.current_dir(cwd)
        .env("NINHO_CONFIG", config)
        .env_remove("MARITACA_API_KEY")
        .env_remove("NINHO_MODEL")
        .env_remove("NINHO_REASONING_EFFORT")
        .env_remove("NINHO_AUTO_APPROVE")
        .env_remove("NINHO_SHOW_REASONING")
        .env_remove("NINHO_BASE_URL")
        .env_remove("NINHO_MAX_OUTPUT_TOKENS")
        .env_remove("NINHO_SHELL_TIMEOUT_SECS");
    cmd
}

#[test]
fn ajuda_e_versao_funcionam() {
    let out = Command::new(BIN).arg("--help").output().unwrap();
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("ninho é um agente de código de terminal"),
        "{stdout}"
    );
    assert!(stdout.contains("--prompt"));
    assert!(stdout.contains("--auto"));

    let out = Command::new(BIN).arg("--version").output().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("ninho "));
}

#[test]
fn sem_chave_mostra_instrucoes_claras() {
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .args(["-p", "oi"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("chave da API não encontrada"), "{stderr}");
    assert!(stderr.contains("MARITACA_API_KEY"), "{stderr}");
    assert!(stderr.contains("plataforma.maritaca.ai"), "{stderr}");
    assert!(out.stdout.is_empty());
}

#[test]
fn erros_de_argumentos_e_config_retornam_codigo_2() {
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);

    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args(["-p", "   "])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("não pode ser vazia"));

    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args(["-p", "oi", "--effort", "turbo"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("turbo") && stderr.contains("xhigh"),
        "{stderr}"
    );

    let out = base_command(dir.path(), std::path::Path::new("C:/nao/existe/ninho.toml"))
        .args(["-p", "oi"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("não encontrado"));
}

#[test]
fn ponta_a_ponta_cria_arquivo_com_api_simulada() {
    let reasoning = json!({
        "type": "reasoning",
        "id": "rs_1",
        "content": [],
        "encrypted_content": "cripto",
        "summary": []
    });
    let call = json!({
        "type": "function_call",
        "id": "fc_1",
        "call_id": "call_1",
        "name": "write",
        "arguments": "{\"path\":\"saida.txt\",\"content\":\"olá do teste\\n\"}",
        "status": "completed"
    });
    let completed_call = sse(&[
        (
            "response.output_item.done",
            json!({"type": "response.output_item.done", "output_index": 0, "item": reasoning})
                .to_string(),
        ),
        (
            "response.output_item.done",
            json!({"type": "response.output_item.done", "output_index": 1, "item": call})
                .to_string(),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp_1",
                    "output": [reasoning, call],
                    "usage": {"input_tokens": 100, "output_tokens": 40, "output_tokens_details": {"reasoning_tokens": 25}}
                }
            })
            .to_string(),
        ),
    ]);
    let completed_final = sse(&[
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "Pronto: "}).to_string(),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "criei saida.txt."}).to_string(),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp_2",
                    "output": [{
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "Pronto: criei saida.txt."}]
                    }],
                    "usage": {"input_tokens": 150, "output_tokens": 10}
                }
            })
            .to_string(),
        ),
    ]);
    let server = MockServer::start(vec![
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_call,
        ),
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_final,
        ),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-secreta-de-teste")
        .args([
            "-p",
            "Crie saida.txt",
            "--auto",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .output()
        .unwrap();

    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stdout: {stdout}\nstderr: {stderr}");
    assert_eq!(stdout.trim_end(), "Pronto: criei saida.txt.");
    assert!(!stdout.contains("chave-secreta-de-teste"));
    assert!(!stderr.contains("chave-secreta-de-teste"));
    assert!(stderr.contains("● write saida.txt"), "stderr: {stderr}");
    assert!(stderr.contains("tokens:"), "stderr: {stderr}");
    assert_eq!(
        std::fs::read_to_string(dir.path().join("saida.txt")).unwrap(),
        "olá do teste\n"
    );

    let captured = server.captured();
    assert_eq!(captured.len(), 2);
    assert_eq!(captured[0].0, "/v1/responses");
    assert_eq!(captured[0].1, "Bearer chave-secreta-de-teste");
    let first: Value = serde_json::from_str(&captured[0].2).unwrap();
    assert_eq!(first["model"], "S5-nano");
    assert_eq!(first["stream"], true);
    assert_eq!(first["store"], false);
    assert_eq!(first["tools"].as_array().unwrap().len(), 6);
    assert!(first["instructions"].as_str().unwrap().contains("ninho"));
    let second: Value = serde_json::from_str(&captured[1].2).unwrap();
    let input = second["input"].as_array().unwrap();
    assert_eq!(input[0]["role"], "user");
    assert!(input.iter().any(|i| i["type"] == "reasoning"));
    assert!(input.iter().any(|i| i["type"] == "function_call"));
    let tool_output = input
        .iter()
        .find(|i| i["type"] == "function_call_output")
        .unwrap();
    assert_eq!(tool_output["call_id"], "call_1");
    assert!(
        tool_output["output"]
            .as_str()
            .unwrap()
            .contains("Arquivo criado")
    );
}

#[test]
fn ponta_a_ponta_sem_auto_bloqueia_escrita() {
    let call = json!({
        "type": "function_call",
        "id": "fc_1",
        "call_id": "call_9",
        "name": "write",
        "arguments": "{\"path\":\"proibido.txt\",\"content\":\"x\"}",
        "status": "completed"
    });
    let completed_call = sse(&[(
        "response.completed",
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_1",
                "output": [call],
                "usage": {"input_tokens": 10, "output_tokens": 5}
            }
        })
        .to_string(),
    )]);
    let completed_final = sse(&[(
        "response.completed",
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_2",
                "output": [{
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Não pude criar o arquivo."}]
                }],
                "usage": {"input_tokens": 20, "output_tokens": 8}
            }
        })
        .to_string(),
    )]);
    let server = MockServer::start(vec![
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_call,
        ),
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_final,
        ),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args(["-p", "Crie proibido.txt", "--base-url", &server.base_url()])
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stderr: {stderr}");
    assert_eq!(stdout.trim_end(), "Não pude criar o arquivo.");
    assert!(!dir.path().join("proibido.txt").exists());
    assert!(
        stderr.contains("bloqueada") || stderr.contains("--auto"),
        "stderr: {stderr}"
    );
    let captured = server.captured();
    let second: Value = serde_json::from_str(&captured[1].2).unwrap();
    let tool_output = second["input"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["type"] == "function_call_output")
        .unwrap();
    assert!(tool_output["output"].as_str().unwrap().contains("--auto"));
}

#[test]
fn erro_401_no_cli_termina_com_codigo_1_e_mensagem_clara() {
    let server = MockServer::start(vec![(
        401,
        vec![("Content-Type", "application/json".to_string())],
        r#"{"error":{"message":"Invalid API key","code":"invalid_api_key"}}"#.to_string(),
    )]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-errada")
        .args(["-p", "oi", "--base-url", &server.base_url()])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("401"), "stderr: {stderr}");
    assert!(stderr.contains("MARITACA_API_KEY"), "stderr: {stderr}");
    assert!(!stderr.contains("chave-errada"));
    assert_eq!(server.captured().len(), 1, "401 não deve ser repetido");
}
