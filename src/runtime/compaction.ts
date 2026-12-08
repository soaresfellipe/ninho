/**
 * Compactação automática reversível (PLAN.md §Fase 3 — *ObservationPack*).
 *
 * Objetivo: evitar bloat de contexto no modo `guided` (especialmente no
 * `S5-nano` de 256K e no `sabiazinho-4` de 128K) SEM perder o output bruto
 * das ferramentas. Outputs antigos e volumosos são arquivados em disco
 * (`<sessionDir>/observations/<packId>.json`) e substituídos por um ponteiro
 * determinístico que o modelo pode recuperar com `read_file`.
 *
 * Invariantes críticos (testados em `tests/runtime/compaction.test.ts`):
 * - itens `reasoning` / `reasoning_ref` NUNCA são tocados (`encrypted_content`,
 *   `content: []` e `summary: []` permanecem intactos);
 * - nenhum `function_call` ou `function_call_output` é REMOVIDO — apenas o
 *   texto de `output` de itens antigos é substituído, então cada par
 *   `call_id` permanece 100% intacto;
 * - determinístico e idempotente: rodar duas vezes não re-compacta packs
 *   já existentes (o ponteiro carrega a marca `[ObservationPack ...]`).
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { FunctionCallOutputItem, ResponseInputItem } from '../types.ts';

/** Registro arquivado de um output compactado. */
export interface ObservationPackRecord {
  id: string;
  callId: string;
  createdAt: string;
  originalChars: number;
  originalLines: number;
  /** Output original verbatim. */
  output: string;
  /** Prévia limpa (primeiro/último trecho) incluída no ponteiro. */
  preview: string;
}

export interface CompactTranscriptItemsParams {
  items: readonly ResponseInputItem[];
  sessionDir: string;
  /** Outputs mais recentes mantidos intactos (padrão 4). */
  keepRecentOutputs?: number | undefined;
  /** Compacta outputs com >= este número de chars (padrão 1200). */
  minCharsToCompact?: number | undefined;
  /** Compacta itens antigos quando o total de chars exceder (padrão 24_000). */
  maxTotalOutputChars?: number | undefined;
}

export interface CompactionResult {
  /** Novo array de itens (novos objetos apenas onde houve substituição). */
  items: ResponseInputItem[];
  compactedCount: number;
  /** Redução líquida de chars no histórico (original − ponteiro). */
  savedChars: number;
  packs: ObservationPackRecord[];
}

