//! Testes de ponta a ponta do binário `ninho`, usando um servidor HTTP local
//! no lugar da API da Maritaca (sem rede e sem chave real).

use std::io::Write;
use std::net::SocketAddr;
use std::process::{Command, Stdio};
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
        .env("APPDATA", config.parent().unwrap_or(cwd))
        .env("XDG_CONFIG_HOME", config.parent().unwrap_or(cwd))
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
fn retoma_a_ultima_sessao_ou_a_sessao_escolhida() {
    let encrypted = json!({"type":"reasoning","encrypted_content":"blob-opaco","content":[]});
    let reply = |text: &str| {
        let body = sse(&[("response.completed", json!({
            "type": "response.completed",
            "response": {
                "output": [
                    encrypted,
                    {"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]}
                ],
                "usage": {"input_tokens": 1_000_000, "output_tokens": 200_000}
            }
        }).to_string())]);
        (
            200,
            vec![("Content-Type", "text/event-stream".into())],
            body,
        )
    };
    let server = MockServer::start(vec![reply("a"), reply("b"), reply("c")]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let command = || {
        let mut cmd = base_command(dir.path(), &config);
        cmd.env("MARITACA_API_KEY", "chave-falsa")
            .env("NINHO_BASE_URL", server.base_url());
        cmd
    };
    for args in [
        ["-m", "S5-br-sp", "-p", "primeira conversa"],
        ["-m", "S5", "-p", "outra conversa"],
    ] {
        let out = command().args(args).output().unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    let mut child = command()
        .args(["--retomar", "-p", "continue a primeira"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"2\n").unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let menu = String::from_utf8_lossy(&out.stderr);
    assert!(
        menu.contains("· outra conversa") && menu.contains("· primeira conversa"),
        "{menu}"
    );
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "c");

    let requests = server.captured();
    let request: Value = serde_json::from_str(&requests[2].2).unwrap();
    assert_eq!(request["model"], "S5-br-sp");
    assert_eq!(request["store"], false);
    assert_eq!(request["input"][0]["content"], "primeira conversa");
    assert_eq!(request["input"][1], encrypted);
    assert_eq!(request["input"][3]["content"], "continue a primeira");

    let mut child = command()
        .arg("-c")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"/custo\n/nova\n/sessoes\n/sessoes 1\n/sair\n")
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("Requisições ao modelo: 2") && stdout.contains("R$ 2,60"),
        "{stdout}"
    );
    assert!(stdout.contains("S5-br-sp"), "{stdout}");
    let new_conversation = stdout.split_once("a anterior continua salva").unwrap().1;
    assert!(new_conversation.contains("Sessões desta pasta"), "{stdout}");
    assert!(new_conversation.contains("Sessão retomada"), "{stdout}");
    assert!(new_conversation.contains("primeira conversa"), "{stdout}");

    let out = base_command(dir.path(), &config)
        .args(["sessoes", "--limpar"])
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains("removidas: 0"));
}

#[test]
fn continuar_sem_sessoes_comeca_conversa_nova_em_vez_de_falhar() {
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let mut child = base_command(dir.path(), &config)
        .args(["-c"])
        .env("MARITACA_API_KEY", "chave-falsa")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"/sair\n").unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("não há sessões salvas"), "{stderr}");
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

fn completed_sse(output: Vec<Value>, input_tokens: u64, output_tokens: u64) -> String {
    sse(&[(
        "response.completed",
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp",
                "output": output,
                "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens}
            }
        })
        .to_string(),
    )])
}

fn message_item(text: &str) -> Value {
    json!({
        "type": "message",
        "role": "assistant",
        "content": [{"type": "output_text", "text": text}]
    })
}

#[test]
#[ignore = "requer um terminal interativo; veja docs/qa-interativo.md"]
fn qa_interativo() {
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let server = MockServer::start(vec![(
        200,
        vec![("Content-Type", "text/event-stream".into())],
        completed_sse(vec![message_item("RespostaSimulada.")], 2, 3),
    )]);
    let status = base_command(dir.path(), &config)
        .args(["--base-url", &server.base_url()])
        .env("MARITACA_API_KEY", "chave-ficticia")
        .env("XDG_CONFIG_HOME", dir.path())
        .env("APPDATA", dir.path())
        .env("HOME", dir.path())
        .env("USERPROFILE", dir.path())
        .env_remove("NINHO_PLAIN")
        .env("NO_PROXY", "127.0.0.1")
        .status()
        .unwrap();
    assert!(status.success());
    assert_eq!(server.captured().len(), 1, "Envie um prompt e use /sair");
}

