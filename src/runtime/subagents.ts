/**
 * Subagentes (PLAN.md §5 Fase 3, entregável 3):
 *
 * - **Worker** (`runWorker` / `runWorkersParallel`): sessão filha TOTALMENTE
 *   isolada (`<parentSessionDir>/subagents/<workerId>/`, transcript e cofre
 *   próprios e limpos — zero sangramento no transcript do pai). Modo `nano`
 *   usa `S5-nano` com perfil `guided` e captura o raciocínio aberto
 *   (`reasoning_text`); modo `flex` usa `S5` com `service_tier: "flex"`.
 * - **Verifier** (`runVerifier`): avaliador independente *generator-evaluator*
 *   com contexto limpo — recebe apenas pedido + diff + outputs, NUNCA o
 *   raciocínio/transcript do agente principal. Saída estruturada via
 *   `text.format` (`json_schema`, `strict: true`), `store: false`.
 *
 * Custos em BRL de worker/verifier são devolvidos ao chamador (o loop acumula
 * no `SessionMeter` da sessão pai via `recordToolCost`).
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveEffectiveModel, type NinhoConfig } from '../config.ts';
import { createLocalHand } from '../hands/index.ts';
import { MaritacaClient, extractOutputText, type MaritacaResponse } from '../provider/maritaca.ts';
import { calculateCostBrl } from '../provider/pricing.ts';
import type { BrSpAuditLogger } from '../provider/audit.ts';
import type {
  Hand,
  MaritacaModel,
  ResponseOutputItem,
  ServiceTier,
  TokenUsage,
  TrustMode,
} from '../types.ts';
import { AgentSession } from './loop.ts';
import type { HarnessProfile } from '../types.ts';

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

export type WorkerMode = 'nano' | 'flex';

/** Resultado de um worker (custo/usage entram no medidor da sessão pai). */
export interface WorkerResult {
  workerId: string;
  mode: WorkerMode;
  model: MaritacaModel;
  profile: HarnessProfile;
  /** Texto final produzido pelo worker. */
  text: string;
  /** Raciocínio aberto capturado (deltas `reasoning_text`; vazio no S5 cifrado). */
  reasoningTrace: string;
  steps: number;
  usage: TokenUsage;
  costBrl: number;
  durationMs: number;
  sessionDir: string;
}

/** Opções compartilhadas herdadas da sessão pai. */
export interface WorkerSharedOptions {
  /** Diretório da sessão pai — os filhos ficam em `<parent>/subagents/<id>`. */
  parentSessionDir: string;
  workspaceDir: string;
  apiKey: string;
  baseUrl: string;
  brSp?: boolean | undefined;
  auditLogger?: BrSpAuditLogger | undefined;
  trustMode?: TrustMode | undefined;
  interactive?: boolean | undefined;
  serviceTier?: ServiceTier | undefined;
  maxSteps?: number | undefined;
  config?: NinhoConfig | undefined;
  /** Cliente injetável (testes offline); padrão: cliente real Maritaca. */
  client?: MaritacaClient | undefined;
  /** Hand injetável (testes offline); padrão: hand local criada e descartada aqui. */
  hand?: Hand | undefined;
  signal?: AbortSignal | undefined;
}

export interface WorkerTaskOptions extends WorkerSharedOptions {
  task: string;
  workerId?: string | undefined;
  mode?: WorkerMode | undefined;
}

/** Id seguro de diretório (`^[A-Za-z0-9][A-Za-z0-9_-]*$`). */
function sanitizeWorkerId(raw: string | undefined, fallback: string): string {
  const candidate = (raw ?? fallback).trim();
  const safe = candidate.replace(/[^\w-]+/g, '_').replace(/^_+/, '');
  const id = safe.length > 0 ? safe : fallback;
  return /^[A-Za-z0-9]/.test(id) ? id.slice(0, 64) : `w${id.slice(0, 63)}`;
}

