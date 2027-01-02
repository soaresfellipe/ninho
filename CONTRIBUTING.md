# Como contribuir

O ninho é um CLI em Rust para usar os modelos da Maritaca AI. Melhorias na documentação, relatos de bugs e testes são tão bem-vindos quanto mudanças no código.

## Ambiente e testes

Instale Git e [Rust via rustup](https://rustup.rs/) (mínimo: 1.88). No Windows com o alvo MSVC padrão, aceite os pré-requisitos oferecidos pelo rustup ou instale o Visual Studio Build Tools com a carga de trabalho **Desenvolvimento para desktop com C++**.

Em um clone, rode:

```sh
rustup component add rustfmt clippy
cargo build --locked
cargo run --locked -- --help
```

Os testes não precisam de uma conta da Maritaca nem de uma chave real. Quando testam o cliente HTTP, usam um servidor local; seu ambiente precisa permitir conexões de loopback.

Antes de abrir um PR, rode o comando único de verificação, o mesmo que o CI executa:

```sh
sh scripts/verificar.sh
```

Ele roda formatação, checagem de tipos, lint, testes e build. Se preferir rodar cada etapa separadamente, os comandos locais abaixo usam `--locked` para impedir alterações involuntárias no `Cargo.lock`; o CI padrão não exige essa opção.

```sh
cargo fmt --all -- --check
cargo check --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets
cargo build --locked
```

Se mexer nas dependências, mantenha `Cargo.lock` no PR e verifique `cargo +1.88.0 test --locked --all-targets` (instale essa versão via `rustup toolchain install 1.88.0`).

Veja também como abrir o [devcontainer ou instalar o hook de pré-commit](.devcontainer/README.md).

## Issues e PRs

1. Procure uma [issue existente](https://github.com/soaresfellipe/ninho/issues). Para começar, veja [`good first issue`](https://github.com/soaresfellipe/ninho/labels/good%20first%20issue) e [`help wanted`](https://github.com/soaresfellipe/ninho/labels/help%20wanted). Se encontrar uma falha de segurança, siga [SECURITY.md](SECURITY.md) em vez de abrir uma issue pública.
2. Faça um fork, crie uma branch a partir de `main` e mantenha o PR focado em uma mudança. Para mudanças grandes, combine o escopo numa issue primeiro.
3. Descreva o problema, o que mudou e como testou. Inclua um teste de regressão para correções de comportamento e ajuste a documentação quando mudar um comando, uma opção ou um padrão.
4. Abra o PR contra `main`. O mantenedor revisa a contribuição antes do merge; o GitHub Actions também confere Linux, Windows e a versão mínima do Rust.

O workflow **Qualidade Rust** roda após o merge na `main` para PRs comuns. O Nextest repete testes que falham para identificar resultados intermitentes, mas o job falha mesmo se uma tentativa posterior passar. Consulte o relatório de testes no artefato do job.

Escreva a documentação e as mensagens de terminal em português do Brasil. Não inclua chaves da API, prompts ou arquivos pessoais em issues, testes ou logs. Leia o [Código de Conduta](CODE_OF_CONDUCT.md).

O mantenedor usa `triagem` quando ainda é preciso confirmar um bug ou esclarecer uma proposta. Depois, classifica o trabalho como `bug`, `documentation`, `enhancement` ou `dívida técnica`. Para propor uma melhoria interna, explique o impacto observado. Use `good first issue` para tarefas pequenas com escopo claro e `help wanted` quando houver espaço para ajuda.
