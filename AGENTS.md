# AGENTS.md — Ninho

Guia para agentes de código trabalhando neste repositório.

## Stack

- **Runtime:** Bun 1.4+ (TypeScript, ESM, `bun test`, `bunx tsc --noEmit`).
- **Plataformas:** Windows (PowerShell 7, `pwsh`) e POSIX (`bash`). Sem Docker.
- **Dependência principal:** SDK `openai` (TS), apontado para a API Maritaca.

## Comandos

```sh
bun test              # testes (devem rodar 100% offline, com mocks determinísticos)
bunx tsc --noEmit     # typecheck estrito (obrigatório antes de qualquer entrega)
bun run src/index.ts  # entrypoint CLI
```

## Layout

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
tests/              # Testes unitários (bun test)
```

## Invariantes da API Maritaca (obrigatórios)

Base URL: `https://chat.maritaca.ai/api` (Responses API, `POST /v1/responses`).

1. **`store: false`** é o modo de operação do Ninho. Itens `reasoning` do output
   devem ser reenviados no turno seguinte (com `content: []` para `S5`).
2. **`encrypted_content` é inviolável:** alterar ou reutilizar de outra conta
   retorna `400 invalid_encrypted_content`. O blob original vive apenas em
   `reasoning_vault.json`; o `transcript.json` (editável pelo modelo) projeta
   `reasoning_ref`. Toda reidratação valida schema e faz rollback atômico em
   caso de edição inválida.
3. **Nunca assuma `output[0]` como mensagem:** o primeiro item pode ser
   `reasoning`. Leia texto filtrando itens `message` ou via `output_text`.
4. **`reasoning.content` na entrada deve ser `[]`** para `S5` (texto → `400`).
5. **Prefixo estável para o cache de 90%:** `instructions` 100% estáticas
   (zero timestamps, contadores ou paths dinâmicos de workspace/sessão — o
   bloco `[Contexto da sessão]` entra apenas em `input[0]`), ordem
   determinística de `tools`, JSON serializado com chaves ordenadas,
   `prompt_cache_key` determinístico e compactação `ObservationPack` em lote
   por orçamento (nunca a cada turno). Na Maritaca, blocos de KV-cache são
   quantizados em `1.600` tokens (`S5`) e `1.088` tokens (`S5-nano`); schemas
   de `tools` entram no prefixo de KV-cache sem ser faturados em
   `usage.input_tokens`.
6. **`temperature` é ignorada** por S5/S5-nano; determinismo vem de
   `strict: true` em tools e `text.format` (json_schema).
7. **`max_output_tokens`:** tokens de raciocínio contam; omitir ou usar >= 16K
   quando `effort` for `medium`/`xhigh`.
8. **Tools server-side exigem `stream: false`** (web_search, image_generation,
   data_ocean, code_execution).
9. **OCR não persiste texto na API:** persistir `response.extracted_files` em
   cache local por SHA-256.
10. **`reasoning.summary` na entrada deve ser `[]`** para S5: reenviar o texto
   de resumo derruba o cache de prefixo para ~0% (verificado contra a API
   real). O resumo legível vive apenas no `reasoning_ref` do `transcript.json`.
11. **Cache de prefixo tem TTL curto (~20–60s) e replicação lazy:** chamadas
   em cadência rápida (<20s) mantêm hits de 60–97%; em cadência lenta o hit é
   intermitente. O prefixo enviado pelo Ninho é byte-estável — qualquer
   disponibilidade de cache é aproveitada integralmente.
12. **`usage.tool_execution_details` e `usage.extraction_details` vêm como
   `null`** (não ausentes) quando nenhuma ferramenta server-side/extração OCR
   rodou (verificado contra a API real): tratar `null` como custo zero
   (`calculateCostBrl` é defensivo; nunca propagar o objeto cru).
13. **Raciocínio aberto do `S5-nano` NUNCA chega como evento
   `response.reasoning_text.delta`** (verificado contra a API real): o texto
   vive no item `reasoning` completo (`content[].type === 'reasoning_text'`,
   `encrypted_content: null`) e, em streaming, só flui como
   `response.reasoning_summary_text.delta` quando `reasoning.summary` está
   definido. Capturar o texto aberto SEMPRE do item `reasoning` completo;
   itens `reasoning` do nano NÃO são reenviados na entrada (sem
   `encrypted_content`, o loop já os descarta do canônico).

## Segurança

- **NUNCA** logar, serializar, dumpar ou incluir `MARITACA_API_KEY` em
  mensagens de erro, telemetria ou arquivos de sessão. Usar `redactConfig`.
- Filtrar variáveis sensíveis do ambiente exposto a subprocessos.
- Política `--trust ask` (padrão): risco `high` sempre pede confirmação
  interativa (ou bloqueia em modo headless). Risco `high` nunca executa direto.
- Timeout de shell (1s–86400s, padrão 120s) sempre encerra a **árvore** de
  processos (`taskkill /T /F` no Windows; kill de process group no POSIX).

## Convenções

- TypeScript estrito: `noUncheckedIndexedAccess` está ligado — trate acesso
  por índice como possivelmente `undefined`.
- Testes em `tests/*.test.ts`, sem rede. Custos sempre em BRL, formatados com
  vírgula decimal para o usuário.
- Tipos compartilhados só em `src/types.ts`; módulos não importam tipos
  entre si quando o tipo é um contrato transversal.
