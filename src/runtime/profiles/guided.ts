/**
 * Perfil `guided` (PLAN.md §3.1, Fase 3): harness estruturado para modelos
 * compactos / baixo esforço (`S5-nano`, `sabiazinho-4`, `sabia-4`, ou `S5`
 * com `effort: none|minimal|low`) — o *Crutch-to-Cage Reversal* do paper
 * Freehand mostra +5,1 a +6,7 pp para modelos compactos com harness
 * estruturado.
 *
 * - 4 tools enxutas com `strict: true`, ordenadas alfabeticamente (prefixo
 *   de KV-cache determinístico), todo campo em `required`, opcionais
 *   nullable (`['integer','null']` etc.) — mesmo padrão de `freehand.ts`.
 * - Compactação reversível (*ObservationPack*, ver `runtime/compaction.ts`).
 * - Prompt estático em PT-BR, passo a passo, ZERO timestamps/contadores
 *   dinâmicos (paths estáveis por sessão podem ser interpolados).
 *
 * Importante: NUNCA interpolar data/hora ou contadores no prompt abaixo.
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { HarnessProfile, ReasoningEffort, RiskLevel, ToolDefinition } from '../../types.ts';
import { FREEHAND_SHELL_TOOL } from './freehand.ts';

// ---------------------------------------------------------------------------
// Seleção de perfil
// ---------------------------------------------------------------------------

const GUIDED_MODELS: ReadonlySet<string> = new Set([
  'S5',
  'S5-br-sp',
  'S5-nano',
  'S5-nano-br-sp',
  'sabiazinho-4',
  'sabiazinho-4-br-sp',
  'sabia-4',
  'sabia-4-br-sp',
]);

const LOW_EFFORT: ReadonlySet<ReasoningEffort> = new Set(['none', 'minimal', 'low']);

/**
 * Recomenda o perfil para um modelo/nível de esforço:
 * - `guided` para `S5`, `S5-nano`, `sabiazinho-4`, `sabia-4` (e variantes
 *   `-br-sp`) OU quando `reasoningEffort` é `none|minimal|low`;
 * - `freehand` para `sabia-4-thinking` (e modelos futuros ainda não
 *   calibrados) com `effort >= medium`, ou sempre que o usuário passar
 *   `--profile freehand` explicitamente (`autoProfile: false`).
 *
 * Calibração empírica (pós-otimização de KV-cache, run
 * `eval-20261208-142311-pcxf`, matriz 4 braços × 15 tarefas = 60 execuções
 * reais na Maritaca, `effort: medium`, tier standard, `store: false`):
 * - `S5` → `guided` (recalibrado pelo princípio *rippable harness*): empatou
 *   em **100,0% de score e 100,0% de aprovação (15/15)** com `freehand`
 *   (superando o baseline da Fase 5 de 93,3%), com maior cache hit ponderado
 *   (**92,19%** vs 90,66%, mediana **98,65%** vs 95,13%, 10/15 tarefas ≥ 96%
 *   vs 7/15) e custo offline equivalente (R$ 0,1667 vs R$ 0,1657 nas 13
 *   tarefas offline). `--profile freehand` segue 100% suportado.
 * - `S5-nano` → `guided` CONFIRMADO: score **41,3%** vs 21,3% (freehand,
 *   +20,0 pp), aprovação **33,3%** vs 13,3% (+20,0 pp) e cache hit ponderado
 *   de **99,95%** vs 99,05% (15/15 tarefas ≥ 96%).
 * Reexecutar `ninho eval` quando novos modelos Sabiá forem lançados.
 */
export function recommendProfileForModel(model: string, reasoningEffort?: ReasoningEffort | undefined): HarnessProfile {
  if (reasoningEffort !== undefined && LOW_EFFORT.has(reasoningEffort)) return 'guided';
  if (GUIDED_MODELS.has(model)) return 'guided';
  return 'freehand';
}

export interface ResolveEffectiveProfileParams {
  requestedProfile?: HarnessProfile | 'auto' | undefined;
  model: string;
  reasoningEffort?: ReasoningEffort | undefined;
  /** Quando ativo, ignora `requestedProfile` e usa a recomendação. */
  autoProfile?: boolean | undefined;
}

