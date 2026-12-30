# QA interativo sem chave real

Em um terminal na raiz do clone, execute:

```sh
cargo test --locked --test cli qa_interativo -- --ignored --nocapture
```

O teste usa o próprio binário do ninho, o servidor HTTP de loopback dos testes de integração, uma chave fictícia e um diretório temporário para configuração e histórico. O servidor tem apenas uma resposta por execução. O teste falha se não receber exatamente um prompt.

1. Confira que o ninho abriu em tela cheia. Digite `/ajuda` e pressione Enter para ver a lista de comandos.
2. Envie um prompt curto, como `Responda em uma linha`. Confira a mensagem `Resposta simulada do ninho.`.
3. Use `/sair`. O terminal deve voltar ao normal e o teste deve terminar com sucesso.

O terminal precisa aceitar tela cheia (não use `TERM=dumb`). No GitHub Actions, o workflow **QA interativo** exercita a interface em um pseudo-terminal Linux e verifica a saída da tela alternativa. Para alterações de interface, rode também a sessão manual no terminal e sistema operacional que você usa.