/** Modelo/tier/effort por modo (BR-SP troca a variante em toda a linha). */
function workerModeSpec(
  mode: WorkerMode,
  brSp: boolean,
): { model: MaritacaModel; profile: HarnessProfile; effort: 'low' | 'medium'; serviceTier: ServiceTier | undefined } {
  if (mode === 'flex') {
    return {
      model: resolveEffectiveModel('S5', brSp),
      profile: 'freehand',
      effort: 'medium',
      serviceTier: 'flex',
    };
  }
  return {
    model: resolveEffectiveModel('S5-nano', brSp),
    profile: 'guided',
    effort: 'low',
    serviceTier: undefined,
  };
}

/**
 * Executa uma subtarefa em uma sessão filha isolada. O transcript/vault do
 * pai NÃO são tocados: o filho tem `sessionDir` próprio e vazio. A hand é
 * criada aqui (e descartada em `finally`) a menos que uma seja injetada.
 */
export async function runWorker(options: WorkerTaskOptions): Promise<WorkerResult> {
  const mode: WorkerMode = options.mode ?? 'nano';
  const workerId = sanitizeWorkerId(options.workerId, `w${randomUUID().slice(0, 8)}`);
  const spec = workerModeSpec(mode, options.brSp ?? false);
  const sessionDir = join(options.parentSessionDir, 'subagents', workerId);
  mkdirSync(sessionDir, { recursive: true });

  const baseConfig: NinhoConfig = options.config ?? {
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    model: spec.model,
    reasoningEffort: spec.effort,
    reasoningSummary: 'auto',
    reasoningContext: 'all_turns',
    trust: options.trustMode ?? 'ask',
    profile: spec.profile,
    autoProfile: false,
    hooks: [],
    verifyOnStop: false,
    maxStopRetries: 3,
    defaultTimeoutS: 120,
    maxOutputChars: 16_000,
    sessionsDir: '.ninho/sessions',
    flexFallback: true,
    flexMaxRetries: 4,
    mcpServers: {},
    skillsEnabled: false,
  };
  const childConfig: NinhoConfig = {
    ...baseConfig,
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    model: spec.model,
    reasoningEffort: spec.effort,
    profile: spec.profile,
    autoProfile: false,
    verifyOnStop: false,
  };

  const client =
    options.client ??
    new MaritacaClient({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      brSp: options.brSp,
      ...(options.auditLogger !== undefined ? { auditLogger: options.auditLogger } : {}),
    });

  const ownsHand = options.hand === undefined;
  const hand =
    options.hand ??
    createLocalHand({
      workspaceDir: options.workspaceDir,
      sessionDir,
      defaultTimeoutS: childConfig.defaultTimeoutS,
      maxOutputChars: childConfig.maxOutputChars,
    });

  let reasoningTrace = '';
  const start = Date.now();
  // Sinal de cancelamento: o worker encerra junto com o pai.
  if (options.signal?.aborted) {
    if (ownsHand) await hand.dispose();
    throw new Error(`worker '${workerId}' cancelado antes de iniciar (signal aborted)`);
  }

  const child = new AgentSession({
    config: childConfig,
    workspaceDir: options.workspaceDir,
    sessionId: `sub_${workerId}`,
    sessionDir,
    client,
    hand,
    interactive: options.interactive ?? false,
    maxSteps: options.maxSteps,
    ...(spec.serviceTier !== undefined ? { serviceTier: spec.serviceTier } : {}),
    brSp: options.brSp,
    ...(options.auditLogger !== undefined ? { auditLogger: options.auditLogger } : {}),
    disableBridge: true, // isolamento: o filho não sobe ponte própria
    callbacks: {
      onReasoningTextDelta: (delta) => {
        reasoningTrace += delta;
      },
    },
  });

  try {
    const turn = await child.runTurn(options.task);
    return {
      workerId,
      mode,
      model: child.currentModel,
      profile: spec.profile,
      text: turn.finalText,
      reasoningTrace,
      steps: turn.steps,
      usage: turn.telemetry.usage,
      costBrl: child.meter.totals.costBrl,
      durationMs: Date.now() - start,
      sessionDir: child.sessionDir,
    };
  } finally {
    await child.dispose();
    if (ownsHand) await hand.dispose();
  }
}

