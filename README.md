<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
    <img src="assets/banner-light.svg" alt="Ninho — o agent harness brasileiro para a Maritaca AI" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://bun.sh"><img alt="Runtime: Bun + TypeScript" src="https://img.shields.io/badge/runtime-Bun_%2B_TypeScript-3a9d52?style=for-the-badge&labelColor=112822"></a>
  <a href="https://www.maritaca.ai"><img alt="Modelos: Maritaca S5" src="https://img.shields.io/badge/modelos-Maritaca_S5-5fbf6e?style=for-the-badge&labelColor=112822"></a>
  <a href="#início-rápido"><img alt="Shells: Windows pwsh + POSIX bash" src="https://img.shields.io/badge/shells-Windows_pwsh_%2B_POSIX_bash-e96b3a?style=for-the-badge&labelColor=112822"></a>
  <a href="#arquitetura"><img alt="Protocolo: ACP v1" src="https://img.shields.io/badge/protocolo-ACP_v1-cfe86a?style=for-the-badge&labelColor=112822"></a>
  <a href="#superpoderes-ninho-"><img alt="MCP: zero-bloat" src="https://img.shields.io/badge/MCP-zero_bloat-bcd941?style=for-the-badge&labelColor=112822"></a>
</p>

<p align="center">
  <a href="#por-que-o-ninho">Por que o Ninho?</a> ·
  <a href="#arquitetura">Arquitetura</a> ·
  <a href="#início-rápido">Início rápido</a> ·
  <a href="#modelos-e-custos">Modelos e custos</a> ·
  <a href="#comandos-interativos">Comandos interativos</a> ·
  <a href="#superpoderes-ninho-">Superpoderes <code>ninho-*</code></a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#segurança-e-privacidade">Segurança</a>
</p>

**Um agent harness 100% otimizado para os modelos e a API da Maritaca AI** (`S5`, `S5-nano`, Sabiá 4), construído em Bun + TypeScript para rodar nativo no Windows (PowerShell 7) e no POSIX (bash) — sem Docker, medindo cada turno em reais.

