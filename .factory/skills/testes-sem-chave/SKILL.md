---
name: testes-sem-chave
description: Validar mudanças no CLI Rust sem enviar dados à API da Maritaca.
---

# Testes sem chave real

Para comportamento do binário, rode `cargo test --locked --test cli`. Os testes em `tests/cli.rs` usam diretórios temporários, configuração isolada e servidor HTTP de loopback com respostas da Responses API simuladas. Para reproduzir um erro de configuração, também é possível usar `cargo run --locked -- --help` para conferir as opções sem credenciais.

Ao adicionar um cenário, reaproveite os auxiliares de servidor e processo de `tests/cli.rs`. Teste a saída, o código de retorno e os efeitos no diretório temporário conforme o comportamento esperado. Não use chave real, dados de projeto ou endpoints remotos em fixtures.