/**
 * Perfil efetivo: um `requestedProfile` explícito (`freehand`/`guided`) é
 * respeitado, exceto quando `autoProfile` está ativo (aí vale a recomendação
 * por modelo/esforço).
 */
export function resolveEffectiveProfile(params: ResolveEffectiveProfileParams): HarnessProfile {
  if (
    !params.autoProfile &&
    (params.requestedProfile === 'freehand' || params.requestedProfile === 'guided')
  ) {
    return params.requestedProfile;
  }
  return recommendProfileForModel(params.model, params.reasoningEffort);
}

// ---------------------------------------------------------------------------
// Tools (`strict: true`, ordem alfabética, todo campo em `required`)
// ---------------------------------------------------------------------------

/** Editar: cria (`old_str: ''` + arquivo inexistente) ou substitui exato. */
export const GUIDED_EDIT_FILE_TOOL: ToolDefinition = {
  type: 'function',
  name: 'edit_file',
  description: [
    'Cria ou aplica uma substituição exata em um arquivo de texto UTF-8 dentro do workspace (escrita atômica; caminhos fora do workspace são rejeitados).',
    '- Criar arquivo novo: passe `old_str: ""` para um caminho ainda inexistente; diretórios pai são criados automaticamente e o arquivo recebe `new_str`.',
    '- Editar arquivo existente: inspecione o arquivo com `read_file` antes de editar e forneça `old_str` idêntico ao conteúdo atual (incluindo indentação e quebras de linha), com linhas de contexto suficientes para garantir correspondência única.',
    '- Prefira o menor patch correto sem reformular trechos não relacionados. Se `old_str` não existir ou ocorrer mais de uma vez (com `change_all` false/null), a chamada retorna erro claro sem alterar o arquivo.',
  ].join('\n'),
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Caminho do arquivo (relativo ao workspace ou absoluto dentro dele).' },
      old_str: {
        type: 'string',
        description: 'Trecho exato a substituir (com contexto suficiente para unicidade). Use "" SOMENTE para criar arquivo novo.',
      },
      new_str: { type: 'string', description: 'Texto de substituição (ou conteúdo completo ao criar arquivo novo).' },
      change_all: {
        type: ['boolean', 'null'],
        description: 'true substitui todas as ocorrências; false ou null exige exatamente uma ocorrência.',
      },
    },
    required: ['path', 'old_str', 'new_str', 'change_all'],
    additionalProperties: false,
  },
};

/** Ler: linhas numeradas `N→texto`, com offset/limit 1-based. */
export const GUIDED_READ_FILE_TOOL: ToolDefinition = {
  type: 'function',
  name: 'read_file',
  description: [
    'Lê um arquivo UTF-8 dentro do workspace ou do diretório da sessão (caminhos fora dessas raízes são bloqueados). Retorna linhas numeradas no formato `12→texto`.',
    '- Leitura em lote: quando precisar inspecionar múltiplos arquivos independentes, emita várias chamadas `read_file` em paralelo no mesmo turno para evitar idas e voltas redundantes.',
    '- Arquivos grandes: use `offset` e `limit` (1-based) para paginar trechos específicos sem poluir o contexto; evite reler arquivos já lidos.',
    '- Recuperação de `ObservationPack` e logs: quando um resultado antigo aparecer como `[ObservationPack obs-... | ... | salvo em <caminho> | use read_file para recuperar o conteúdo completo]`, chame `read_file` no caminho indicado (dentro de `.ninho/sessions/<id>/observations/*.json`) — o JSON contém o campo `output` verbatim. Também permite ler logs descarregados em `.ninho/sessions/<id>/outputs/*.log`.',
  ].join('\n'),
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Caminho do arquivo (relativo ao workspace, ou absoluto dentro do workspace ou do diretório da sessão).',
      },
      offset: {
        type: ['integer', 'null'],
        description: 'Primeira linha a ler (1-based). Passe null para começar da linha 1.',
      },
      limit: {
        type: ['integer', 'null'],
        description: 'Quantidade máxima de linhas retornadas. Passe null para o padrão (2000 linhas).',
      },
    },
    required: ['path', 'offset', 'limit'],
    additionalProperties: false,
  },
};