#[cfg(target_os = "linux")]
#[test]
fn tela_cheia_funciona_sem_relatorio_da_posicao_do_cursor() {
    use std::fs::File;
    use std::io::{self, Read};
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::process::CommandExt;
    use std::time::{Duration, Instant};

    fn expect(pty: &mut File, output: &mut Vec<u8>, pattern: &[u8]) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !output.windows(pattern.len()).any(|bytes| bytes == pattern) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let mut fd = libc::pollfd {
                fd: pty.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: fd aponta para um único descritor válido durante a chamada.
            match unsafe { libc::poll(&mut fd, 1, remaining.as_millis() as i32) } {
                -1 => return Err(io::Error::last_os_error()),
                0 => return Err(io::Error::new(io::ErrorKind::TimedOut, "PTY sem saída")),
                _ => {}
            }
            let mut chunk = [0; 4096];
            let count = pty.read(&mut chunk)?;
            if count == 0 {
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "PTY encerrou"));
            }
            output.extend_from_slice(&chunk[..count]);
        }
        Ok(())
    }

    let dir = tempfile::tempdir().unwrap();
    let server = MockServer::start(vec![(
        200,
        vec![("Content-Type", "text/event-stream".to_string())],
        completed_sse(vec![message_item("RespostaSimulada.")], 2, 3),
    )]);
    let mut master = -1;
    let mut slave = -1;
    let size = libc::winsize {
        ws_row: 30,
        ws_col: 100,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: openpty recebe ponteiros válidos para os descritores e tamanho; os
    // dois argumentos opcionais para nome e configuração da linha são nulos.
    let ret = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &size,
        )
    };
    assert_eq!(ret, 0, "{}", io::Error::last_os_error());
    // SAFETY: openpty transferiu a posse de dois descritores distintos.
    let (mut pty, tty) = unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) };
    // SAFETY: o gancho no filho só chama syscalls antes de exec.
    let mut child = unsafe {
        base_command(dir.path(), &empty_config(&dir))
            .env("MARITACA_API_KEY", "chave-de-teste")
            .env("XDG_CONFIG_HOME", dir.path())
            .env("TERM", "xterm")
            .env("NO_COLOR", "1")
            .env_remove("NINHO_PLAIN")
            .args(["--base-url", &server.base_url()])
            .stdin(Stdio::from(tty.try_clone().unwrap()))
            .stdout(Stdio::from(tty.try_clone().unwrap()))
            .stderr(Stdio::from(tty))
            .pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                if libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            })
            .spawn()
            .unwrap()
    };

    let mut output = Vec::new();
    let interaction = (|| -> io::Result<()> {
        // A PTY só envia as teclas do usuário; nunca devolve um relatório de cursor.
        expect(&mut pty, &mut output, b"Digite uma tarefa")?;
        pty.write_all(b"Responda\r")?;
        expect(&mut pty, &mut output, b"\x1b[2J")?;
        // O diff do terminal pode mover o cursor em vez de escrever espaços.
        expect(&mut pty, &mut output, b"RespostaSimulada.")?;
        pty.write_all(b"\x04")?;
        expect(&mut pty, &mut output, "Sessão encerrada".as_bytes())?;
        Ok(())
    })();
    if interaction.is_err() {
        let _ = child.kill();
    }
    let status = child.wait().unwrap();
    let transcript = String::from_utf8_lossy(&output);
    assert!(!transcript.contains("\x1b[6n"), "a TUI consultou o cursor");
    assert!(interaction.is_ok(), "{interaction:?}: {transcript:?}");
    assert!(status.success(), "{status}: {transcript:?}");
    assert!(transcript.contains("\x1b[?1049l"), "{transcript:?}");
    assert_eq!(server.captured().len(), 1);
}

fn function_call_item(call_id: &str, name: &str, args: &Value) -> Value {
    json!({
        "type": "function_call",
        "id": format!("fc_{call_id}"),
        "call_id": call_id,
        "name": name,
        "arguments": args.to_string(),
        "status": "completed"
    })
}

fn tool_output_from_request(request_body: &str) -> String {
    let value: Value = serde_json::from_str(request_body).unwrap();
    value["input"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["type"] == "function_call_output")
        .and_then(|i| i["output"].as_str())
        .unwrap_or("")
        .to_string()
}