/** Entrada de uma tarefa em `runWorkersParallel`. */
export interface ParallelWorkerTask {
  task: string;
  workerId?: string | undefined;
  mode?: WorkerMode | undefined;
}

export type ParallelWorkerOutcome =
  | { ok: true; workerId: string; result: WorkerResult }
  | { ok: false; workerId: string; error: string };

export interface ParallelWorkersResult {
  results: ParallelWorkerOutcome[];
  /** Custo total (BRL) dos workers que concluíram. */
  totalCostBrl: number;
}

/**
 * Executa múltiplos workers independentes em paralelo (`Promise.allSettled`):
 * uma falha de um worker NUNCA derruba os demais. Cada worker recebe id
 * único (o informado, higienizado, ou `w<i>`).
 */
export async function runWorkersParallel(
  tasks: readonly ParallelWorkerTask[],
  shared: WorkerSharedOptions,
): Promise<ParallelWorkersResult> {
  const settled = await Promise.allSettled(
    tasks.map(async (task, index) => {
      const workerId = sanitizeWorkerId(task.workerId, `w${index + 1}`);
      const result = await runWorker({
        ...shared,
        task: task.task,
        workerId,
        ...(task.mode !== undefined ? { mode: task.mode } : {}),
      });
      return { ok: true as const, workerId: result.workerId, result };
    }),
  );

  const results: ParallelWorkerOutcome[] = settled.map((outcome, index) => {
    const requested = tasks[index]?.workerId;
    const fallbackId = `w${index + 1}`;
    if (outcome.status === 'fulfilled') return outcome.value;
    const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    return { ok: false, workerId: sanitizeWorkerId(requested, fallbackId), error: reason };
  });

  const totalCostBrl = results.reduce(
    (sum, outcome) => sum + (outcome.ok ? outcome.result.costBrl : 0),
    0,
  );
  return { results, totalCostBrl };
}

// ---------------------------------------------------------------------------
// Verifier (generator-evaluator independente)
// ---------------------------------------------------------------------------

export type VerifierIssueSeverity = 'critical' | 'major' | 'minor';

export interface VerifierIssue {
  severity: VerifierIssueSeverity;
  file?: string | undefined;
  detail: string;
}

/** Veredito estruturado do avaliador independente. */
export interface VerifierVerdict {
  passed: boolean;
  /** Nota 0..10 atribuída pelo avaliador. */
  score: number;
  summary: string;
  issues: VerifierIssue[];
  suggestions: string[];
  model: MaritacaModel;
  usage?: TokenUsage | undefined;
  costBrl: number;
  durationMs: number;
}

export interface VerifierRunOptions {
  request: string;
  /** Diff do workspace (quando ausente, use `collectVerificationContext`). */
  diff?: string | undefined;
  /** `git status -s` (opcional; coletado junto com o diff). */
  status?: string | undefined;
  /** Saída/entrega produzida pelo agente avaliado. */
  outputs?: string | undefined;
  /** Resumo opcional do estado do workspace. */
  workspaceSummary?: string | undefined;
  model?: MaritacaModel | undefined;
  serviceTier?: ServiceTier | undefined;
  brSp?: boolean | undefined;
  auditLogger?: BrSpAuditLogger | undefined;
  apiKey: string;
  baseUrl: string;
  client?: MaritacaClient | undefined;
  signal?: AbortSignal | undefined;
}

