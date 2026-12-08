# Ninho — Especificação e Plano de Execução do Harness Maritaca AI

> Documento-base para execução via Workstream no repositório `C:\dev\ninho`.

## 1. Visão e Decisões Fechadas

**Objetivo:** construir um *agent harness* de última geração, **100% otimizado para os modelos e a API da Maritaca AI** (`S5`, `S5-br-sp`, `S5-nano`, `sabia-4-thinking`), unindo o minimalismo de alta agência do **Microsoft Freehand** (`arXiv:2612.02442`, dez/2026) com a robustez operacional e os protocolos abertos de 2026 (Anthropic Managed Agents, OpenAI Codex App Server, ACP v1, MCP sob demanda, `AGENTS.md` / `SKILL.md`).

### Decisões de arquitetura já aprovadas
- **Stack:** **TypeScript + Bun** (runtime principal, testes via `bun test`, compilação opcional via `bun build --compile`).
- **Escopo de uso:** **Ambos** — agente de **coding/engenharia** no terminal **e** agente **geral/pesquisa com foco Brasil** (documentos longos, PDFs/OCR, Data Ocean, jurídico/negócios), exposto como runtime reutilizável + CLI/TUI + servidor ACP v1.
- **Execução e segurança:** **Sem Docker.** Execução nativa no Windows (**PowerShell 7**) e em Linux/macOS/WSL (**bash**), com política de risco configurável (`--trust ask` padrão no host local; `--trust full` opcional), hooks determinísticos `pre-tool` e encerramento seguro da árvore de processos em timeouts.

---

## 2. Referência Técnica da Maritaca AI (Requisitos que Moldam o Harness)

Base URL: `https://chat.maritaca.ai/api` · Interface principal: **Responses API** (`POST /v1/responses`, compatível com o SDK oficial `openai` em TypeScript).

### 2.1 Modelos, limites e preços (BRL por 1M tokens)

| Modelo | Contexto | Max Output | Input | Output | Input Cache | Flex / Batch (-50%) | Noturno 22h–06h BRT (-30%) | Raciocínio |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `S5` | 1M | 64K | R$ 0,50 | R$ 2,50 | **R$ 0,05 (90% off)** | R$ 0,25 / R$ 1,25 | R$ 0,35 / R$ 1,75 | Cifrado (`encrypted_content`) |
| `S5-br-sp` | 1M | 64K | R$ 0,65 | R$ 3,25 | **R$ 0,065 (90% off)** | R$ 0,325 / R$ 1,625 | R$ 0,455 / R$ 2,275 | Cifrado, 100% inferência no Brasil |
| `S5-nano` | 256K | 32K | R$ 0,10 | R$ 0,60 | **R$ 0,01 (90% off)** | R$ 0,05 / R$ 0,30 | R$ 0,07 / R$ 0,42 | **Texto aberto** (`reasoning_text`) |
| `sabia-4-thinking` | 1M | — | R$ 5,00 | R$ 40,00 | R$ 1,25 (75% off) | R$ 2,50 / R$ 20,00 | R$ 3,50 / R$ 28,00 | Thinking (gen 4) + `data_ocean` |
| `sabia-4` | 128K | — | R$ 5,00 | R$ 20,00 | R$ 1,25 (75% off) | R$ 2,50 / R$ 10,00 | R$ 3,50 / R$ 14,00 | Sem thinking + `data_ocean` |
| `sabiazinho-4` | 128K | — | R$ 1,00 | R$ 4,00 | R$ 0,25 (75% off) | R$ 0,50 / R$ 2,00 | R$ 0,70 / R$ 2,80 | Sem thinking |

> Sufixo `-br-sp` aplica +30% sobre qualquer modelo correspondente com inferência 100% em território nacional. Desconto de cache aplica-se **somente** a tokens cacheados; descontos de Flex, Batch e Noturno aplicam-se somente a tokens não cacheados + output e são mutuamente exclusivos entre si.

