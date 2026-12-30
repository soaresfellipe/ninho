# Ambiente de desenvolvimento em contêiner

Com o Docker e a extensão Dev Containers instalados, abra o clone no VS Code e execute **Dev Containers: Reopen in Container**. Também é possível abrir um Codespace para o repositório. A primeira inicialização baixa a imagem Rust e as dependências bloqueadas em `Cargo.lock`.

Para verificar o ambiente sem acesso à API da Maritaca, execute `cargo run --locked -- --help`.

## Hook opcional de pré-commit

Em um clone, instale `rustfmt` e `clippy` com `rustup component add rustfmt clippy` e execute `git config --local core.hooksPath .githooks`. Antes de cada commit, o hook verifica a formatação e executa Clippy. O CI continua fazendo as verificações, mesmo em clones sem hook.

O hook verifica a árvore de trabalho, não os trechos preparados para o commit. Depois de `git add -p`, revise `git diff --cached` para conferir o que realmente entrará no commit. O CI valida o conteúdo enviado.

Se você já usa hooks próprios, verifique `git config --get core.hooksPath` antes de substituir a configuração. Para remover a configuração local do ninho, use `git config --local --unset core.hooksPath`.