/** Schema estrito (`strict: true`) do veredito — todo campo em `required`. */
export const VERIFIER_VERDICT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    passed: { type: 'boolean', description: 'true apenas se a entrega atende ao pedido sem problemas críticos/major.' },
    score: { type: 'number', description: 'Nota de 0 a 10.' },
    summary: { type: 'string', description: 'Resumo curto da avaliação em PT-BR.' },
    issues: {
      type: 'array',
      description: 'Problemas encontrados (vazio quando aprovado sem ressalvas).',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          file: { type: ['string', 'null'], description: 'Arquivo relacionado ou null.' },
          detail: { type: 'string' },
        },
        required: ['severity', 'file', 'detail'],
        additionalProperties: false,
      },
    },
    suggestions: { type: 'array', description: 'Melhorias opcionais.', items: { type: 'string' } },
  },
  required: ['passed', 'score', 'summary', 'issues', 'suggestions'],
  additionalProperties: false,
};

const VERIFIER_INSTRUCTIONS = `Você é um avaliador independente (verifier) de entregas de um agente de engenharia. Você NÃO tem acesso ao raciocínio do agente: julgue SOMENTE pelos materiais fornecidos (pedido original, diff do workspace, saídas e resumo).

Avalie:
1. O pedido foi atendido por completo?
2. O diff/outputs contêm erros evidentes (bugs, código que não compila, testes quebrados, arquivos prometidos ausentes)?
3. Há efeitos colaterais indevidos (destruição de código não relacionado, segredos expostos, mudanças fora do escopo)?

Seja rigoroso e objetivo. "passed" é true APENAS quando não há problemas 'critical' ou 'major' e o pedido foi atendido. Responda exclusivamente no formato JSON solicitado, em PT-BR.`;

const SEVERITIES: ReadonlySet<string> = new Set(['critical', 'major', 'minor']);

/** Valida/coage o JSON devolvido pelo modelo no contrato `VerifierVerdict`. */
export function parseVerifierVerdict(
  raw: string,
  model: MaritacaModel,
  usage: TokenUsage | undefined,
  costBrl: number,
  durationMs: number,
): VerifierVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Verifier devolveu JSON inválido: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Verifier devolveu um veredito fora do schema (esperado objeto).');
  }
  const obj = parsed as Record<string, unknown>;
  const passed = obj['passed'];
  const score = obj['score'];
  const summary = obj['summary'];
  if (typeof passed !== 'boolean' || typeof summary !== 'string' || typeof score !== 'number' || !Number.isFinite(score)) {
    throw new Error('Verifier devolveu veredito incompleto (passed/score/summary ausentes ou inválidos).');
  }
  const issues: VerifierIssue[] = Array.isArray(obj['issues'])
    ? (obj['issues'] as unknown[]).flatMap((entry) => {
        if (typeof entry !== 'object' || entry === null) return [];
        const issue = entry as Record<string, unknown>;
        const severity = issue['severity'];
        const detail = issue['detail'];
        if (typeof severity !== 'string' || !SEVERITIES.has(severity) || typeof detail !== 'string') return [];
        const file = issue['file'];
        return [
          {
            severity: severity as VerifierIssueSeverity,
            detail,
            ...(typeof file === 'string' && file.length > 0 ? { file } : {}),
          },
        ];
      })
    : [];
  const suggestions: string[] = Array.isArray(obj['suggestions'])
    ? (obj['suggestions'] as unknown[]).filter((s): s is string => typeof s === 'string')
    : [];
  return {
    passed,
    score: Math.min(10, Math.max(0, score)),
    summary,
    issues,
    suggestions,
    model,
    ...(usage !== undefined ? { usage } : {}),
    costBrl,
    durationMs,
  };
}

/**
 * Reúne o contexto de verificação quando o chamador não passou `diff`:
 * roda `git diff` + `git status -s` no workspace (via hand quando fornecida).
 * Falhas de git são toleradas (string vazia) — o workspace pode não ser repo.
 */