### 2.2 Regras e particularidades obrigatórias da API
1. **Preservação de `reasoning` entre turnos (`S5` e `S5-nano`):**
   - No `S5`, o primeiro item de `response.output` é `type: "reasoning"` com `encrypted_content`. Ler texto sempre filtrando itens `message` ou via `output_text` (nunca assumir `output[0]` como mensagem).
   - Em fluxos com tool calls, devolver sempre os itens `reasoning` no turno seguinte (em `store: false` reenviando os itens do `output`, ou via `previous_response_id` com `store: true`).
   - **Validações estritas da API:**
     - No `S5`, `reasoning.content` na entrada **deve ser `[]`** (texto nesse campo retorna `400 array_above_max_length`).
     - Alterar `encrypted_content` ou reutilizá-lo de outra conta retorna `400 invalid_encrypted_content`.
     - Itens `reasoning` produzidos por um modelo diferente (`S5` vs `S5-nano`) são ignorados silenciosamente pela API.
   - Controles nativos: `reasoning.effort` (`none`, `low`/`minimal`, `medium`, `xhigh`/`high`/`max`; padrão `xhigh`), `reasoning.context` (`all_turns` padrão vs `current_turn`), `reasoning.summary` (`concise` | `detailed` | `auto` com eventos SSE `response.reasoning_summary_text.delta`).
2. **`temperature` e `max_output_tokens`:**
   - `S5`, `S5-br-sp` e `S5-nano` **ignoram** o valor enviado em `temperature` (usam `1.0` com raciocínio ligado e `0.7` com `effort: "none"`). Não depender de `temperature=0` para determinismo; usar `strict: true` em tools e `text.format` (`json_schema`).
   - Tokens de raciocínio contam em `max_output_tokens`. Sempre deixar margem ampla (ex.: omitir ou usar >= 16K quando `effort` for `medium`/`xhigh`).
3. **Cache de prompt (90% off no `S5`/`S5-nano`):**
   - Baseado em prefixo idêntico e automático; ler `usage.input_tokens_details.cached_tokens`.
   - Exige prefixo estável: zero timestamps dinâmicos em `instructions`, ordem determinística de `tools` e chaves JSON serializadas de forma estável.
4. **Ferramentas integradas (server-side):**
   - Exigem **`stream: false`**.
   - `web_search` (com `filters: { allowed_domains, blocked_domains }`, até 100 domínios): todos os modelos. Custo extra: R$ 0,0165/busca + R$ 0,066/página lida.
   - `image_generation`: `S5`, `S5-nano`, `sabia-4`, `sabia-4-thinking`. Custo extra: R$ 0,25/imagem + R$ 0,10/imagem de referência.
   - `data_ocean` e `code_execution` (`code_interpreter`): disponíveis em `sabia-4` e `sabia-4-thinking`. Ativar `data_ocean` liga `web_search` e `code_execution` automaticamente (R$ 0,10/GB Data Ocean + R$ 0,016/min código + custos de busca).
5. **Documentos e OCR (`/chat/completions` com `type: "file"` / `image_url`):**
   - PDFs e imagens passam por OCR (`extraction_effort`: `medium` R$ 0,020/pág ou `advanced` R$ 0,025/pág); DOCX, TXT, CSV, XML, XLSX, MD são lidos sem taxa extra.
   - **A API não armazena o texto extraído**: reenviar o arquivo recobra OCR. O harness deve ler `response.extracted_files` e persistir em cache local por hash SHA-256.
6. **Flex Tier & Rate Limits:**
   - `service_tier: "flex"` reduz 50% de forma síncrona (suporta streaming), mas pode enfileirar até 5 min ou retornar `429` imediato. O cliente precisa implementar retry com backoff exponencial + jitter e fallback configurável para tier padrão.

---

## 3. Arquitetura: Adaptive Freehand para Maritaca AI

