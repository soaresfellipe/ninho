# Ninho + S5 no SWE-bench Multilingual — recorte TypeScript e JavaScript

Medição feita em 09/12/2026, dentro de um box InstaBox, com 43 tarefas reais do split
`test` do SWE-bench Multilingual (as de linguagem TypeScript/JavaScript: preact,
axios, three.js, vue, docusaurus, babel e immutable-js).

## Resultado

| Métrica | Valor |
|---|---|
| Tarefas resolvidas | **32 de 43 (74,4%)** |
| Custo de inferência | R$ 6,08 no total |
| Custo médio | R$ 0,141 por tarefa (≈ US$ 0,026 a R$ 5,40) |
| Passos | mediana 42, máximo 200 (teto) |
| Tempo de agente somado | 145 min |

## Como foi medido

- Binário do Ninho gerado com `bun build --compile` e montado read-only no container da tarefa.
- Comando: `ninho run "$(cat prompt.txt)" --cwd /testbed --max-steps 200 --trust full --no-verify --json`.
- Prompt: o `problem_statement` do dataset mais duas frases ("corrija em /testbed, não altere
  testes existentes, pare quando terminar").
- Correção: o `eval_script` oficial de cada instância, com os parsers oficiais do pacote
  `swebench` 5.0.2 (`parse_log_karma`, `parse_log_jest`, `parse_log_vitest`, `parse_log_tap`,
  `parse_log_immutable_js`). Nada de correção caseira.
- Isolamento: um container por tarefa; a imagem é apagada ao fim de cada uma (o disco raiz do
  box tem 16 GiB e as imagens chegam a 6,8 GiB).

## Por repositório

| Repositório | Tarefas | Resolvidas | Taxa | Custo |
|---|---|---|---|---|
| preactjs/preact | 17 | 15 | 88% | R$ 2,53 |
| axios/axios | 6 | 4 | 67% | R$ 0,63 |
| vuejs/core | 5 | 3 | 60% | R$ 0,41 |
| facebook/docusaurus | 5 | 3 | 60% | R$ 1,60 |
| babel/babel | 5 | 3 | 60% | R$ 0,71 |
| mrdoob/three.js | 3 | 2 | 67% | R$ 0,08 |
| immutable-js/immutable-js | 2 | 2 | 100% | R$ 0,11 |

## As 11 que não fecharam

- 8 com o patch aplicado e o teste alvo ainda falhando (correção incompleta).
- 1 com o patch sem aplicar (`axios__axios-5316`): o diff não encaixou no arquivo.
- 1 que bateu o teto de 200 passos (`facebook__docusaurus-8927`).
- 1 que estourou o limite de 15 min de tempo de parede (`vuejs__core-11739`), sem `out.json`.

## Controle contra falso positivo

Rodei o mesmo `eval_script` da `immutable-js__immutable-js-2005` **sem** o patch do modelo:
o teste alvo falhou 2 de 2 e os 20 testes de regressão passaram. Ou seja, o "resolvido" não
vem de teste que já passava antes.

## Comparação com as notas publicadas

As 13 notas do leaderboard oficial foram medidas no conjunto inteiro (300 tarefas) com
outro harness, o mini-SWE-agent 2.0.0. A nossa linha é um recorte de 43 tarefas de JS/TS
com o Ninho. Serve como faixa de referência, não como mesma régua.

| Modelo (leaderboard) | Resolvido | Custo/tarefa |
|---|---|---|
| Gemini 3 Flash | 72,7% | US$ 0,35 |
| Claude 4.6 Opus | 72,0% | US$ 0,66 |
| Claude 4.5 Opus | 70,7% | US$ 0,83 |
| GLM 5 | 69,7% | US$ 0,64 |
| Gemini 3 Pro | 68,7% | US$ 1,02 |
| MiniMax M2.5 | 68,3% | US$ 0,10 |
| Kimi K2.5 | 67,3% | US$ 0,69 |
| Claude 4.5 Sonnet | 67,0% | US$ 0,67 |
| GPT 5.2 | 66,7% | US$ 0,54 |
| GPT 5.2 Codex | 66,3% | US$ 0,66 |
| Claude 4.5 Haiku | 64,7% | US$ 0,38 |
| DeepSeek V3.2 | 59,0% | US$ 0,38 |
| GPT 5 mini | 39,7% | US$ 0,05 |
| **Ninho + S5 (recorte JS/TS)** | **74,4%** | **US$ 0,026** |

## Limitações

- Recorte de 43 tarefas, não as 300: as proporções por linguagem do benchmark completo não
  se mantêm.
- Uma amostra por tarefa, sem repetição; variância de algumas tarefas é alta.
- O custo é só de inferência. A hora do InstaBox não entra na conta. Uma tarefa
  (`vuejs__core-11739`) não teve medidor porque o agente estourou o tempo antes de fechar o turno.
- Duas tarefas encostaram no orçamento declarado (passos e tempo), então o número é um piso
  para o que o harness entrega com esse teto.

## Arquivos

- `instances.json` — as 43 instâncias, gerado por `fetch_instances.py` a partir do dataset.
- `results/ninho-s5-tsjs-2026-12-09.json` — resultado por instância (resolvida, passos, custo).
- `runner.py` — o runner em lote (envio, execução no box, correção oficial).
- os patches e logs por instância ficam em `results/<instância>/`, gerados na hora da medição.