/** Buscar: regex (com fallback literal) sobre arquivos de texto do workspace. */
export const GUIDED_SEARCH_FILES_TOOL: ToolDefinition = {
  type: 'function',
  name: 'search_files',
  description: [
    'Busca um padrão regex (com fallback automático para busca literal se o regex for inválido) em arquivos de texto UTF-8 do workspace ou do diretório da sessão.',
    '- Ignora automaticamente `node_modules/`, `.git/`, `.ninho/`, binários e arquivos > 1 MB (a menos que `path` aponte explicitamente para dentro de um desses diretórios).',
    '- Retorna cabeçalho com contagem seguido de linhas `caminho:linha: texto`, limitado a `max_results` (padrão 50, máximo 500).',
    '- Agrupe buscas independentes em paralelo no mesmo turno e use `glob` (ex.: `"*.ts"`, `"*.json"`) para restringir a pesquisa e evitar ruído.',
  ].join('\n'),
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Padrão regex (ou texto literal) a procurar linha a linha no conteúdo.' },
      path: {
        type: 'string',
        description: 'Diretório base da busca (use "." ou caminho relativo ao workspace; pode apontar para node_modules/.ninho explicitamente).',
      },
      glob: { type: ['string', 'null'], description: 'Filtro simples de nome de arquivo (ex.: "*.ts"), ou null para todos.' },
      max_results: {
        type: ['integer', 'null'],
        description: 'Limite máximo de ocorrências retornadas (padrão 50, teto 500; passe null para o padrão).',
      },
    },
    required: ['pattern', 'path', 'glob', 'max_results'],
    additionalProperties: false,
  },
};

/** Executar: mesmo schema strict do freehand (delegado a Hand + policy). */
export const GUIDED_SHELL_TOOL: ToolDefinition = FREEHAND_SHELL_TOOL;

/** Tools do perfil guided, ordenadas alfabeticamente (prefixo estável). */
export const GUIDED_TOOLS: readonly ToolDefinition[] = [
  GUIDED_EDIT_FILE_TOOL,
  GUIDED_READ_FILE_TOOL,
  GUIDED_SEARCH_FILES_TOOL,
  GUIDED_SHELL_TOOL,
];