### 3.1 Princípios de design (SOTA 2026)
1. **Freehand-First + *Crutch-to-Cage Reversal*:**
   - O paper do Microsoft Freehand (`arXiv:2612.02442`) demonstra que modelos fortes se beneficiam de máxima liberdade (prompt ~200 palavras, 1 shell com timeout escolhido pelo modelo, `transcript.json` auto-editável e medidor por turno), enquanto modelos compactos/intermediários pontuam +5,1 a +6,7 pp a mais com harnesses estruturados.
   - Por isso, o Ninho implementa **dois perfis intercambiáveis** sobre o mesmo runtime:
     - **`freehand` (padrão para `S5` / `S5-br-sp` com `effort >= medium`):** prompt descritivo conciso (~250 palavras), primitiva única `shell(command, timeout_s?)`, `transcript.json` editável pelo modelo e medidor de recursos em BRL.
     - **`guided` (padrão para `S5-nano`, `sabiazinho-4`, ou `S5` com `effort: none|low`):** tools enxutas com `strict: true` (`read_file`, `edit_file`, `search_files`, `shell`), compactação automática reversível (*ObservationPack* em disco + resumo) e verificação opcional pós-tarefa.
   - Ambos os perfis são comparáveis via A/B no runner de evals da Fase 5 para calibrar padrões empiricamente conforme novos modelos Sabiá forem lançados (*rippable harness*).
2. **Desacoplamento *Brain / Session / Hands*:**
   - **Session (`src/session/`):** log append-only em JSONL (fonte de verdade à prova de crash) + projeção `transcript.json` para edição do modelo.
   - **Brain (`src/runtime/`):** loop agêntico stateless, roteamento de modelo/esforço, hooks e subagentes.
   - **Hands (`src/hands/`):** executor local (`pwsh` no Windows, `bash` em POSIX) sem dependência de Docker.

### 3.2 Projeção segura de `transcript.json` com `ReasoningVault` (Diferencial Maritaca)
Para viabilizar a edição direta do histórico pelo modelo (padrão Freehand) sem quebrar o `encrypted_content` do `S5`:
- O harness opera com `store: false`.
- Ao gravar `.ninho/sessions/<id>/transcript.json`, cada item `reasoning` cifrado do `S5` é projetado como:
  ```json
  {
    "type": "reasoning_ref",
    "id": "rs_6f1c...",
    "summary": "Analisou estrutura do projeto e decidiu rodar testes antes de editar."
  }
  ```
- O blob `encrypted_content` original permanece protegido em `.ninho/sessions/<id>/reasoning_vault.json`.
- Antes do próximo turno, o harness lê `transcript.json`:
  - Se não houve modificação: mantém o array em memória intacto (zero risco de quebrar o prefixo do KV-cache).
  - Se o modelo editou o arquivo: valida schema e ordem dos itens; reidrata cada `reasoning_ref` sobrevivente com `encrypted_content` real + `content: []`; aceita remoções limpas de turnos antigos; se houver JSON inválido ou contrato violado (ex.: `function_call` órfão sem `function_call_output`), **reverte atomicamente** para a última versão válida e devolve feedback claro de erro ao modelo.
- Para `S5-nano`, os itens `reasoning` são texto aberto (`reasoning_text`) e ficam diretamente visíveis/editáveis no `transcript.json`.

### 3.3 Medidor de Recursos por Turno (BRL + Cache 90%)
Anexado em 1 linha ao retorno de cada turno (e exibido na TUI):
```text
[ninho] turno 8 | ctx 34.1k/1M | in 182k (cache 91%) | out 4.2k (reason 3.1k) | R$ 0,024 | 1.4m
```
- O cálculo de custo usa a tabela oficial da Maritaca por modelo, tier (`standard`, `flex`, `night` 22h–06h BRT, `br-sp`), cache hit e custos de ferramentas integradas (`usage.tool_execution_details` + `extraction_details`).

