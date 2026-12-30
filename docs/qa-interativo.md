# QA interativo sem chave real

Em um terminal na raiz do clone, execute:

```sh
cargo test --locked --test cli qa_interativo -- --ignored --nocapture
```

O teste usa o próprio binário do ninho, o servidor HTTP de loopback dos testes de integração, uma chave fictícia e um diretório temporário para configuração e histórico. O servidor tem apenas uma resposta por execução. O teste falha se não receber exatamente um prompt.

1. Digite `/ajuda` e confira a lista de comandos.
2. Envie um prompt curto, como `Responda em uma linha`. Confira a mensagem `Resposta simulada do ninho.`.
3. Use `/sair`. O terminal deve voltar ao normal e o teste deve terminar com sucesso.

No GitHub Actions, o workflow **QA interativo** executa a mesma entrada em um pseudo-terminal Linux. Para alterações de interface, rode também a sessão manual no terminal e sistema operacional que você usa.