/** Cópia fresca e ordenada das tools guided (ordem determinística). */
export function guidedTools(): ToolDefinition[] {
  return [...GUIDED_TOOLS].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Prompt do sistema (estático, PT-BR, zero valores dinâmicos)
// ---------------------------------------------------------------------------

export interface BuildGuidedInstructionsParams {
  /** Mantido opcional por compatibilidade; nunca interpolado nas instructions (KV-cache). */
  workspaceDir?: string | undefined;
  platform: 'windows' | 'posix' | (string & {});
  /** Mantido opcional por compatibilidade; nunca interpolado nas instructions (KV-cache). */
  transcriptPath?: string | undefined;
  enableNativeTools?: boolean | undefined;
}

export function buildGuidedInstructions(params: BuildGuidedInstructionsParams): string {
  const isWindows = params.platform === 'windows';
  const shellName = isWindows ? 'PowerShell 7' : 'Bash';
  const listHint = isWindows
    ? ' Se precisar listar diretórios no shell PowerShell 7, use `Get-ChildItem -Name` (NUNCA `ls -la`, `find . -type f` ou `cat`).'
    : ' Só use `shell` para listar arquivos se `read_file`/`search_files` não bastarem.';
  const nativeTools = params.enableNativeTools === true
    ? ' Quando precisar de busca web, dados, OCR, imagem ou MCP, use os comandos da ponte no `PATH` (`ninho-search`, `ninho-data-ocean`, `ninho-ocr`, `ninho-image`, `ninho-mcp` — flags completas na definição de `shell`).'
    : '';

  return `Você é o Ninho, um agente de engenharia estruturado no terminal do usuário. Os caminhos do workspace e do \`transcript.json\` chegam no cabeçalho \`[Contexto da sessão]\` da primeira mensagem do usuário. Resolva a tarefa em passos curtos e verificáveis usando \`edit_file\`, \`read_file\`, \`search_files\` e \`shell\` (${shellName}).

Fluxo recomendado:
1. Inspecione primeiro com \`read_file\` (direto nos arquivos mencionados no pedido usando caminhos relativos como \`"arquivo.md"\` ou \`"src/index.ts"\`) e \`search_files\` (use \`path: "."\`), agrupando chamadas independentes no mesmo turno.${listHint} Se algum output antigo estiver arquivado como \`ObservationPack\`, recupere-o via \`read_file\` em vez de adivinhar.
2. Aplique o menor patch exato com \`edit_file\`.
3. Valide no \`shell\` (testes, typecheck, build) e corrija qualquer falha antes de encerrar.${nativeTools}

Checklist de encerramento — obrigatório ANTES de responder sem tool calls:
1. Releia o pedido original requisito por requisito e confirme que TODOS foram implementados (não apenas o principal).
2. Liste os casos de borda relevantes e verifique cada um explicitamente: entradas vazias/nulas/malformadas, valores nos limites, formatos alternativos, flags ou opções combinadas, erros esperados e compatibilidade com o comportamento existente.
3. Prove no \`shell\`: rode a suíte de testes, typecheck ou build relevante e cubra os casos de borda listados (escreva testes novos quando a suíte não os alcançar).
4. Se qualquer requisito estiver incompleto, qualquer caso de borda ficar sem verificação ou qualquer validação falhar, CONTINUE trabalhando com novas tool calls em vez de encerrar. Sobrar orçamento de passos NÃO é motivo para encerrar cedo: prefira verificar mais.

Segurança e economia: respeite os limites do workspace, nunca exponha segredos, mantenha o início da conversa constante para preservar o cache de 90% e reporte o resultado de forma concisa com evidências (comandos rodados e saídas).`;
}

/** Prompt canônico sem interpolação (usado em testes e como texto base). */
export const GUIDED_INSTRUCTIONS_TEMPLATE = buildGuidedInstructions({
  platform: 'windows',
});

// ---------------------------------------------------------------------------
// Execução local segura (read_file / edit_file / search_files)
// ---------------------------------------------------------------------------

export interface GuidedToolInvocation {
  name: string;
  args: Record<string, unknown>;
  workspaceDir: string;
  /** Habilita leitura de ObservationPacks/logs da sessão em `read_file`. */
  sessionDir?: string | undefined;
  /** Diretórios adicionais permitidos pela política do chamador. */
  allowedDirs?: readonly string[] | undefined;
}

export interface GuidedToolResult {
  ok: boolean;
  output: string;
  risk: RiskLevel;
  /** Caminho afetado (absoluto), quando a tool opera sobre um arquivo. */
  affectedPath?: string;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const base = resolve(root);
  const target = resolve(candidate);
  if (base === target) return true;
  const rel = relative(base.toLowerCase(), target.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function allowedRoots(inv: GuidedToolInvocation, includeSession: boolean): string[] {
  const roots = [resolve(inv.workspaceDir), ...(inv.allowedDirs ?? []).map((d) => resolve(d))];
  if (includeSession && inv.sessionDir !== undefined) roots.push(resolve(inv.sessionDir));
  return roots;
}

function resolveWithin(candidate: string, roots: string[]): string | null {
  // Caminhos relativos resolvem contra o workspace (primeira raiz permitida).
  const target = isAbsolute(candidate)
    ? resolve(candidate)
    : resolve(roots[0] ?? process.cwd(), candidate);
  return roots.some((root) => isInsideRoot(root, target)) ? target : null;
}

function readStringArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  return typeof value === 'string' ? value : null;
}

function readIntArg(args: Record<string, unknown>, key: string): number | null | undefined {
  const value = args[key];
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  return undefined; // inválido
}

function atomicWrite(filePath: string, data: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = join(dirname(filePath), `.${randomUUID()}.tmp`);
  writeFileSync(tmpPath, data, 'utf8');
  renameSync(tmpPath, filePath);
}

function looksBinary(content: string): boolean {
  const head = content.slice(0, 8000);
  return head.includes('\u0000');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Converte um glob simples de nome de arquivo (ex.: '*.ts') em regex. */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/\\\\]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/\\\\]');
  return new RegExp(`^${escaped}$`, 'i');
}

// --- read_file -------------------------------------------------------------