### 3.4 Ponte CLI para Superpoderes Nativos da Maritaca
Para usar recursos server-side que exigem `stream: false` (ou modelos específicos como `sabia-4-thinking`) sem interromper o loop principal em streaming nem inflar schemas de tools:
- Binários/scripts injetados no `PATH` do ambiente de execução da sessão (e também acessíveis como tools no perfil `guided`):
  - `ninho-search "<query>" [--allow d1,d2] [--block d3] [--model S5|S5-nano]` — usa `web_search` nativo com filtros de domínio e salva resultado estruturado em `.ninho/artifacts/`.
  - `ninho-data-ocean "<pergunta>" [--out arquivo.md]` — chama `sabia-4-thinking` com `data_ocean: true`, salva resposta, citações e `code_execution_artifact` em disco, e contabiliza o custo no medidor da sessão.
  - `ninho-ocr <caminho> [--effort medium|advanced]` — verifica cache SHA-256 em `.ninho/cache/ocr/`; só chama a API em cache miss, salva Markdown/texto extraído e retorna caminho + prévia.
  - `ninho-image "<prompt>" [--ref img1.png] [--out saida.png]` — usa `image_generation` nativo no `S5`/`S5-nano`.

### 3.5 Execução Nativa sem Docker (Windows PowerShell 7 + POSIX Bash)
- **Windows (`src/hands/pwsh.ts`):** executa via `pwsh -NoLogo -NoProfile -NonInteractive -Command ...` com UTF-8 forçado (`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`), captura combinada de stdout/stderr + `exitCode`, truncamento reversível de saídas gigantes (salva saída completa em `.ninho/sessions/<id>/outputs/<call_id>.log` e retorna resumo + caminho se passar do limite configurável), e kill de árvore de processos (`taskkill /T /F /PID` ou API nativa) ao atingir `timeout_s` (1s–86.400s, padrão 120s).
- **POSIX (`src/hands/bash.ts`):** `bash -lc` com kill de process group (`-pgid`) em timeout.
- **Política de segurança local (`--trust ask` padrão | `--trust full`):**
  - Classificador determinístico `pre-tool` em `src/runtime/policy.ts`:
    - `low` (leitura, git status/diff, testes locais, comandos `ninho-*` de leitura): executa direto.
    - `medium` (escrita dentro do workspace, instalação de pacotes, git commit): executa direto no modo `workspace` ou pede confirmação conforme política.
    - `high` (escrita/exclusão fora do workspace, `rm -rf` amplo, comandos destrutivos de git, privilégios elevados, acesso a segredos/env sensível): **sempre solicita confirmação interativa** no modo `--trust ask` (ou bloqueia em modo headless não-interativo).
  - Variáveis sensíveis (`MARITACA_API_KEY` etc.) são filtradas do ambiente exposto a subprocessos arbitrários (exceto na ponte controlada `ninho-*` via IPC/socket local, evitando vazamento acidental da chave pelo modelo).

### 3.6 Protocolos Abertos e Extensibilidade (2026)
- **`AGENTS.md` + `SKILL.md` (Progressive Disclosure):** carrega `AGENTS.md` curto do projeto e apenas o índice (nome + 1 linha de descrição) das skills em `skills/` e `.ninho/skills/`. O corpo completo de uma skill só entra no contexto quando lido sob demanda.
- **MCP sem bloat de prefixo (`src/extensions/mcp-bridge.ts`):** servidores MCP configurados por sessão são expostos via comando `ninho-mcp list|describe|call <server> <tool> '<json>'` (padrão CodeMode / deferred loading), evitando injetar dezenas de JSON Schemas no prefixo e preservando o cache de 90%.
- **ACP v1 (`src/surfaces/acp.ts`):** servidor stdio JSON-RPC expondo sessões, streaming de texto e `reasoning.summary`, cancelamento e recuperação de histórico para IDEs/editores compatíveis.

---

## 4. Estrutura Proposta do Repositório (`C:\dev\ninho`)

