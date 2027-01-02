# Trabalhando no ninho

O ninho é um CLI Rust (edição 2024, MSRV 1.88) para os modelos da Maritaca AI. [CONTRIBUTING.md](CONTRIBUTING.md) explica o fluxo de contribuição.

## Padrão de código v1

- **Nível de exposição:** 2 (interno ou de apoio; CLI open source, sem serviço no ar com receita ou tráfego pago).
- **Verificação única:** `sh scripts/verificar.sh` (formatação, checagem de tipos, lint, testes e build). O mesmo comando roda no CI.
- **Check final:** `gate`; vermelho não mergeia.
- **Baseline de legado:** vazio — a `main` está verde em formatação, lint, testes e build; a catraca barra só problema novo.

## Comandos

- Compilar: `cargo build --locked`
- Ver opções do CLI: `cargo run --locked -- --help`
- Formatar: `cargo fmt --all`
- Lint: `cargo clippy --locked --all-targets -- -D warnings`
- Testes: `cargo test --locked --all-targets`; só o binário: `cargo test --locked --test cli`
- Versão mínima: `cargo +1.88.0 test --locked --all-targets`

## Onde mexer

- `src/main.rs` liga os argumentos e a configuração ao modo interativo ou `-p`.
- `src/agent.rs` orquestra o cliente e as ferramentas; `src/client.rs` envia requisições e processa o stream da Responses API.
- `src/tools.rs` contém as ferramentas e verifica os caminhos; `src/instructions.rs` carrega instruções do projeto.
- `src/config.rs` resolve TOML, ambiente e argumentos. `src/tui.rs` cuida do terminal em tela cheia, `src/app.rs` trata eventos e layout, e `src/transcript.rs` renderiza a conversa. `src/ui.rs` cuida do modo texto e de `-p`; `src/sanitize.rs` filtra sequências de controle.
- `tests/cli.rs` testa o binário com processos isolados, diretórios temporários e um servidor local. Use dados sintéticos, sem chamadas reais à Maritaca nos testes.

## Ao mudar o comportamento

- Mantenha mensagens ao usuário e documentação em português do Brasil; preserve códigos de saída e a separação stdout/stderr, salvo mudança explícita.
- Não enfraqueça confirmações ou a política de caminhos. Não exponha credenciais em logs, argumentos, erros ou fixtures.
- Preserve a MSRV e versione o `Cargo.lock`. Ao mudar flags ou configuração, atualize `README.md` e, se aplicável, `config.example.toml`.
- Valide mudanças em caminhos e processos com atenção às diferenças entre Windows e Unix.