function executeReadFile(inv: GuidedToolInvocation): GuidedToolResult {
  const rawPath = readStringArg(inv.args, 'path');
  if (rawPath === null || rawPath.trim() === '') {
    return { ok: false, output: 'Erro: `path` (string) é obrigatório.', risk: 'low' };
  }
  const offsetArg = readIntArg(inv.args, 'offset');
  const limitArg = readIntArg(inv.args, 'limit');
  if (offsetArg === undefined || limitArg === undefined) {
    return { ok: false, output: 'Erro: `offset` e `limit` devem ser inteiros ou null.', risk: 'low' };
  }
  const offset = Math.max(1, offsetArg ?? 1);
  const limit = Math.max(1, limitArg ?? 2_000);

  const target = resolveWithin(rawPath, allowedRoots(inv, true));
  if (target === null) {
    return {
      ok: false,
      output: `Erro: caminho fora dos diretórios permitidos (workspace${inv.sessionDir !== undefined ? ' e diretório da sessão' : ''}): ${rawPath}`,
      risk: 'low',
    };
  }

  let content: string;
  try {
    content = readFileSync(target, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    const detail = code === 'ENOENT' ? 'arquivo não encontrado' : code === 'EISDIR' ? 'é um diretório' : 'falha de leitura';
    return { ok: false, output: `Erro ao ler ${target}: ${detail}.`, risk: 'low' };
  }
  if (looksBinary(content)) {
    return { ok: false, output: `Erro: ${target} parece ser um arquivo binário; não é possível exibir como texto.`, risk: 'low' };
  }

  const lines = content.split(/\r?\n/);
  const start = Math.min(offset, Math.max(1, lines.length));
  const slice = lines.slice(start - 1, start - 1 + limit);
  const body = slice.map((line, i) => `${start + i}→${line}`).join('\n');
  const header = `${target.replaceAll('\\', '/')} (linhas ${start}–${start + slice.length - 1} de ${lines.length})`;
  return { ok: true, output: `${header}\n${body}`, risk: 'low', affectedPath: target };
}

// --- edit_file -------------------------------------------------------------

function executeEditFile(inv: GuidedToolInvocation): GuidedToolResult {
  const rawPath = readStringArg(inv.args, 'path');
  const oldStr = readStringArg(inv.args, 'old_str');
  const newStr = readStringArg(inv.args, 'new_str');
  if (rawPath === null || oldStr === null || newStr === null) {
    return { ok: false, output: 'Erro: `path`, `old_str` e `new_str` (strings) são obrigatórios.', risk: 'low' };
  }
  const changeAllArg = inv.args['change_all'];
  const changeAll = changeAllArg === true;

  const target = resolveWithin(rawPath, allowedRoots(inv, false));
  if (target === null) {
    return {
      ok: false,
      output: `Erro: escrita fora do workspace bloqueada: ${rawPath}`,
      risk: 'low',
    };
  }

  let existing: string | null = null;
  try {
    existing = readFileSync(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { ok: false, output: `Erro: não foi possível ler ${target} para edição.`, risk: 'low' };
    }
  }

  if (existing === null) {
    if (oldStr === '') {
      atomicWrite(target, newStr);
      return {
        ok: true,
        output: `Arquivo criado: ${target.replaceAll('\\', '/')} (${newStr.length} chars).`,
        risk: 'medium',
        affectedPath: target,
      };
    }
    return {
      ok: false,
      output: `Erro: ${target.replaceAll('\\', '/')} não existe. Para criar um arquivo novo, use \`old_str\` vazio e o conteúdo em \`new_str\`.`,
      risk: 'low',
    };
  }

  if (oldStr === '') {
    return { ok: false, output: 'Erro: `old_str` vazio só é válido para criar um arquivo novo; o arquivo já existe.', risk: 'low' };
  }

  const occurrences = existing.split(oldStr).length - 1;
  if (occurrences === 0) {
    return {
      ok: false,
      output: `Erro: \`old_str\` não encontrado em ${target.replaceAll('\\', '/')}. Confira o texto exato (incluindo espaços/quebras) relendo o trecho com read_file.`,
      risk: 'low',
    };
  }
  if (occurrences > 1 && !changeAll) {
    return {
      ok: false,
      output: `Erro: \`old_str\` aparece ${occurrences} vezes em ${target.replaceAll('\\', '/')}. Inclua mais linhas de contexto para garantir unicidade ou use change_all=true.`,
      risk: 'low',
    };
  }

  const updated = changeAll ? existing.split(oldStr).join(newStr) : existing.replace(oldStr, newStr);
  atomicWrite(target, updated);
  const replaced = changeAll ? occurrences : 1;
  return {
    ok: true,
    output: `Arquivo atualizado: ${target.replaceAll('\\', '/')} (${replaced} ocorrência${replaced > 1 ? 's' : ''} substituída${replaced > 1 ? 's' : ''}).`,
    risk: 'medium',
    affectedPath: target,
  };
}

// --- search_files ----------------------------------------------------------

const SKIP_DIR_NAMES: ReadonlySet<string> = new Set(['node_modules', '.git', '.ninho']);
const MAX_FILE_BYTES = 1_000_000;
const MAX_LINE_OUTPUT = 200;
const DEFAULT_MAX_RESULTS = 50;
const HARD_MAX_RESULTS = 500;

function executeSearchFiles(inv: GuidedToolInvocation): GuidedToolResult {
  const pattern = readStringArg(inv.args, 'pattern');
  if (pattern === null || pattern === '') {
    return { ok: false, output: 'Erro: `pattern` (string) é obrigatório.', risk: 'low' };
  }
  const rawBase = readStringArg(inv.args, 'path');
  const globArg = readStringArg(inv.args, 'glob');
  const maxResultsArg = readIntArg(inv.args, 'max_results');
  if (maxResultsArg === undefined) {
    return { ok: false, output: 'Erro: `max_results` deve ser inteiro ou null.', risk: 'low' };
  }
  const maxResults = Math.min(Math.max(1, maxResultsArg ?? DEFAULT_MAX_RESULTS), HARD_MAX_RESULTS);

  const roots = allowedRoots(inv, true);
  const base = resolveWithin(rawBase ?? inv.workspaceDir, roots);
  if (base === null) {
    return { ok: false, output: `Erro: caminho de busca fora dos diretórios permitidos: ${rawBase ?? inv.workspaceDir}`, risk: 'low' };
  }

  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch {
    regex = new RegExp(escapeRegExp(pattern));
  }
  const globRe = globArg !== null ? globToRegExp(globArg) : null;

  let baseStat;
  try {
    baseStat = statSync(base);
  } catch {
    return { ok: false, output: `Erro: diretório de busca não encontrado: ${base}`, risk: 'low' };
  }
  if (!baseStat.isDirectory()) {
    return { ok: false, output: `Erro: caminho de busca não é um diretório: ${base}`, risk: 'low' };
  }

  const results: string[] = [];
  const walk = (dir: string): void => {
    if (results.length >= maxResults) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxResults) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Pula dependências/metadados por nome, a menos que a busca os
        // direcione explicitamente (base dentro do diretório em questão).
        if (SKIP_DIR_NAMES.has(entry.name) && !isInsideRoot(full, base)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (globRe !== null && !globRe.test(entry.name)) continue;
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) continue;
      let content: string;
      try {
        content = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      if (looksBinary(content)) continue;
      const relBase = relative(base, full).replaceAll('\\', '/');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === undefined) continue;
        if (!regex.test(line)) continue;
        results.push(`${relBase}:${i + 1}: ${line.trim().slice(0, MAX_LINE_OUTPUT)}`);
        if (results.length >= maxResults) return;
      }
    }
  };
  walk(base);

  const header = `${results.length}${results.length >= maxResults ? '+' : ''} resultado(s) para ${JSON.stringify(pattern)} em ${base.replaceAll('\\', '/')}`;
  return { ok: true, output: results.length > 0 ? `${header}\n${results.join('\n')}` : header, risk: 'low' };
}

// --- dispatcher ------------------------------------------------------------

/**
 * Executa uma tool local do perfil guided (`read_file`, `edit_file`,
 * `search_files`). A tool `shell` NÃO é executada aqui: o loop a delega ao
 * `Hand` com `evaluatePolicy` (risco/aprovação/timeout de árvore).
 */
export function executeGuidedLocalTool(inv: GuidedToolInvocation): GuidedToolResult {
  switch (inv.name) {
    case 'read_file':
      return executeReadFile(inv);
    case 'edit_file':
      return executeEditFile(inv);
    case 'search_files':
      return executeSearchFiles(inv);
    case 'shell':
      return {
        ok: false,
        output: 'Erro: `shell` é executada pelo loop (Hand + evaluatePolicy); não rode via executeGuidedLocalTool.',
        risk: 'low',
      };
    default:
      return { ok: false, output: `Erro: ferramenta desconhecida \`${inv.name}\`.`, risk: 'low' };
  }
}