```text
C:\dev\ninho\
├── PLAN.md                        # Este documento
├── AGENTS.md                      # Guia enxuto (~100 linhas) para agentes no repo
├── package.json                   # Bun workspaces / scripts / bin "ninho"
├── tsconfig.json
├── src/
│   ├── index.ts                   # Entrypoint CLI (chat, run, acp, eval, doctor)
│   ├── config.ts                  # Configuração global + por projeto (.ninho/config.json) + flags CLI
│   ├── provider/
│   │   ├── maritaca.ts            # Cliente Responses API (SSE streaming, Flex backoff, BR-SP)
│   │   ├── pricing.ts             # Tabela BRL oficial (S5, S5-nano, Sabiá 4, cache 90%/75%, tools, OCR)
│   │   ├── reasoning-vault.ts     # Cofre encrypted_content + projeção/reidratação segura
│   │   └── native-tools.ts        # web_search, data_ocean, image_generation, OCR com cache SHA-256
│   ├── session/
│   │   ├── store.ts               # Event log JSONL append-only + resume pós-crash
│   │   ├── transcript.ts          # Serialização determinística + diff/validação/rollback de edições
│   │   └── meter.ts               # Telemetria por turno em BRL, cache hit %, reasoning tokens, tempo
│   ├── hands/
│   │   ├── interface.ts           # Interface Hand { execute(cmd, opts), dispose() }
│   │   ├── pwsh.ts                # PowerShell 7 nativo (Windows, UTF-8, process-tree kill)
│   │   ├── bash.ts                # Bash nativo (Linux/macOS/WSL, pgid kill)
│   │   └── bridge-server.ts       # IPC local seguro para ninho-search/data-ocean/ocr/mcp sem expor API key
│   ├── runtime/
│   │   ├── loop.ts                # Core agent loop desacoplado de superfície
│   │   ├── policy.ts              # Classificador de risco + aprovação (--trust ask|full) + env sanitization
│   │   ├── hooks.ts               # Pipeline de hooks (pre_tool, post_tool, pre_turn, on_stop)
│   │   ├── subagents.ts           # Spawn de worker (S5-nano / S5 Flex) e verifier independente
│   │   └── profiles/
│   │       ├── freehand.ts        # Prompt ~250 palavras + shell único + transcript editável
│   │       └── guided.ts          # Tools strict:true + compactação reversível (S5-nano / low effort)
│   ├── extensions/
│   │   ├── skills.ts              # Descoberta e progressive disclosure de AGENTS.md e SKILL.md
│   │   └── mcp-bridge.ts          # Cliente MCP session-scoped exposto via CLI (zero bloat no prefixo)
│   ├── surfaces/
│   │   ├── cli.ts                 # CLI headless (`ninho run`) + TUI interativa (`ninho`)
│   │   └── acp.ts                 # Servidor ACP v1 sobre stdio JSON-RPC
│   └── evals/
│       ├── runner.ts              # Runner A/B (freehand vs guided, S5 vs S5-nano, Flex/Batch)
│       ├── suites/                # Tarefas de coding, análise de docs PT-BR e Data Ocean
│       └── report.ts              # Relatório comparativo (score, R$/tarefa, cache hit %, tempo)
├── bin/                           # Wrappers leves para ninho-search, ninho-data-ocean, ninho-ocr, ninho-mcp
├── skills/                        # Skills iniciais em PT-BR (coding-win, docs-br, dados-brasil)
└── tests/                         # Testes unitários e de integração com bun test
```

---

## 5. Plano de Execução por Fases (Milestones da Workstream)

### Fase 1 — Fundação Maritaca + Loop Freehand Mínimo (MVP End-to-End)
**Objetivo:** ter um agente funcional no terminal Windows rodando `S5` com loop Freehand completo, cache estável e proteção real de `encrypted_content`.

- **Entregáveis:**
  1. Bootstrap do projeto Bun + TypeScript (`package.json`, `tsconfig.json`, `AGENTS.md`, `src/config.ts`).
  2. `src/provider/maritaca.ts`: cliente Responses API (`POST /v1/responses`) usando SDK `openai` apontado para `https://chat.maritaca.ai/api`, streaming SSE (`output_text.delta`, `reasoning_summary_text.delta`, `output_item.done`, `response.completed`, `response.failed`), suporte a `reasoning: { effort, summary, context }` e `store: false`.
  3. `src/provider/pricing.ts` + `src/session/meter.ts`: cálculo exato em BRL (incluindo cache 90%/75%, horário noturno 22h–06h BRT, BR-SP +30%, Flex -50%) e linha de status por turno.
  4. `src/provider/reasoning-vault.ts` + `src/session/transcript.ts` + `src/session/store.ts`: log JSONL append-only, projeção segura de `reasoning_ref`, detecção de edição pelo modelo, validação de invariantes da API e rollback automático com feedback em caso de JSON inválido.
  5. `src/hands/pwsh.ts` e `src/hands/bash.ts`: execução de shell com timeout controlado pelo modelo (`1..86400s`), UTF-8 limpo, kill de árvore de processos e offloading de outputs muito grandes para arquivo em disco.
  6. `src/runtime/policy.ts` + `src/runtime/profiles/freehand.ts` + `src/runtime/loop.ts` + `src/surfaces/cli.ts`: prompt descritivo ~250 palavras, modo `--trust ask|full`, comandos `/effort`, `/model`, `/context` e modo headless (`ninho run "..."`).