#[test]
fn shell_nao_herda_chave_da_api_nem_variaveis_ninho() {
    #[cfg(windows)]
    let command = "Write-Output ('KEY=' + $env:MARITACA_API_KEY); Write-Output ('BASE=' + $env:NINHO_BASE_URL); Write-Output ('CFG=' + $env:NINHO_CONFIG); Write-Output ('EXTRA=' + $env:NINHO_TESTE_SECRETO)";
    #[cfg(not(windows))]
    let command = "echo KEY=$MARITACA_API_KEY; echo BASE=$NINHO_BASE_URL; echo CFG=$NINHO_CONFIG; echo EXTRA=$NINHO_TESTE_SECRETO";

    let call = function_call_item("c1", "shell", &json!({"command": command}));
    let server = MockServer::start(vec![
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![call], 10, 5),
        ),
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![message_item("ok")], 20, 8),
        ),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "segredo-que-nao-pode-vazar")
        .env("NINHO_BASE_URL", server.base_url())
        .env("NINHO_TESTE_SECRETO", "valor-ninho-secreto")
        .args([
            "-p",
            "mostre o ambiente",
            "--auto",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stderr: {stderr}");
    let captured = server.captured();
    let output = tool_output_from_request(&captured[1].2);
    assert!(output.contains("KEY="), "saída do shell: {output}");
    assert!(output.contains("EXTRA="), "saída do shell: {output}");
    assert!(
        !output.contains("segredo-que-nao-pode-vazar"),
        "MARITACA_API_KEY vazou para o shell: {output}"
    );
    assert!(
        !output.contains("valor-ninho-secreto"),
        "variável NINHO_* vazou para o shell: {output}"
    );
    assert!(
        !output.contains(&server.base_url()),
        "NINHO_BASE_URL vazou para o shell: {output}"
    );
    assert!(
        !output.contains("config.toml"),
        "NINHO_CONFIG vazou para o shell: {output}"
    );
    assert!(!stderr.contains("segredo-que-nao-pode-vazar"));
}

#[test]
fn stream_cortado_sem_completed_termina_com_codigo_1() {
    let partial = sse(&[
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "resposta parcial"}).to_string(),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": " cortada"}).to_string(),
        ),
    ]);
    let server = MockServer::start(vec![(
        200,
        vec![("Content-Type", "text/event-stream".to_string())],
        partial,
    )]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args([
            "-p",
            "oi",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "stderr: {stderr}");
    assert!(stderr.contains("response.completed"), "stderr: {stderr}");
    assert!(stderr.contains("interrompida"), "stderr: {stderr}");
}

#[test]
fn base_url_invalida_falha_rapido_com_erro_claro() {
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let start = std::time::Instant::now();
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args(["-p", "oi", "--base-url", "nao-e-url"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(
        start.elapsed() < std::time::Duration::from_secs(3),
        "não pode repetir com backoff: {:?}",
        start.elapsed()
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("base_url"), "stderr: {stderr}");
    assert!(stderr.contains("http"), "stderr: {stderr}");
    assert!(!stderr.contains("Falha de conexão"), "stderr: {stderr}");
}

#[test]
fn resposta_vazia_em_p_termina_com_codigo_1() {
    // Resposta só com raciocínio: sem texto e sem chamada de ferramenta.
    let reasoning = json!({
        "type": "reasoning",
        "id": "rs_1",
        "content": [],
        "encrypted_content": "cripto",
        "summary": []
    });
    let server = MockServer::start(vec![(
        200,
        vec![("Content-Type", "text/event-stream".to_string())],
        completed_sse(vec![reasoning], 10, 5),
    )]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args([
            "-p",
            "oi",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "stderr: {stderr}");
    assert!(stderr.contains("vazia"), "stderr: {stderr}");
    assert!(
        String::from_utf8_lossy(&out.stdout).trim().is_empty(),
        "stdout: {:?}",
        out.stdout
    );

    // Sem nenhum item de saída: também é erro.
    let server = MockServer::start(vec![(
        200,
        vec![("Content-Type", "text/event-stream".to_string())],
        completed_sse(vec![], 10, 5),
    )]);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args([
            "-p",
            "oi",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
}

#[test]
fn leitura_fora_do_projeto_e_negada_em_p_sem_auto_e_permitida_com_auto() {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("projeto");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(
        root.path().join("fora.txt"),
        "conteúdo reservado fora do projeto\n",
    )
    .unwrap();
    let config = empty_config(&root);
    let call = function_call_item("c1", "read", &json!({"path": "../fora.txt"}));

    // Sem --auto e sem terminal: bloqueado antes de ler.
    let server = MockServer::start(vec![
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![call.clone()], 10, 5),
        ),
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![message_item("Não pude ler fora do projeto.")], 20, 8),
        ),
    ]);
    let out = base_command(&project, &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args([
            "-p",
            "leia ../fora.txt",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stderr: {stderr}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim_end(),
        "Não pude ler fora do projeto."
    );
    assert!(
        stderr.contains("Ação bloqueada") && stderr.contains("fora do diretório do projeto"),
        "stderr: {stderr}"
    );
    let captured = server.captured();
    let output = tool_output_from_request(&captured[1].2);
    assert!(
        output.contains("fora do diretório do projeto"),
        "resultado devolvido ao modelo: {output}"
    );
    assert!(output.contains("--auto"), "resultado: {output}");
    assert!(
        !output.contains("conteúdo reservado fora do projeto"),
        "o conteúdo de fora do projeto não pode vazar: {output}"
    );

    // Com --auto: a leitura é permitida.
    let server = MockServer::start(vec![
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![call], 10, 5),
        ),
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![message_item("Li o arquivo.")], 20, 8),
        ),
    ]);
    let out = base_command(&project, &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args([
            "-p",
            "leia ../fora.txt",
            "--auto",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stderr: {stderr}");
    let captured = server.captured();
    let output = tool_output_from_request(&captured[1].2);
    assert!(
        output.contains("conteúdo reservado fora do projeto"),
        "com --auto a leitura deve ocorrer: {output}"
    );
}

#[test]
fn show_reasoning_em_p_separa_raciocinio_e_uso_em_linhas_distintas() {
    let stream = sse(&[
        (
            "response.reasoning_summary_text.delta",
            json!({"type": "response.reasoning_summary_text.delta", "delta": "analisando o pedido"}).to_string(),
        ),
        (
            "response.output_text.delta",
            json!({"type": "response.output_text.delta", "delta": "resposta final"}).to_string(),
        ),
        (
            "response.completed",
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp",
                    "output": [message_item("resposta final")],
                    "usage": {"input_tokens": 10, "output_tokens": 5}
                }
            })
            .to_string(),
        ),
    ]);
    let server = MockServer::start(vec![(
        200,
        vec![("Content-Type", "text/event-stream".to_string())],
        stream,
    )]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args([
            "-p",
            "oi",
            "--model",
            "S5-nano",
            "--show-reasoning",
            "--base-url",
            &server.base_url(),
        ])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stderr: {stderr}");
    assert_eq!(stdout.trim_end(), "resposta final");
    assert!(
        stderr.contains("· pensando: analisando o pedido\n"),
        "stderr: {stderr:?}"
    );
    assert!(
        stderr.contains("\n  · tokens:"),
        "linha de uso deve começar em linha própria: {stderr:?}"
    );
    assert!(
        !stderr.contains("analisando o pedido  · tokens"),
        "raciocínio e uso não podem ficar na mesma linha: {stderr:?}"
    );
}

#[test]
fn resposta_final_vazia_apos_ferramenta_sai_com_codigo_1() {
    let call = function_call_item("c1", "list", &json!({"path": "."}));
    let server = MockServer::start(vec![
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![call], 10, 5),
        ),
        (
            200,
            vec![("Content-Type", "text/event-stream".to_string())],
            completed_sse(vec![message_item("")], 20, 8),
        ),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let out = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .args([
            "-p",
            "liste o diretório",
            "--model",
            "S5-nano",
            "--base-url",
            &server.base_url(),
        ])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "stderr: {stderr}");
    assert!(stderr.contains("vazia"), "stderr: {stderr}");
    assert!(
        stderr.contains("● list ."),
        "a ferramenta deve ter rodado antes: {stderr}"
    );
    assert_eq!(server.captured().len(), 2, "ferramenta + resposta final");
    assert!(stdout.trim().is_empty(), "stdout: {stdout:?}");
}

#[test]
fn modo_texto_por_pipe_le_tarefas_e_encerra_com_sair() {
    let server = MockServer::start(vec![(
        200,
        vec![("Content-Type", "text/event-stream".to_string())],
        completed_sse(vec![message_item("Olá do pipe.")], 12, 5),
    )]);
    let dir = tempfile::tempdir().unwrap();
    let config = empty_config(&dir);
    let mut child = base_command(dir.path(), &config)
        .env("MARITACA_API_KEY", "chave-falsa")
        .env("NINHO_BASE_URL", server.base_url())
        .env("NINHO_PLAIN", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(b"oi\n/sair\n").unwrap();
    }
    let out = child.wait_with_output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "stderr: {stderr}");
    assert!(stdout.contains("Olá do pipe."), "stdout: {stdout}");
    assert!(
        !stdout.contains('\x1b'),
        "sem escapes ANSI em pipe: {stdout:?}"
    );
    assert_eq!(server.captured().len(), 1, "uma requisição");
}