export async function collectVerificationContext(
  workspaceDir: string,
  hand?: Hand | undefined,
): Promise<{ diff: string; status: string }> {
  if (hand === undefined) return { diff: '', status: '' };
  const run = async (command: string): Promise<string> => {
    try {
      const result = await hand.execute(command, { timeoutS: 30, cwd: workspaceDir });
      return result.timedOut || result.exitCode !== 0 ? '' : result.output;
    } catch {
      return '';
    }
  };
  const [diff, status] = await Promise.all([run('git diff'), run('git status -s')]);
  return { diff, status };
}

/** Monta a mensagem única do verifier (pedido + diff + outputs + resumo). */
export function buildVerifierMessage(options: {
  request: string;
  diff?: string | undefined;
  outputs?: string | undefined;
  workspaceSummary?: string | undefined;
  status?: string | undefined;
}): string {
  const parts: string[] = [`PEDIDO ORIGINAL:\n${options.request}`];
  if (options.diff !== undefined && options.diff.trim().length > 0) {
    parts.push(`DIFF DO WORKSPACE (git diff):\n${options.diff}`);
  }
  if (options.status !== undefined && options.status.trim().length > 0) {
    parts.push(`GIT STATUS -s:\n${options.status}`);
  }
  if (options.outputs !== undefined && options.outputs.trim().length > 0) {
    parts.push(`SAÍDA PRODUZIDA PELO AGENTE:\n${options.outputs}`);
  }
  if (options.workspaceSummary !== undefined && options.workspaceSummary.trim().length > 0) {
    parts.push(`RESUMO DO WORKSPACE:\n${options.workspaceSummary}`);
  }
  return parts.join('\n\n---\n\n');
}

/**
 * Roda o Verifier com contexto limpo: chamada única, não-streaming,
 * `store: false`, saída estruturada (`json_schema` strict). Nunca recebe
 * raciocínio ou transcript do agente avaliado.
 */
export async function runVerifier(options: VerifierRunOptions): Promise<VerifierVerdict> {
  if (options.signal?.aborted) {
    throw new Error('verifier cancelado antes de iniciar (signal aborted)');
  }
  const start = Date.now();
  const model = resolveEffectiveModel(options.model ?? 'S5', options.brSp ?? false);
  const client =
    options.client ??
    new MaritacaClient({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      brSp: options.brSp,
      ...(options.auditLogger !== undefined ? { auditLogger: options.auditLogger } : {}),
    });

  const message = buildVerifierMessage(options);
  const response: MaritacaResponse = await client.createResponse({
    model,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] },
    ],
    instructions: VERIFIER_INSTRUCTIONS,
    textFormat: { name: 'verifier_verdict', schema: VERIFIER_VERDICT_SCHEMA },
    ...(options.serviceTier !== undefined ? { serviceTier: options.serviceTier } : {}),
  });

  const usageRaw = (response as unknown as { usage?: unknown }).usage;
  const usage =
    typeof usageRaw === 'object' && usageRaw !== null
      ? {
          input_tokens: Number((usageRaw as Record<string, unknown>)['input_tokens'] ?? 0),
          output_tokens: Number((usageRaw as Record<string, unknown>)['output_tokens'] ?? 0),
          total_tokens: Number((usageRaw as Record<string, unknown>)['total_tokens'] ?? 0),
        }
      : undefined;
  const costBrl =
    usage !== undefined
      ? calculateCostBrl({ model, usage, ...(options.serviceTier !== undefined ? { serviceTier: options.serviceTier } : {}) }).totalCost
      : 0;
  const outputItems: ResponseOutputItem[] = Array.isArray(
    (response as unknown as { output?: unknown }).output,
  )
    ? ((response as unknown as { output: ResponseOutputItem[] }).output)
    : [];
  const text = extractOutputText(outputItems);
  return parseVerifierVerdict(text, model, usage, costBrl, Date.now() - start);
}

/** true quando `<dir>` já contém um log de eventos (sessão materializada). */
export function workerSessionMaterialized(sessionDir: string): boolean {
  return existsSync(join(sessionDir, 'events.jsonl'));
}