- **Critérios de aceite (DoD):**
  - Testes unitários (`bun test`) cobrindo: projeção/reidratação do `ReasoningVault` (incluindo edição parcial, remoção de turno antigo e rollback de JSON corrompido), cálculo de preços BRL, timeout + kill de árvore de processos no PowerShell 7 e classificador de risco.
  - Teste end-to-end real com `MARITACA_API_KEY` usando `S5`: tarefa multi-passo no workspace confirmando (a) continuidade de raciocínio sem erro `400`, (b) taxa de cache >75% a partir do turno 3, (c) edição bem-sucedida de `transcript.json` pelo modelo e (d) medidor BRL coerente com `usage`.

### Fase 2 — Superpoderes Nativos da Maritaca, Soberania e Economia
**Objetivo:** destravar o valor exclusivo da plataforma Maritaca (Data Ocean, Web Search filtrado, OCR cacheado, BR-SP, Flex) sem degradar o streaming nem o KV-cache.

- **Entregáveis:**
  1. `src/hands/bridge-server.ts`: servidor IPC local (loopback + token efêmero por sessão) para que comandos auxiliares chamem a API sem expor `MARITACA_API_KEY` ao shell do agente.
  2. `src/provider/native-tools.ts` + wrappers CLI `ninho-search`, `ninho-data-ocean`, `ninho-ocr`, `ninho-image`:
     - `ninho-ocr` com cache persistente por SHA-256 em `.ninho/cache/ocr/` (extrai uma vez via `/chat/completions`, nunca recobra).
     - `ninho-data-ocean` roteando automaticamente para `sabia-4-thinking` (`stream: false`), salvando `code_execution_artifact` em `.ninho/artifacts/` e somando `usage.tool_execution_details` ao medidor da sessão.
     - `ninho-search` suportando `--allow` e `--block` para fontes brasileiras confiáveis.
  3. Flag `--br-sp` (LGPD/soberania: troca todos os modelos para `-br-sp`, trava `store: false`, registra trilha de auditoria) e `--flex` (`service_tier: "flex"` com backoff exponencial + jitter e fallback opcional em `429`).
- **Critérios de aceite (DoD):**
  - Testes unitários para cache SHA-256 do OCR (segunda chamada = 0 requisições à API), retry/backoff do Flex Tier, isolamento da `MARITACA_API_KEY` no ambiente do subprocesso e auditoria `--br-sp`.
  - Teste end-to-end: o `S5` analisa um PDF local via `ninho-ocr`, cruza com dados reais via `ninho-data-ocean` e gera um relatório no workspace mantendo o loop principal em streaming.

### Fase 3 — Adaptive Freehand (`guided` para `S5-nano`), Hooks e Subagentes
**Objetivo:** resolver o *Crutch-to-Cage Reversal* para modelos compactos (`S5-nano`) e habilitar delegação/verificação independente em tarefas longas.

- **Entregáveis:**
  1. `src/runtime/profiles/guided.ts`: tools com `strict: true` (`read_file`, `edit_file`, `search_files`, `shell`), compactação automática reversível (*ObservationPack*: arquiva resultados antigos volumosos mantendo ponteiro recuperável) e ativação automática para `S5-nano` / `sabiazinho-4`.
  2. `src/runtime/hooks.ts`: hooks determinísticos configuráveis (`pre_tool`, `post_tool`, `pre_turn`, `on_stop`) — ex.: rodar typecheck/testes antes de encerrar ou impedir edição fora de diretórios permitidos.
  3. `src/runtime/subagents.ts`:
     - **Worker:** executa subtarefas paralelas em contexto isolado com `S5-nano` (raciocínio aberto inspecionável) ou `S5` em modo `flex`.
     - **Verifier:** subagente independente com contexto limpo que avalia o resultado final contra o pedido original + diffs + outputs reais (padrão *generator-evaluator*).
