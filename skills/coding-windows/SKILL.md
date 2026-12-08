---
name: coding-windows
description: Coding no Windows com PowerShell 7 e Bun/TypeScript — UTF-8, timeouts que matam a árvore de processos e Git sem surpresas de EOL.
---

# Coding Windows (PowerShell 7 + Bun + TypeScript)

## Shell (pwsh) e codificação

- Todo comando do Ninho roda em `pwsh` (PowerShell 7), nunca em `cmd` ou
  Windows PowerShell 5.1. Não depende do perfil do usuário.
- Force UTF-8 quando o script emitir texto: no topo de blocos inline use
  `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`; salve arquivos
  de código/texto sempre em **UTF-8 sem BOM** (`Set-Content -Encoding utf8NoBOM`
  ou editor configurado). BOM quebra shebangs, bun.lock e diffs.
- Caminhos com espaços, colchetes ou parênteses: use aspas duplas e, em
  cmdlets, `-LiteralPath` (`Get-Content -LiteralPath 'C:\meu dir\[v2]\a.txt'`).
  `[ ]` são curingas no PowerShell — sem `-LiteralPath` o arquivo "não existe".
- Encadeie passos com `&&`/`||` (pwsh 7 suporta) para economizar idas e voltas
  ao shell.

## Bun + TypeScript

- Testes: `bun test` (100% offline neste repo, mocks determinísticos).
- Typecheck obrigatório antes de entregar: `bunx tsc --noEmit` (estrito:
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`).
- Rodar a CLI: `bun run src/index.ts`. Nunca assuma Node.js puro: APIs são
  Bun-first (`Bun.file`, `import.meta.dir`), mas `node:fs`/`node:path` funcionam.

## Timeouts e processos

- Sempre informe `timeout_s` realista ao `shell`: 30–60s para leituras,
  300–1800s para builds/testes/downloads longos. O timeout do Ninho encerra a
  **árvore** inteira (`taskkill /T /F`); comandos que ficam em foreground para
  sempre (dev servers, `tail -f`, watch modes) não devem rodar sem plano de
  parada — prefira `Start-Process` + parada por PID.
- Para matar algo travado você mesmo: `taskkill /T /F /PID <pid>` (o `/T` é
  essencial; sem ele sobram processos filhos órfãos travando portas/arquivos).

## Git no Windows

- Deixe `core.autocrlf` como está no repo; não "conserte" EOL em massa. Ao
  editar, preserve o line ending do arquivo original (CRLF vs LF) — mudanças
  de EOL poluem o diff e podem quebrar testes que comparam bytes.
- Se um diff aparecer como "arquivo inteiro mudado", verifique EOL e BOM antes
  de assumir reescrita de lógica: `git diff --stat` + comparar bytes.

## ninho-worker / ninho-verify

- `ninho-worker "<tarefa>" --mode nano|flex`: delega exploração ou subtarefas
  a um subagente em sessão isolada (não polui seu contexto). Use para buscas
  amplas em muitos arquivos; passe instruções autocontidas (o worker não vê
  sua conversa) e um `--id` curto.
- `ninho-verify "<pedido>" [--outputs <texto>]`: verificador independente com
  contexto limpo. Rode antes de declarar a tarefa concluída; passe o pedido
  original e o resumo/paths das entregas. Não terceirize para o worker o que
  é uma leitura rápida direta — o custo de coordenação supera o ganho.