/** Marca determinística de um ponteiro `ObservationPack` no output. */
export const OBSERVATION_PACK_MARKER = /^\[ObservationPack\s+([A-Za-z0-9-]+)\s*\|/;

/** Fração padrão da janela de contexto que dispara compactação automática em lote. */
export const DEFAULT_COMPACTION_CONTEXT_RATIO = 0.6;
/** Teto padrão de disparo por tokens de contexto (120k para S5 e S5-nano). */
export const DEFAULT_COMPACTION_MAX_CONTEXT_TOKENS = 120_000;
/** Gatilho secundário por volume acumulado de outputs não compactados (chars). */
export const DEFAULT_COMPACTION_UNCOMPACTED_CHARS = 180_000;
/** Volume mínimo de chars candidatos para compensar a invalidação do prefixo KV-cache. */
export const DEFAULT_COMPACTION_MIN_BATCH_CHARS = 24_000;

export interface AutoCompactionCheckParams {
  items: readonly ResponseInputItem[];
  /** Tokens de entrada do último turno reportado pela API (0 antes do 1º turno). */
  lastContextTokens: number;
  /** Janela de contexto do modelo atual (ex.: 1_000_000 para S5, 256_000 para S5-nano). */
  contextLimit: number;
  /** Outputs mais recentes mantidos intactos (padrão 4). */
  keepRecentOutputs?: number | undefined;
  /** Fração da janela de contexto (padrão 0.6). */
  contextRatio?: number | undefined;
  /** Teto de tokens para disparo automático (padrão 120_000). */
  maxContextTokens?: number | undefined;
  /** Gatilho secundário em caracteres não compactados (padrão 180_000). */
  uncompactedOutputCharsThreshold?: number | undefined;
  /** Volume mínimo de caracteres elegíveis para compactação em lote (padrão 24_000). */
  minBatchChars?: number | undefined;
}

/**
 * Decide se a compactação automática em lote deve disparar no perfil `guided`.
 *
 * Evita o "gotejamento" turno a turno que destrói o KV-cache de prefixo:
 * - só dispara quando o orçamento de contexto atinge um limiar alto
 *   (`min(floor(contextLimit * 0.6), 120_000)` tokens ou `>= 180_000` chars
 *   de outputs não compactados);
 * - exige volume mínimo elegível (`>= 24_000` chars nos outputs antigos) para
 *   garantir compactação em lote único que realmente recupere contexto.
 */
export function shouldAutoCompact(params: AutoCompactionCheckParams): boolean {
  const keep = Math.max(0, params.keepRecentOutputs ?? 4);
  const ratio = params.contextRatio ?? DEFAULT_COMPACTION_CONTEXT_RATIO;
  const maxTokens = params.maxContextTokens ?? DEFAULT_COMPACTION_MAX_CONTEXT_TOKENS;
  const charsThreshold = params.uncompactedOutputCharsThreshold ?? DEFAULT_COMPACTION_UNCOMPACTED_CHARS;
  const minBatchChars = params.minBatchChars ?? DEFAULT_COMPACTION_MIN_BATCH_CHARS;

  const outputIdx: number[] = [];
  let totalUncompactedChars = 0;
  for (let i = 0; i < params.items.length; i++) {
    const item = params.items[i];
    if (item === undefined || !isFunctionCallOutput(item)) continue;
    outputIdx.push(i);
    if (isObservationPack(item.output) === null) {
      totalUncompactedChars += item.output.length;
    }
  }

  const candidateIdx = outputIdx.slice(0, Math.max(0, outputIdx.length - keep));
  if (candidateIdx.length === 0) return false;

  let candidateChars = 0;
  for (const idx of candidateIdx) {
    const item = params.items[idx];
    if (item === undefined || !isFunctionCallOutput(item)) continue;
    if (isObservationPack(item.output) !== null) continue;
    candidateChars += item.output.length;
  }
  if (candidateChars < minBatchChars) return false;

  const tokenThreshold = Math.min(Math.floor(params.contextLimit * ratio), maxTokens);
  return params.lastContextTokens >= tokenThreshold || totalUncompactedChars >= charsThreshold;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function atomicWriteFileSync(filePath: string, data: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = join(dirname(filePath), `.${randomUUID()}.tmp`);
  writeFileSync(tmpPath, data, 'utf8');
  renameSync(tmpPath, filePath);
}

function isObservationPack(output: string): string | null {
  const match = OBSERVATION_PACK_MARKER.exec(output);
  return match?.[1] ?? null;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/);
  return lines.length;
}

/** Prévia determinística: primeiro trecho + último trecho do output. */
function buildPreview(output: string): string {
  const FIRST = 90;
  const LAST = 60;
  const cleaned = output.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= FIRST + LAST + 1) return cleaned;
  return `${cleaned.slice(0, FIRST)} … ${cleaned.slice(-LAST)}`;
}

/**
 * Caminho exibido no ponteiro: relativo ao CWD quando possível (típico: o
 * workspace é o CWD da sessão), absoluto caso contrário. Sempre com `/`.
 */
function displayPath(absolutePath: string): string {
  const cwd = process.cwd();
  const rel = relative(cwd, absolutePath);
  const candidate = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : absolutePath;
  return candidate.replaceAll('\\', '/');
}

function isFunctionCallOutput(item: ResponseInputItem): item is FunctionCallOutputItem {
  return item.type === 'function_call_output';
}

/**
 * Compacta outputs antigos de `function_call_output` em *ObservationPacks*.
 * NÃO altera reasoning/reasoning_ref, NÃO remove pares `call_id` e é
 * idempotente (outputs já marcados como pack são ignorados).
 */