- **Critérios de aceite (DoD):**
  - Testes unitários de compactação reversível, disparo de hooks e isolamento de contexto entre agente principal e subagentes.
  - Teste end-to-end: agente principal `S5` delegando exploração para worker `S5-nano` e passando entrega por verifier independente.

### Fase 4 — Protocolos Modernos: Skills, MCP sem Bloat e ACP v1
**Objetivo:** integrar o Ninho ao ecossistema moderno de IDEs, ferramentas externas e pacotes de conhecimento reutilizáveis.

- **Entregáveis:**
  1. `src/extensions/skills.ts`: descoberta de `AGENTS.md` (raiz do repo + subdiretórios) e índice enxuto de `SKILL.md` (progressive disclosure). Criar 3 skills iniciais em `skills/`: `coding-windows`, `documentos-br` e `dados-brasil`.
  2. `src/extensions/mcp-bridge.ts` + comando `ninho-mcp`: conexão session-scoped a servidores MCP (stdio/HTTP) exposta via CLI sob demanda, mantendo 0 tokens extras de schema no prefixo do `S5`.
  3. `src/surfaces/acp.ts`: servidor **ACP v1** sobre stdio JSON-RPC (streaming de mensagens e `reasoning.summary`, cancelamento, retomada de sessão e status do medidor BRL).
- **Critérios de aceite (DoD):**
  - Testes offline de protocolo ACP v1 (handshake, streaming, cancelamento, reload de histórico) e testes de isolamento do `mcp-bridge` com servidor MCP mock.
  - Verificação de que conectar um servidor MCP com 20+ tools adiciona **0 tokens** ao prefixo estático até que o agente consulte `ninho-mcp`.

### Fase 5 — Eval Harness A/B e Calibração Empírica na Maritaca
**Objetivo:** substituir suposições por dados reais — medir objetivamente onde o modo `freehand` vence o `guided` no `S5` e no `S5-nano`.

- **Entregáveis:**
  1. `src/evals/runner.ts` + `src/evals/report.ts`: execução reproduzível com isolamento de diretório temporário, suporte a `--flex` e geração de JSONL para **Batch API** da Maritaca (50% off em suítes maiores).
  2. `src/evals/suites/`: 3 mini-suítes representativas (mínimo 5 tarefas cada):
     - **Coding (Windows/TS):** correção de bugs, refatoração e criação de testes verificados deterministicamente.
     - **Documentos Longos PT-BR:** síntese e extração com citações sobre múltiplos documentos/PDFs.
     - **Pesquisa Brasil:** cruzamento de dados oficiais (Data Ocean + Web Search) com verificação de números e fontes.
  3. Matriz comparativa automatizada: `S5 (freehand)` vs `S5 (guided)` vs `S5-nano (freehand)` vs `S5-nano (guided)`, reportando **score, custo médio em R$, taxa de cache, turnos e tempo**.
- **Critérios de aceite (DoD):**
  - Relatório Markdown/JSON reproduzível gerado em `.ninho/evals/` e ajuste documentado dos defaults do harness com base nos números observados.

---

## 6. Checklist Inicial para Iniciar a Workstream

1. Inicializar Git em `C:\dev\ninho` (`git init`).
2. Configurar `MARITACA_API_KEY` no ambiente local para testes de integração (testes unitários das Fases 1–5 devem rodar 100% offline com mocks determinísticos).
3. Executar uma fase por vez (ou paralelizar módulos independentes dentro de cada fase — ex.: `provider/` + `hands/` + `session/` na Fase 1) validando sempre com `bun test` + `bunx tsc --noEmit` antes de avançar.
