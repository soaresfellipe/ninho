# ninho

Agente de código no terminal para os modelos da [Maritaca AI](https://docs.maritaca.ai/) (`S5`, `S5-br-sp`, `S5-nano` e família Sabiá 4).

O `ninho` conversa com o modelo em streaming, lê e edita arquivos do seu projeto, busca com glob/grep e executa comandos no shell (PowerShell no Windows, `sh` no Linux/macOS). Antes de escrever arquivos, rodar comandos ou acessar qualquer caminho fora do diretório do projeto, ele pede confirmação; você pode liberar tudo com `-y` ou `/auto`.

```
› Crie um script Python que converte CSV em JSON e teste com um exemplo
● Escrever(converter.py)
  │ + import csv, json, sys
  │ + ...
╭⚠ Permitir write converter.py? ───────────────────────────────────────╮
│❯ Sim                                                                  │
│  Sim, liberar nesta sessão                                            │
│  Não                                                                  │
│ ↑/↓ escolhe · Enter confirma · Esc nega · 1/2/3 atalho                │
╰───────────────────────────────────────────────────────────────────────╯
  ⎿ Sim
  ⎿ Arquivo criado: converter.py (1200 bytes, 42 linhas).
● Shell(python converter.py exemplo.csv)
  ⎿ {"nome": "Ana", "idade": 30} · [código de saída: 0]
 S5 · esforço xhigh · 1.801 tokens · R$ 0,00204 · confirmações ligadas
```

## Requisitos

- Rust 1.88 ou mais recente (edição 2024) só para compilar.
- Uma chave da API da Maritaca AI: crie em <https://plataforma.maritaca.ai/chaves-de-api>.
- Windows 10/11 com PowerShell (preferência por `pwsh` 7; usa `powershell` 5.1 se não houver), ou Linux/macOS com `sh`.

## Instalação

### 1. Instalar sem compilar, com o script

No Windows x64, abra o PowerShell:

```powershell
irm https://raw.githubusercontent.com/soaresfellipe/ninho/main/install.ps1 | iex
```

O script instala em `%LOCALAPPDATA%\ninho\bin` e adiciona a pasta ao PATH do usuário. Não precisa de administrador. O executável não é assinado; o SmartScreen pode mostrar um aviso ao abri-lo.

No Linux x64 (glibc 2.35 ou mais recente, como Ubuntu 22.04) e no macOS Intel ou Apple Silicon, com `curl` e `unzip`:

```sh
curl -fsSL https://raw.githubusercontent.com/soaresfellipe/ninho/main/install.sh | sh
```

O script instala em `~/.local/bin`. Se necessário, acrescente `export PATH="$HOME/.local/bin:$PATH"` ao arquivo de inicialização do seu shell.

Os dois scripts baixam a versão pública mais recente e verificam o SHA-256 antes de instalar. Para escolher outra versão publicada, salve o script e execute `.\install.ps1 -Version v0.2.0` no PowerShell ou `sh install.sh v0.2.0` no Linux/macOS.

### 2. Baixar o binário manualmente

Em [GitHub Releases](https://github.com/soaresfellipe/ninho/releases), escolha o ZIP do seu sistema e arquitetura. Compare o SHA-256 do ZIP com a linha correspondente em `SHA256SUMS` (`Get-FileHash` no PowerShell, `sha256sum` no Linux ou `shasum -a 256` no macOS). Extraia o executável para uma pasta no PATH. No Linux/macOS, se necessário, rode `chmod +x ninho`.

### 3. Compilar com o Cargo

```bash
cargo install --git https://github.com/soaresfellipe/ninho
```

Para compilar a partir do código local:

```bash
git clone https://github.com/soaresfellipe/ninho
cd ninho
cargo install --path .
```

## Atualização

Se você instalou pelo script ou baixou o binário manualmente, rode no shell, fora da sessão em tela cheia:

```sh
ninho atualizar
```

O comando consulta a última versão pública, verifica o SHA-256 do ZIP e substitui o executável somente se houver uma versão mais nova. No Windows ele mantém o binário anterior como `ninho.exe.old`, que pode ser apagado depois que o atualizador sair. Não precisa de chave da Maritaca.

Para uma instalação feita pelo Cargo, use `cargo install --force --git https://github.com/soaresfellipe/ninho` ou, no clone atualizado, `cargo install --force --path .`.

## Configuração da chave

Defina a variável de ambiente `MARITACA_API_KEY`. No PowerShell (Windows), para o seu usuário:

```powershell
[Environment]::SetEnvironmentVariable('MARITACA_API_KEY', '<sua-chave>', 'User')
```

Depois abra um novo terminal. Em Linux/macOS, coloque `export MARITACA_API_KEY='<sua-chave>'` no seu `~/.bashrc`, `~/.zshrc` ou equivalente.

A chave também pode ficar no arquivo de configuração (`api_key = "..."`), mas variáveis de ambiente são o caminho recomendado. O `ninho` nunca imprime nem grava a chave em log.

## Uso

### Modo interativo

```bash
ninho
```

Em um terminal interativo, o `ninho` abre em **tela cheia** (tela alternativa): a conversa ocupa a área principal com rolagem própria, a caixa de entrada fica fixa embaixo e o rodapé mostra modelo, esforço, tokens, custo estimado e o estado das confirmações. Em janela estreita o rodapé prioriza modelo e custo, depois tokens e o estado das confirmações (`confirmações`/`auto`), deixando o esforço por último para não truncar rótulos no meio. Ao abrir, a conversa mostra um cabeçalho compacto com versão, modelo/esforço, pasta e uma dica curta; a política de acesso e os atalhos completos ficam em `/ajuda`.

- **Digite e `Enter`** envia. `Ctrl+J`, `Alt+Enter`, `Shift+Enter` ou `\` + `Enter` quebram a linha.
- **`/`** abre a lista de comandos com autocompletar: digite para filtrar, `↑/↓` escolhem, `Tab` completa, `Enter` aceita e `Esc` fecha. `Enter` só executa o comando quando ele é a entrada inteira; com o menu aberto no meio de uma frase, `Enter` completa o token e preserva o resto do texto sem executar nada (o próximo `Enter` envia a mensagem).
- **`@`** cita arquivos do projeto: digite `@` e parte do caminho para filtrar; `Tab`/`Enter` inserem `@caminho`. O `.gitignore` é respeitado mesmo fora de repositório git, diretórios pesados (`node_modules`, `target`, `vendor` etc.) são ignorados e dotfiles aparecem normalmente.
- **Histórico**: `↑/↓` percorrem as mensagens anteriores quando a entrada tem uma linha só (com várias linhas, movem o cursor). Salvo em `%APPDATA%\ninho\history.txt` no Windows ou `~/.config/ninho/history.txt` no Linux/macOS.
- **Rolagem**: roda do mouse, `PageUp`/`PageDown` e `Ctrl+Home`/`Ctrl+End` (topo/fim). A conversa volta sozinha para o fim quando chega conteúdo novo, se você já estava no fim; quando não está, aparece um indicador de conteúdo acima.
- **Cancelar**: `Esc` cancela o turno sem fechar o `ninho` e impede o início das ferramentas pendentes, mesmo em `--auto`. O texto parcial fica marcado com `(resposta cancelada)`, mas o turno não é reenviado ao modelo. Uma requisição interrompida não conta como resposta concluída e pode deixar o custo `(parcial)`; o uso já recebido é preservado. Uma resposta final já completa, sem ferramentas pendentes, continua válida. `Ctrl+C` limpa a entrada ou cancela a resposta; duas vezes seguidas em até 2 s encerram. `Ctrl+D` com a entrada vazia também encerra.
- **Copiar texto**: o `ninho` captura o mouse para a roda rolar a conversa. No Windows Terminal, use `Shift` + arrastar para selecionar; ou rode `/mouse` para liberar a captura do mouse e arrastar normalmente (rode de novo para voltar a capturar).
- **Ao sair** (`/sair`, `Ctrl+C` duas vezes, `Ctrl+D`, erro ou pânico), o terminal é restaurado (cursor, cores e tela normal) e o `ninho` imprime um resumo curto da sessão com respostas, tokens e custo estimado.

A interface se adapta ao redimensionamento. Sem cor (`NO_COLOR`, `TERM=dumb`) usa estilos sem cor; sem Unicode (`NINHO_ASCII=1`, `TERM=dumb` ou console legado do Windows) troca caixas, spinner e símbolos por equivalentes ASCII. A renderização de Markdown, realce de código, diffs e menus é feita pelo próprio `ninho` (sem depender de utilitários externos). Quando a entrada ou a saída não é um terminal (pipe, redirecionamento) ou `NINHO_PLAIN=1` está definido, o `ninho` cai no modo texto simples, sem tela cheia, lendo linhas do stdin.

Comandos disponíveis na conversa:

| Comando | O que faz |
| --- | --- |
| `/ajuda` | Mostra a ajuda, os atalhos e a política de acesso (confirmações para `write`, `edit`, `shell` e caminhos fora do projeto; `-y`/`/auto`) |
| `/modelo [nome]` | Lista os modelos ou troca o modelo da sessão |
| `/esforco [nivel]` | Mostra ou define o `reasoning_effort` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh` ou `padrao`) |
| `/raciocinio` | Mostra ou oculta o raciocínio do modelo |
| `/auto` | Liga/desliga a aprovação automática de `write`, `edit` e `shell` |
| `/mouse` | Liga/desliga a captura do mouse na tela cheia (para copiar texto) |
| `/custo` | Mostra tokens e custo estimado da sessão |
| `/sessoes [número]` | Lista as sessões desta pasta; com um número, retoma a conversa escolhida |
| `/nova` ou `/limpar` | Começa uma conversa nova sem apagar a anterior |
| `/sair` | Encerra (também funciona `Ctrl+D` com a entrada vazia ou `Ctrl+C` duas vezes) |

### Modo não interativo

```bash
ninho -p "Crie um README.md com instruções de uso do projeto" --auto
```

O texto final do assistente vai para o stdout; o progresso das ferramentas, avisos e o uso de tokens vão para o stderr. Assim dá para usar em scripts: `ninho -p "..." --auto > resposta.txt`.

Sem `--auto`, ferramentas que alteram arquivos, rodam comandos ou acessam caminhos fora do diretório do projeto ficam bloqueadas quando não há terminal interativo (e são pedidas na confirmação quando há). O `-p` continua simples e amigável para scripts, com o mesmo formato de antes. O `-p` retorna código diferente de zero se a resposta final vier vazia (inclusive depois de usar ferramentas) ou se o stream terminar antes de `response.completed` (resposta interrompida).

### Flags

| Flag | Descrição |
| --- | --- |
| `-p, --prompt <TAREFA>` | Executa uma tarefa e sai (modo não interativo) |
| `-c, --continuar` | Retoma a última sessão disponível da pasta atual |
| `--retomar` | Mostra a lista de sessões da pasta atual para escolher |
| `-m, --model <MODELO>` | Modelo da Maritaca (padrão: `S5`) |
| `--effort <NIVEL>` | Esforço de raciocínio: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| `-y, --auto` | Aprova automaticamente `write`, `edit`, `shell` e acesso fora do diretório do projeto (também aceita `--yolo`) |
| `--show-reasoning` | Mostra o raciocínio (resumo no S5; texto puro no S5-nano) |
| `--max-output-tokens <N>` | Limite de tokens de saída por resposta |
| `--base-url <URL>` | URL base da API (padrão: `https://chat.maritaca.ai/api`) |
| `--log <ARQUIVO>` | Grava diagnóstico local JSONL; não sobrescreve um arquivo existente |

Use `ninho relatar-erro --log <ARQUIVO>` para ler um diagnóstico e gerar um rascunho, sem publicar nada. Veja o [guia de diagnóstico](docs/solucao-de-problemas.md#gerar-um-rascunho-de-relato).

As sessões são salvas localmente a cada etapa da conversa, inclusive no modo `-p`. Ao retomar no modo interativo, o ninho mostra as mensagens anteriores e restaura o custo acumulado. `ninho sessoes --limpar` remove as sessões inativas há mais de 30 dias, de todas as pastas; não há exclusão automática. Veja onde os dados ficam na seção [Sessões salvas](PRIVACIDADE.md#sessões-salvas).

## Modelos e preços

Preços de tabela por 1 milhão de tokens (R$), conforme a [página de preços](https://docs.maritaca.ai/en/precos):

| Modelo | Contexto | Entrada | Saída | Entrada em cache |
| --- | --- | --- | --- | --- |
| `S5` (padrão) | 1M | 0,50 | 2,50 | 0,05 |
| `S5-br-sp` | 1M | 0,65 | 3,25 | 0,065 |
| `S5-nano` | 256K | 0,10 | 0,60 | 0,01 |
| `sabia-4-thinking` | 1M | 5,00 | 40,00 | 1,25 |
| `sabia-4` | 128K | 5,00 | 20,00 | 1,25 |
| `sabiazinho-4` | 128K | 1,00 | 4,00 | 0,25 |

As variantes `-br-sp` dos modelos Sabiá 4 custam 30% a mais. Os tokens de raciocínio são cobrados como saída e aparecem dentro de `output_tokens` (o `ninho` mostra quantos foram de raciocínio). O custo exibido é uma estimativa com os preços de tabela padrão, já considerando o desconto de tokens em cache quando a API informa `cached_tokens`; descontos de horário off-peak, Flex e Batch não são aplicados.

## Ferramentas

| Ferramenta | Argumentos | Confirmação? |
| --- | --- | --- |
| `read` | `path`, `offset?`, `limit?` | só fora do diretório do projeto |
| `list` | `path?`, `pattern?` (glob, ex.: `**/*.rs`) | só fora do diretório do projeto |
| `grep` | `pattern` (regex), `path?`, `glob?`, `ignore_case?`, `literal?` | só fora do diretório do projeto |
| `write` | `path`, `content` | sim (fora do projeto, com aviso extra) |
| `edit` | `path`, `old_string`, `new_string`, `replace_all?` | sim (fora do projeto, com aviso extra) |
| `shell` | `command`, `timeout_secs?` | sim |

Detalhes:

- Caminhos relativos são resolvidos a partir do diretório onde o `ninho` foi iniciado.
- **Política de caminhos.** `read`, `list`, `grep`, `write` e `edit` só rodam sem confirmação quando o caminho resolvido fica dentro do diretório de trabalho. O `ninho` resolve `..`, caminhos absolutos e o destino real de links simbólicos e junções pelo caminho canônico: se o destino sair do projeto, a chamada pede confirmação com um aviso explícito. Em `-p` sem terminal e sem `--auto`, esse acesso é negado e o modelo recebe um erro claro. Essa política vale para as **ferramentas de arquivo**, não para o que um comando de `shell` faz: a ferramenta `shell` já pede confirmação sempre que não está em modo automático, mas o comando em si roda com as permissões do seu usuário e pode acessar outros diretórios. Em `write` para um arquivo existente dentro do projeto, a prévia avisa que o arquivo será sobrescrito por completo e mostra o início do conteúdo atual. Para caminho **fora** do diretório do projeto, a prévia de `write` e `edit` não lê nem exibe o conteúdo do arquivo: mostra só o caminho canônico, o tamanho e a data de modificação, além da mudança proposta.
- `edit` faz substituição exata; se o trecho aparecer mais de uma vez, pede mais contexto ou `replace_all: true`. Funciona em arquivos com quebras CRLF (inclusive trechos de várias linhas) e preserva o tipo de quebra de linha do arquivo ao gravar. Arquivos que não estão em UTF-8 válido são recusados para não corromper o conteúdo (use `write` ou converta antes).
- `read`, `edit` e `write` recusam arquivos acima de 2 MB (`read` avisa e sugere `grep` ou `shell`; `edit` e `write` recusam, inclusive sobrescrever um arquivo existente grande ou enviar conteúdo novo grande demais). O tamanho é checado via metadados antes de ler, e a leitura nunca carrega mais que o limite. `read` em um diretório devolve um erro que indica usar `list`.
- `list` com `pattern` aceita apenas padrões relativos ao diretório consultado, sem `..` nem caminho absoluto.
- `grep` respeita `.gitignore` mesmo fora de um repositório git, ignora arquivos ocultos/binários e limita a 200 ocorrências por chamada.
- `shell` usa PowerShell no Windows (`pwsh -NoLogo -NoProfile -NonInteractive -Command ...`, com fallback para `powershell`) e `sh -c` no Linux/macOS. Comandos interativos não são suportados. O processo filho não recebe `MARITACA_API_KEY` nem nenhuma variável `NINHO_*`. O timeout padrão é 120 s (configurável até 600 s); ao estourar, o processo é encerrado junto com seus descendentes (árvore de processos) e o que já foi produzido é devolvido.
- Resultados muito grandes são truncados para caber no contexto.
- **Prévias de confirmação.** A prévia mostra até 40 linhas por bloco e diz explicitamente quando corta (`prévia truncada: N linhas omitidas de M`); linhas muito longas são marcadas com `[linha truncada]`. Em `edit`, a prévia mostra o contexto do arquivo ao redor do trecho e avisa quantas linhas ficaram fora. Sequências ANSI/escape e caracteres de controle vindos de arquivos, comandos e do modelo são removidos de tudo o que é impresso no terminal.

Na tela cheia, a confirmação aparece como um menu com três opções — `Sim`, `Sim, liberar nesta sessão` e `Não` — navegável com `↑/↓` (ou `Tab`), atalhos `1`/`2`/`3`, `Enter` confirma e `Esc` nega. A prévia mostra a mudança proposta (no `edit`, o contexto do arquivo e o diff; no `write`, o início do conteúdo; fora do projeto, só caminho, tamanho e data). Em modo texto simples, responda `s` (permite uma vez), `n` (nega, e o modelo é avisado para propor outra coisa) ou `a` (libera `write`, `edit`, `shell` e acesso fora do diretório do projeto pelo resto da sessão).

## AGENTS.md

Se existir um arquivo `AGENTS.md` no diretório de trabalho (ou em diretórios acima dele, até a raiz), o conteúdo é incluído nas instruções do projeto enviadas ao modelo. Quando há mais de um, os mais próximos vêm depois e têm prioridade. O limite de leitura é de 64 KB por arquivo.

As instruções do `AGENTS.md` ficam **abaixo** das regras de segurança do sistema nas instruções enviadas ao modelo: elas orientam o estilo e as convenções do projeto, mas não podem desativar confirmações, mudar a política de caminhos ou relaxar as regras sobre credenciais. Se um `AGENTS.md` pedir algo assim, o `ninho` deve ignorar esse trecho e avisar você.

## Configuração

Além das variáveis de ambiente e flags, o `ninho` lê um arquivo TOML (veja [`config.example.toml`](config.example.toml)):

- Windows: `%APPDATA%\ninho\config.toml` (e, se não existir, `%USERPROFILE%\.config\ninho\config.toml`, usando `HOME` se `USERPROFILE` não estiver definida)
- Linux/macOS: `$XDG_CONFIG_HOME/ninho/config.toml` ou `~/.config/ninho/config.toml`
- Qualquer caminho alternativo: variável `NINHO_CONFIG=/caminho/config.toml`

Chaves desconhecidas no TOML são erro de configuração (código 2), para pegar erros de digitação como `auto_aproved`. Uma `base_url` inválida também falha na hora com código 2, sem tentativas de conexão.

```toml
model = "S5"
reasoning_effort = "medium"
max_output_tokens = 16384
show_reasoning = false
auto_approve = false
shell_timeout_secs = 120
# api_key = "..."   # prefira MARITACA_API_KEY
# base_url = "https://chat.maritaca.ai/api"
```

Variáveis de ambiente:

| Variável | Equivalente |
| --- | --- |
| `MARITACA_API_KEY` | Chave da API |
| `NINHO_MODEL` | `model` |
| `NINHO_REASONING_EFFORT` | `reasoning_effort` |
| `NINHO_MAX_OUTPUT_TOKENS` | `max_output_tokens` |
| `NINHO_SHOW_REASONING` | `show_reasoning` (`1`/`true`/`sim`) |
| `NINHO_AUTO_APPROVE` | `auto_approve` (`1`/`true`/`sim`) |
| `NINHO_SHELL_TIMEOUT_SECS` | `shell_timeout_secs` |
| `NINHO_BASE_URL` | `base_url` |
| `NINHO_CONFIG` | Caminho do arquivo de configuração |
| `NINHO_LOG` | Caminho do log opcional, quando `--log` não é usado (não é uma chave TOML) |

Precedência: padrões < arquivo < variáveis de ambiente < flags da linha de comando.

## Decisões de projeto

- **Responses API em vez de Chat Completions.** A Maritaca recomenda a Responses API (`POST /v1/responses`) para projetos novos, e é nela que o fluxo de raciocínio + ferramentas está documentado por completo: cada resposta traz itens `reasoning` (com `encrypted_content` no S5 e texto puro no S5-nano) junto com os itens `function_call`. O `ninho` usa o modo sem estado (`store: false`, `include: ["reasoning.encrypted_content"]`) e devolve os itens de `output` no `input` da chamada seguinte, para o modelo retomar o raciocínio em vez de recomeçar a cada ferramenta. Na Chat Completions não há mecanismo documentado para devolver o raciocínio do S5. Veja [Reasoning](https://docs.maritaca.ai/en/reasoning) e [Responses API](https://docs.maritaca.ai/en/responses-api).
- **Raciocínio no terminal.** No S5 o raciocínio é confidencial e só chega criptografado; com `--show-reasoning` o `ninho` pede `reasoning.summary: "auto"` e mostra o resumo em cinza. No S5-nano o raciocínio vem em texto puro e é exibido quando o item final chega (o stream não tem deltas de raciocínio).
- **Tela cheia com `ratatui`, streaming e cancelamento.** A interface interativa usa `ratatui`/`crossterm` em tela alternativa, com a conversa em blocos (cabeçalho compacto de boas-vindas, mensagens, Markdown com realce de código, ferramentas `● Ferramenta(arg)` com resultado resumido em `⎿`, diffs coloridos com quebra marcada em janela estreita), caixa de entrada com borda e dicas, autocompletar de `/` e `@`, rodapé com prioridade em janela estreita e um menu de confirmação com prévia, uma linha de respiro acima e altura reduzida em janelas baixas. A paleta é verde (maritaca) com destaque amarelo. O cancelamento (`Esc`) usa um `CancelToken` verificado a cada evento do stream e durante o backoff dos retries: o cliente devolve `Cancelled` sem esperar o servidor, o agente descarta o turno cancelado do histórico e marca o custo como parcial, e a interface marca o texto parcial; uma resposta que já chegou completa não é descartada por um `Esc` tardio. Antes de existir `ratatui`, a primeira versão usava `rustyline`; hoje há um fallback em modo texto para pipes e `NINHO_PLAIN=1`.
- **Cliente HTTP.** `reqwest` com Rustls (sem OpenSSL), timeout por operação de 600 s (modelos de raciocínio podem ficar longos períodos sem enviar bytes) e retries com backoff exponencial (1 s, 2 s, 4 s… até 30 s, respeitando `Retry-After`) para 408/409/425/429/5xx, falhas de conexão e timeouts transitórios. 401/403/400 não são repetidos e têm mensagens próprias em português; erros de configuração (URL inválida, cabeçalho malformado) falham na hora, sem retries. Um stream que termina sem `response.completed` é erro: a resposta pode estar incompleta e o comando retorna código diferente de zero.
- **Testes sem rede.** O cliente é testado contra um servidor HTTP local (`tiny_http`) com respostas simuladas, incluindo SSE, erros e retries. O loop do agente usa um cliente roteirizado. Os testes do binário também usam um servidor local com um `--base-url` apontando para ele.

## Desenvolvimento

Para preparar o ambiente e abrir seu primeiro PR, leia o [guia de contribuição](CONTRIBUTING.md). Para relatar uma falha em particular, siga a [política de segurança](SECURITY.md).

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --all-targets
```

O CI no GitHub Actions roda formatação, clippy, testes e build de release em `ubuntu-latest` e `windows-latest`, além de um job com a versão mínima do Rust declarada em `Cargo.toml` (`rust-version = "1.88"`), também em `ubuntu-latest` e `windows-latest`. Para manter essa MSRV, o `Cargo.lock` fixa `windows-registry` 0.101.0 (a 0.100 exige Rust 1.95); as dependências da interface (`ratatui`, `crossterm`, `pulldown-cmark`, `unicode-width`) compilam e passam nos testes no Rust 1.88.

Estrutura:

- `src/client.rs`: cliente da Responses API (SSE, function calls, usage, erros, retries e cancelamento)
- `src/agent.rs`: loop do agente (histórico, ferramentas, aprovação, estatísticas)
- `src/tools.rs`: ferramentas `read`, `write`, `edit`, `list`, `grep` e `shell`
- `src/config.rs`: configuração (TOML + ambiente + flags)
- `src/instructions.rs`: instruções do sistema e leitura de `AGENTS.md`
- `src/sanitize.rs`: remoção de sequências ANSI/escape e caracteres de controle antes de escrever no terminal
- `src/theme.rs`: paleta verde/amarelo, níveis de cor e degradação para ASCII
- `src/textutil.rs`: largura de texto, quebra e truncamento de linhas com estilos
- `src/markdown.rs` e `src/highlight.rs`: renderização de Markdown e realce de código
- `src/diff.rs`: diff por linhas para prévias e resultados de `write`/`edit`
- `src/complete.rs`: comandos `/` e busca de arquivos para `@`
- `src/input.rs`: editor de entrada (cursor, linhas visuais, histórico)
- `src/transcript.rs`: blocos da conversa e renderização (boas-vindas, mensagens, ferramentas, avisos)
- `src/app.rs`: estado da tela cheia (eventos, atalhos, rolagem, menu de confirmação, layout)
- `src/tui.rs`: terminal alternativo, loop de eventos, restauração e resumo ao sair
- `src/commands.rs`: comandos `/` comuns aos dois modos
- `src/ui.rs`: apresentação em modo texto/`-p` (streaming, raciocínio, confirmação, uso/custo)
- `src/usage.rs`: preços, tokens e formatação em R$
- `src/main.rs`: CLI (modo interativo em tela cheia, fallback texto e `-p`)

## Limitações conhecidas

- `Esc` cancela a resposta no cliente na hora, mas o pedido HTTP já enviado pode continuar sendo processado pela API; tokens já consumidos antes do cancelamento podem não aparecer no uso da sessão se a API não chegar a enviar `usage`. Por isso o custo fica marcado como `(parcial)` depois de um cancelamento.
- `Esc` durante uma ferramenta `shell` em execução não mata o processo filho: o comando termina (respeitando o timeout) e só então o cancelamento encerra o turno.
- No modo texto simples (sem tela cheia), a entrada é lida linha a linha, sem menus de autocompletar nem rolagem própria; `Ctrl+C` nesse modo encerra o processo em vez de limpar a linha.
- A ferramenta `shell` não suporta comandos interativos nem mantém estado entre chamadas (cada comando roda em um shell novo).
- Não há compactação automática de histórico: conversas muito longas podem se aproximar do limite de contexto do modelo (`/limpar` zera a sessão).
- O custo é estimado com os preços de tabela padrão; promoções de horário, Flex e Batch não são consideradas.
- Ainda não há ferramentas nativas da Maritaca (busca na web, execução de código no servidor etc.).

## Privacidade e suporte

Para informações sobre o envio à API e os arquivos locais, veja [Privacidade](PRIVACIDADE.md). Se algo não funcionar, consulte [Solução de problemas](docs/solucao-de-problemas.md).

## Licença

MIT — veja [LICENSE](LICENSE).