export function compactTranscriptItems(params: CompactTranscriptItemsParams): CompactionResult {
  const keep = Math.max(0, params.keepRecentOutputs ?? 4);
  const minChars = params.minCharsToCompact ?? 1_200;
  const maxTotal = params.maxTotalOutputChars ?? 24_000;

  const source = params.items;
  const outputIdx: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const item = source[i];
    if (item !== undefined && isFunctionCallOutput(item)) outputIdx.push(i);
  }

  // Outputs que podem ser compactados: todos menos os `keep` mais recentes.
  const candidateIdx = outputIdx.slice(0, Math.max(0, outputIdx.length - keep));
  const totalChars = candidateIdx.reduce((sum, idx) => {
    const item = source[idx];
    if (item === undefined || !isFunctionCallOutput(item)) return sum;
    if (isObservationPack(item.output) !== null) return sum;
    return sum + item.output.length;
  }, 0);

  let total = totalChars;
  let compactedCount = 0;
  let savedChars = 0;
  const packs: ObservationPackRecord[] = [];
  const result = [...source];

  for (const idx of candidateIdx) {
    const item = source[idx];
    if (item === undefined || !isFunctionCallOutput(item)) continue;
    if (isObservationPack(item.output) !== null) continue;

    const overMin = item.output.length >= minChars;
    const overTotal = total > maxTotal;
    if (!overMin && !overTotal) continue;

    const pack = archiveOutput(params.sessionDir, item);
    const pointer = buildPointer(pack, params.sessionDir);
    const replaced: FunctionCallOutputItem = { ...item, output: pointer };
    result[idx] = replaced;
    total -= item.output.length;
    savedChars += item.output.length - pointer.length;
    compactedCount += 1;
    packs.push(pack);
  }

  return { items: result, compactedCount, savedChars, packs };
}

function archiveOutput(sessionDir: string, item: FunctionCallOutputItem): ObservationPackRecord {
  const pack: ObservationPackRecord = {
    id: `obs-${sha256(`${item.call_id}\n${item.output}`).slice(0, 16)}`,
    callId: item.call_id,
    createdAt: new Date().toISOString(),
    originalChars: item.output.length,
    originalLines: countLines(item.output),
    output: item.output,
    preview: buildPreview(item.output),
  };
  atomicWriteFileSync(observationsFile(sessionDir, pack.id), JSON.stringify(pack, null, 2));
  return pack;
}

function buildPointer(pack: ObservationPackRecord, sessionDir: string): string {
  const saved = displayPath(observationsFile(sessionDir, pack.id));
  return (
    `[ObservationPack ${pack.id} | ${pack.originalLines} linhas, ${pack.originalChars} chars` +
    ` | salvo em ${saved} | prévia: ${pack.preview}` +
    ` | use read_file para recuperar o conteúdo completo]`
  );
}

function observationsFile(sessionDir: string, packId: string): string {
  return join(resolve(sessionDir), 'observations', `${packId}.json`);
}

function parsePackFile(raw: string, source: string): ObservationPackRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`ObservationPack inválido (JSON ilegível): ${source}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`ObservationPack inválido (não é objeto): ${source}`);
  }
  const rec = parsed as Record<string, unknown>;
  const invalid = () => new Error(`ObservationPack inválido (schema): ${source}`);
  if (typeof rec['id'] !== 'string') throw invalid();
  if (typeof rec['callId'] !== 'string') throw invalid();
  if (typeof rec['createdAt'] !== 'string') throw invalid();
  if (typeof rec['originalChars'] !== 'number') throw invalid();
  if (typeof rec['originalLines'] !== 'number') throw invalid();
  if (typeof rec['output'] !== 'string') throw invalid();
  if (typeof rec['preview'] !== 'string') throw invalid();
  return {
    id: rec['id'],
    callId: rec['callId'],
    createdAt: rec['createdAt'],
    originalChars: rec['originalChars'],
    originalLines: rec['originalLines'],
    output: rec['output'],
    preview: rec['preview'],
  };
}

/**
 * Recupera um pack pelo id a partir de `<sessionDir>/observations/`.
 * Rejeita ids com separadores de caminho (sem traversal).
 */
export function loadObservationPack(sessionDir: string, packId: string): ObservationPackRecord {
  if (!/^[A-Za-z0-9-]+$/.test(packId)) {
    throw new Error(`packId inválido: ${JSON.stringify(packId)}`);
  }
  const filePath = observationsFile(sessionDir, packId);
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`ObservationPack não encontrado: ${filePath}`);
  }
  return parsePackFile(raw, filePath);
}

/** Recupera o pack a partir de um caminho de arquivo (saída de `read_file`). */
export function readObservationPackFile(filePath: string): ObservationPackRecord {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`ObservationPack não encontrado: ${filePath}`);
  }
  return parsePackFile(raw, filePath);
}