> **Nota.** O Ninho não tem sandbox: no modo padrão `--trust ask`, todo comando de risco `high` pede confirmação antes de executar (e é negado em modo headless). Com `--trust full`, as decisões passam a ser todas do modelo. Você desenha o limite; veja [Segurança e privacidade](#segurança-e-privacidade).

[Início rápido](#início-rápido) · [Flags da CLI](#flags-da-cli) · [Estrutura do projeto](#estrutura-do-projeto)

---

## Por que o Ninho?

O paper do [Microsoft Freehand](https://github.com/microsoft/FreeHand) (`arXiv:2612.02442`) mostrou que harnesses tradicionais tratam o modelo como se precisasse de muletas: prompts que prescrevem estratégia, dezenas de tools prontas, compactação automática em limiar fixo. Para modelos fracos, isso é uma **muleta**. Para modelos fortes, vira uma **jaula** — é a *Crutch-to-Cage Reversal*.

O Ninho aplica essa lição aos modelos da Maritaca e vai além: como a resposta certa **depende do modelo**, ele implementa **dois perfis intercambiáveis sobre o mesmo runtime**, com escolha automática:

| Decisão | Harness típico | `guided` (padrão p/ `S5` e `S5-nano`) | `freehand` (`--profile freehand` / `sabia-4-thinking`) |
|---|---|---|---|
| Estratégia | regras e lembretes em prompt longo | objetivo da tarefa + 4 tools enxutas com `strict: true` | prompt descritivo conciso, sem regras prescritivas |
| Execução | dezenas de tools pré-desenhadas | `read_file`, `edit_file`, `search_files`, `shell` | 1 primitiva: `shell(command, timeout_s)` |
| Memória | compactação automática em limiar fixo | compactação em lote por orçamento (*ObservationPack* reversível) | `transcript.json` editável pelo próprio modelo |
| Verificação | raramente existe | opcional (`--verify`) | opcional (`--verify`) |

O perfil acompanha o modelo e o `effort`, seguindo o princípio de **rippable harness**: os defaults são **calibrados empiricamente** em 60 execuções reais na Maritaca (veja [Calibração empírica A/B](#calibração-empírica-ab-maritaca-ai)). Após a otimização de KV-cache, `guided` alcançou 100% de score no `S5` com maior cache hit mediano (`98,65%` vs `95,13%`) e passou a ser o padrão de `S5` e `S5-nano`; `--profile freehand` segue 100% suportado.

### Pensado para a Maritaca e para o Brasil

- **`ReasoningVault`** — o diferencial do `store: false`. O `S5` devolve raciocínio cifrado (`encrypted_content`) que não pode ser alterado. O Ninho guarda o blob original em `reasoning_vault.json` e projeta `reasoning_ref` legível no `transcript.json`: o modelo edita a memória à vontade, e o cofre reidrata o que sobreviveu — com validação de schema e rollback atômico — mantendo o cache de prefixo de 90% intacto.
- **Medidor em R$ por turno** — custo exato com cache 90%/75%, Flex `-50%`, Noturno BRT 22h–06h `-30%` e `+30%` em `-br-sp`, anexado a cada turno:

  ```text
  [ninho] turno 8 | ctx 34.1k/1M | in 182k (cache 91%) | out 4.2k (reason 3.1k) | R$ 0,024 | 1.4m
  ```

- **Superpoderes nativos sem expor a chave** — uma ponte IPC local (`127.0.0.1` + token efêmero) destrava `ninho-search`, `ninho-data-ocean`, `ninho-ocr` (cache SHA-256), `ninho-image`, `ninho-worker` e `ninho-verify` sem que `MARITACA_API_KEY` jamais apareça no shell do modelo.
- **Soberania e LGPD** — `--br-sp` roda a inferência 100% em São Paulo (data center EVEO), trava `store: false` e grava trilha de auditoria `audit-br-sp.jsonl`.
- **Nativo, sem Docker** — PowerShell 7 no Windows (UTF-8 forçado, `taskkill /T /F` no timeout da árvore de processos) e `bash` em Linux/macOS/WSL (kill de process group).
- **Protocolos abertos de 2026** — `AGENTS.md` + `SKILL.md` com progressive disclosure (3 skills brasileiras prontas: `coding-windows`, `documentos-br`, `dados-brasil`), MCP sob demanda com **0 tokens** no prefixo estático, e servidor **ACP v1** para IDEs.

## Arquitetura

Quatro camadas desacopladas: **Surfaces** (como você fala com o agente), **Brain** (como ele decide), **Session** (o que ele lembra) e **Hands** (como ele age) — sobre o cliente Responses API da Maritaca.

```mermaid
flowchart TB
    subgraph surfaces["Surfaces — src/surfaces/"]
        CLI["CLI / TUI<br/>ninho · ninho run · ninho doctor"]
        ACP["ACP v1<br/>ninho acp (stdio JSON-RPC)"]
    end

    subgraph brain["Brain — src/runtime/"]
        LOOP["loop.ts<br/>AgentSession"]
        PROFILES["profiles/<br/>freehand | guided"]
        POLICY["policy.ts<br/>--trust ask | full"]
        HOOKS["hooks.ts<br/>pre_tool · post_tool · pre_turn · on_stop"]
        SUBS["subagents.ts<br/>worker · verifier"]
    end

    subgraph session["Session — src/session/"]
        STORE["store.ts<br/>JSONL append-only"]
        TRANS["transcript.ts<br/>projeção editável"]
        METER["meter.ts<br/>medidor BRL por turno"]
    end

    subgraph provider["Provider — src/provider/"]
        CLIENT["maritaca.ts<br/>SSE · flex backoff · br-sp"]
        VAULT["reasoning-vault.ts<br/>encrypted_content"]
        PRICING["pricing.ts<br/>tabela oficial BRL"]
        NATIVE["native-tools.ts<br/>web_search · data_ocean · OCR · imagem"]
    end

    subgraph hands["Hands — src/hands/"]
        PWSH["pwsh.ts<br/>Windows · UTF-8 · taskkill /T /F"]
        BASH["bash.ts<br/>POSIX · pgid kill"]
        BRIDGE["bridge-server.ts<br/>IPC 127.0.0.1 + token efêmero"]
    end

    API["Maritaca AI<br/>POST /v1/responses (store: false)"]
    BINS["bin/ninho-*<br/>search · data-ocean · ocr · image · worker · verify"]

    CLI --> LOOP
    ACP --> LOOP
    LOOP --> PROFILES --> POLICY --> HOOKS
    LOOP --> SUBS
    LOOP <--> TRANS
    TRANS --> VAULT
    TRANS --> STORE
    METER --> PRICING
    LOOP --> CLIENT
    CLIENT --> VAULT
    CLIENT --> API
    POLICY --> PWSH
    POLICY --> BASH
    PWSH --> BRIDGE
    BASH --> BRIDGE
    BRIDGE --> BINS
    BINS --> NATIVE
    NATIVE --> API
```

## Início rápido

Pré-requisito único: **[Bun](https://bun.sh) 1.4+**. Sem Docker, sem Python, sem Node obrigatório.

```bash
git clone https://github.com/soaresfellipe/ninho.git
cd ninho
bun install
```

Configure a chave da [plataforma Maritaca](https://plataforma.maritaca.ai) no arquivo `.env` (ou no ambiente):

```sh
MARITACA_API_KEY=sua-chave-aqui
```

Verifique o ambiente — o `doctor` nunca imprime a chave:

```bash
bun run start doctor
```

### Modos de uso

```bash
bun run start                          # REPL interativo com streaming de raciocínio
bun run start run "corrigir o teste quebrado em tests/"   # headless: executa até o fim e sai
bun run start acp                      # servidor ACP v1 para IDEs e editores
```

### Modos especiais

| Objetivo | Comando |
|---|---|
| Soberania/LGPD (inferência em SP, `+30%`, auditoria) | `bun run start --br-sp` |
| Economia Flex (`-50%`, pode enfileirar) | `bun run start --flex` |
| Modelo compacto com perfil estruturado | `bun run start --model S5-nano --profile guided` |
| Verifier independente a cada turno | `bun run start --verify` |
| Retomar uma sessão | `bun run start --session <id>` |

Tudo funciona combinado: `bun run start --br-sp --flex --verify` roda soberano, barato e verificado.

## Modelos e custos

Preços oficiais da Maritaca em **BRL por 1M de tokens**, embutidos em `src/provider/pricing.ts` e aplicados pelo medidor a cada turno. O desconto de cache vale só para tokens cacheados; Flex, Batch e Noturno (22h–06h BRT, `-30%`) valem para entrada não cacheada + saída e são mutuamente exclusivos.

| Modelo | Contexto | Saída máx. | Entrada | Saída | Cache | Flex/Batch (-50%) | Noturno (-30%) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `S5` | 1M | 64K | R$ 0,50 | R$ 2,50 | R$ 0,05 (90%) | R$ 0,25 / R$ 1,25 | R$ 0,35 / R$ 1,75 |
| `S5-nano` | 256K | 32K | R$ 0,10 | R$ 0,60 | R$ 0,01 (90%) | R$ 0,05 / R$ 0,30 | R$ 0,07 / R$ 0,42 |
| `sabia-4-thinking` | 1M | — | R$ 5,00 | R$ 40,00 | R$ 1,25 (75%) | R$ 2,50 / R$ 20,00 | R$ 3,50 / R$ 28,00 |
| `sabia-4` | 128K | — | R$ 5,00 | R$ 20,00 | R$ 1,25 (75%) | R$ 2,50 / R$ 10,00 | R$ 3,50 / R$ 14,00 |
| `sabiazinho-4` | 128K | — | R$ 1,00 | R$ 4,00 | R$ 0,25 (75%) | R$ 0,50 / R$ 2,00 | R$ 0,70 / R$ 2,80 |

> **Residência de dados (`--br-sp`):** o sufixo `-br-sp` não cria um novo modelo — é um modificador de residência sobre qualquer modelo da tabela (ex.: `S5` → `S5-br-sp`): a inferência passa a rodar 100% em São Paulo (data center EVEO) com `+30%` nas taxas de token, `store: false` travado e trilha de auditoria local `audit-br-sp.jsonl`. Custos de ferramentas server-side (web search R$ 0,0165/busca + R$ 0,066/página, imagem R$ 0,25, Data Ocean R$ 0,10/GB, OCR R$ 0,020–0,025/página) entram no medidor automaticamente.

## Comandos interativos

No REPL (`bun run start`), tudo muda sem reiniciar a sessão:

| Comando | O que faz |
|---|---|
| `/effort` | esforço de raciocínio: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `/model` | troca o modelo no meio da sessão (ex.: `/model S5-nano`) |
| `/context` | raciocínio no contexto: `all_turns` ou `current_turn` |
| `/profile` | perfil do harness: `auto`, `freehand` ou `guided` |
| `/verify` | roda o Verifier independente sobre o último turno |
| `/trust` | política de risco: `ask` ou `full` |
| `/status` | modelo, perfil, tier, hooks, br-sp, bridge, turnos, custo acumulado em R$ |
| `/help`, `/exit` | ajuda e saída (`/quit` também funciona) |

## Flags da CLI

```text
ninho                        REPL interativo (streaming de raciocínio + texto)
ninho run "<prompt>"         executa uma tarefa até o fim (headless) e sai
ninho doctor                 diagnostica o ambiente (bun, shell, config, chave)
ninho acp                    servidor ACP v1 sobre stdio JSON-RPC
```

| Flag | Valores | Padrão |
|---|---|---|
| `--model` | `S5`, `S5-nano`, `sabia-4-thinking`, `sabia-4`, `sabiazinho-4` | `S5` |
| `--effort` | `none` · `minimal` · `low` · `medium` · `high` · `xhigh` · `max` | `xhigh` |
| `--context` | `all_turns` · `current_turn` | `all_turns` |
| `--profile` | `auto` · `freehand` · `guided` | `auto` |
| `--trust` | `ask` · `full` | `ask` |
| `--verify` | força o Verifier independente no fim de cada turno | desligado (ligado em `run` com perfil guided) |
| `--no-verify` | desliga o Verifier mesmo em `run` com perfil guided | desligado |
| `--br-sp` | modificador de residência: inferência 100% em SP (`+30%`, `store: false`, auditoria) | desligado |
| `--flex` | `service_tier: flex` (-50%, com backoff exponencial + jitter) | desligado |
| `--no-flex-fallback` | desativa a queda para o tier standard em `429` do Flex | fallback ativo |
| `--session` | id da sessão (retoma com o mesmo id) | novo id |
| `--cwd` | diretório de trabalho do agente | diretório atual |
| `--max-steps` | limite de passos por turno (inteiro ≥ 1) | padrão do runtime |
| `--json` | saída final em JSON no modo `run` | desligado |

## Superpoderes `ninho-*`

Ferramentas server-side da Maritaca exigem `stream: false` — o que quebraria o loop principal em streaming. A ponte IPC local resolve isso: o `bridge-server.ts` sobe em `127.0.0.1` com token efêmero por sessão, e os wrappers do `PATH` chamam a API **sem nunca ver a `MARITACA_API_KEY`**. No perfil `guided`, os mesmos superpoderes aparecem como tools com `strict: true`.

| Comando | O que faz |
|---|---|
| `ninho-search "<query>" [--allow d1,d2] [--block d3] [--model S5\|S5-nano] [--out f.json]` | `web_search` nativo com filtros de domínio — ideal para fontes brasileiras confiáveis |
| `ninho-data-ocean "<pergunta>" [--out arquivo.md]` | `sabia-4-thinking` + Data Ocean: dados oficiais brasileiros com citações e artefatos de código em disco |
| `ninho-ocr <caminho> [--effort medium\|advanced] [--force]` | OCR de PDFs/imagens com **cache SHA-256** em `.ninho/cache/ocr/` — a API não persiste o texto, o Ninho sim |
| `ninho-image "<prompt>" [--ref img.png] [--out saida.png]` | geração de imagens nativa (`S5`/`S5-nano`) |
| `ninho-worker "<tarefa>" [--mode nano\|flex] [--id w1]` | subagente worker em contexto isolado (`S5-nano` ou `S5` Flex) |
| `ninho-verify "<pedido>" [--outputs <texto>] [--model S5]` | verifier independente com contexto limpo, padrão *generator-evaluator* |
| `ninho-mcp list\|describe\|call <server> <tool> '<json>'` | servidores MCP sob demanda: **0 tokens de schema** no prefixo estático, cache de 90% preservado |

Todos aceitam `--json` para saída estruturada e gravam artefatos em `.ninho/artifacts/` (custos somados ao medidor da sessão).

## Estrutura do projeto

```text
src/
├── index.ts        # Entrypoint CLI (chat, run, acp, eval, doctor)
├── types.ts        # Contratos compartilhados (único lugar para tipos cruzados)
├── config.ts       # Config: defaults < global < projeto < env < CLI
├── provider/       # Cliente Responses API Maritaca, preços BRL, ReasoningVault
├── session/        # Log JSONL append-only, transcript.json, medidor BRL
├── hands/          # Executores nativos (pwsh.ts, bash.ts) + política de risco
├── runtime/        # Loop agêntico, policy, hooks, subagentes, perfis
├── surfaces/       # CLI/TUI e servidor ACP v1
└── evals/          # Runner A/B e relatórios
bin/                # Wrappers ninho-search, ninho-data-ocean, ninho-ocr, ...
skills/             # coding-windows · documentos-br · dados-brasil
tests/              # bun test (100% offline, mocks determinísticos)
```

## Roadmap

- [x] **Fase 1 — Fundação Maritaca + loop Freehand mínimo:** cliente Responses API com `store: false`, `ReasoningVault`, medidor BRL, `pwsh`/`bash` nativos, política `--trust`, REPL e modo headless.
- [x] **Fase 2 — Superpoderes nativos, soberania e economia:** ponte IPC, `ninho-search`/`ninho-data-ocean`/`ninho-ocr`/`ninho-image`, OCR com cache SHA-256, `--br-sp` e `--flex`.
- [x] **Fase 3 — Adaptive Freehand, hooks e subagentes:** perfil `guided` com *ObservationPack*, hooks determinísticos, worker e verifier.
- [x] **Fase 4 — Protocolos modernos:** `AGENTS.md` + `SKILL.md` (3 skills), `ninho-mcp` sem bloat de prefixo, servidor ACP v1.
- [x] **Fase 5 — Eval harness A/B e calibração empírica:** runner A/B + `ninho eval`, 3 suítes (coding, documentos PT-BR, pesquisa Brasil), exportação JSONL para a Batch API e recalibração real de 60 execuções pós-otimização de KV-cache (`S5` e `S5-nano` → `guided` por padrão; `--profile freehand` preservado).

## Calibração empírica A/B (Maritaca AI)

A matriz completa **4 braços × 15 tarefas = 60 execuções ao vivo** na API Maritaca (`effort: medium`, tier standard, `store: false`, workspaces temporários isolados, correção determinística 100% offline) foi executada após as otimizações de KV-cache (run `eval-20261208-142311-pcxf`, comparada ao baseline da Fase 5 `eval-20261208-114947-4uqk`):

| Braço | Score médio | Aprovação | Cache hit (pond.) | Mediana hit (≥ 96%) | Custo 13 offline (Base → Atual) | Turnos médios |
|---|---:|---:|---:|---:|---:|---:|
| `S5 · guided` | **100,0%** (+6,7 pp) | **100,0%** | **92,2%** (base 64,6%) | **98,7%** (10/15) | R$ 0,218 → **R$ 0,167 (-23,6%)** | 5,6 |
| `S5 · freehand` | **100,0%** | **100,0%** | 90,7% (base 59,0%) | 95,1% (7/15) | R$ 0,336 → **R$ 0,166 (-50,7%)** | 5,6 |
| `S5-nano · guided` | **41,3%** (+10,6 pp) | **33,3%** | **99,95%** (base 84,9%) | **100,0%** (15/15) | R$ 0,052 → R$ 0,080 | 8,1 |
| `S5-nano · freehand` | 21,3% (+4,6 pp) | 13,3% | 99,1% (base 70,4%) | 100,0% (14/15) | R$ 0,036 → R$ 0,064 | 8,3 |

**Veredito empírico (*rippable harness*):**
- **`S5` → `guided` (novo padrão em `recommendProfileForModel`):** com prefixo 100% estático, compactação por orçamento e `parallel_tool_calls`, `S5 · guided` empatou em **100,0% de score e 15/15 aprovações** com `freehand` (antes era 93,3% vs 100%), reduziu os tokens não-cacheados em **-84,6%** e superou `freehand` em cache hit ponderado (`92,2%` vs `90,7%`) e mediano (`98,7%` vs `95,1%`). Quem prefere liberdade máxima via shell único continua usando `--profile freehand` (também 100% de score e -50,7% no custo offline).
- **`S5-nano` → `guided` (confirmado):** vence `freehand` em +20,0 pp de score (`41,3%` vs `21,3%`) e +20,0 pp de aprovação (`33,3%` vs `13,3%`), atingindo **99,95%** de cache hit ponderado (15/15 tarefas ≥ 96%).

Reproduza e recalibre quando novos modelos Sabiá forem lançados (*rippable harness*):

```bash
bun run start eval --suite all --effort medium --concurrency 4   # matriz completa (60 células)
bun run start eval --suite coding --arms s5-freehand,s5-guided   # recorte por suíte/braços
bun run start eval --offline-only --dry-run                      # enumera as células sem executar
bun run start eval --suite all --export-batch lote.jsonl         # JSONL para a Batch API (-50%)
```

Os relatórios ficam em `.ninho/evals/<runId>/report.json` + `report.md` (score, aprovação, custo em R$, cache hit, turnos, tempo — totais e por suíte, com recomendações de default derivadas dos dados).

## Segurança e privacidade

- **Política de risco (`--trust ask`, padrão):** risco `low` executa direto; `medium` segue a política do workspace; risco `high` (exclusão fora do workspace, git destrutivo, privilégios elevados, acesso a segredos) **sempre pede confirmação** — e é negado em modo headless. Com `--trust full`, o modelo decide tudo.
- **A chave nunca vaza:** `MARITACA_API_KEY` é filtrada do ambiente exposto a subprocessos e vive apenas no processo pai e na ponte IPC autenticada por token efêmero. O `doctor` e os logs usam `redactConfig`.
- **Soberania com `--br-sp`:** inferência 100% no data center EVEO em São Paulo, `store: false` travado e trilha de auditoria `audit-br-sp.jsonl`.
- **Timeouts que encerram a árvore:** shell de 1s a 86.400s (padrão 120s); no estouro, `taskkill /T /F` no Windows e kill do process group no POSIX.
- **Configuração em camadas:** defaults < `~/.ninho/config.json` < `<projeto>/.ninho/config.json` < ambiente < flags CLI.

---

<p align="center">
  <sub>Feito no Brasil, para os modelos do Brasil. Ninho é um projeto independente e não é afiliado à Maritaca AI.</sub>
</p>
