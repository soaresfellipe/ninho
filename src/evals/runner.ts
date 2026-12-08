/**
 * Ninho — runner A/B da matriz de avaliação (PLAN.md §5, Fase 5).
 *
 * Executa a matriz `(tarefa × braço)` com concorrência limitada, workspace
 * temporário isolado por célula (`mkdtemp`), `autoProfile: false` (o perfil do
 * braço é aplicado de forma ESTRITA — sem seleção automática), correção
 * determinística offline e relatório agregado em `.ninho/evals/<runId>/`.
 *
 * - `sessionFactory` injetável: testes unitários rodam 100% offline com
 *   sessões falsas determinísticas; sem ele, uma sessão real `AgentSession`
 *   + `MaritacaClient` + hand nativa é criada por célula.
 * - Uma célula que falha (setup, turno, correção ou sessão) NUNCA aborta o
 *   resto da matriz: o erro vai para o campo `error` do `EvalTaskOutcome`.
 * - `exportEvalBatchJsonl` gera JSONL para a Batch API da Maritaca (-50%)
 *   usando as instructions/tools REAIS de cada perfil (freehand/guided).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureSessionDir, resolveEffectiveModel, type NinhoConfig } from '../config.ts';
import { BrSpAuditLogger } from '../provider/audit.ts';
import { MaritacaClient } from '../provider/maritaca.ts';
import { NativeToolsService } from '../provider/native-tools.ts';
import { createLocalHand } from '../hands/index.ts';
import { AgentSession } from '../runtime/loop.ts';
import { freehandProfile } from '../runtime/profiles/freehand.ts';
import { buildGuidedInstructions, guidedTools } from '../runtime/profiles/guided.ts';
import type { MeterTotals } from '../session/meter.ts';
import type { EvalTask, EvalSuiteName } from './suites/types.ts';
import { getEvalTasks } from './suites/index.ts';
import { freehandTools } from '../runtime/profiles/freehand.ts';
import {
  aggregateEvalReport,
  DEFAULT_CALIBRATION_ARMS,
  writeEvalReportFiles,
  type EvalArmSpec,
  type EvalReport,
  type EvalTaskOutcome,
} from './report.ts';
import {
  exportBatchJsonl,
  type BatchRequestInput,
} from './batch.ts';
import type { ReasoningEffort, ServiceTier } from '../types.ts';

export { DEFAULT_CALIBRATION_ARMS } from './report.ts';

// ---------------------------------------------------------------------------
// Contratos do runner
// ---------------------------------------------------------------------------

/** Subconjunto de `AgentSession` exigido pelo runner (injetável em testes). */
export interface EvalSession {
  runTurn(userText: string): Promise<{ finalText: string }>;
  readonly meter: { readonly totals: MeterTotals };
  dispose(): Promise<void>;
}

export interface EvalSessionFactoryArgs {
  task: EvalTask;
  arm: EvalArmSpec;
  /** Workspace temporário isolado desta célula. */
  workspaceDir: string;
  /** Config já projetada para o braço (`autoProfile: false`, trust full…). */
  config: NinhoConfig;
  /** Limite de passos resolvido para esta célula. */
  maxSteps: number;
}

/** Fábrica de sessão injetável (mock offline em testes, AgentSession real na CLI). */
export type EvalSessionFactory = (args: EvalSessionFactoryArgs) => EvalSession | Promise<EvalSession>;

export type EvalProgressEvent =
  | { type: 'cell_start'; runId: string; taskId: string; armId: string; index: number; total: number }
  | { type: 'cell_end'; runId: string; taskId: string; armId: string; index: number; total: number; outcome: EvalTaskOutcome }
  | { type: 'run_complete'; runId: string; totalRuns: number; totalCostBrl: number }
  | { type: 'dry_run'; runId: string; totalRuns: number };

export interface EvalRunnerOptions {
  /** Config base (apiKey, baseUrl, flex…); o runner projeta por braço. */
  baseConfig: NinhoConfig;
  /** Tarefas explícitas; por padrão, resolvidas de `suite`/`taskIds`/`offlineOnly`. */
  tasks?: readonly EvalTask[];
  /** Suíte única ou `all` (padrão). Ignorado quando `tasks` é fornecido. */
  suite?: EvalSuiteName | 'all';
  /** Filtra por ids de tarefa (ordem canônica). */
  taskIds?: readonly string[];
  /** Exclui tarefas `requiresLiveNetwork`. */
  offlineOnly?: boolean;
  /** Braços da matriz; padrão: `DEFAULT_CALIBRATION_ARMS` (4 células). */
  arms?: readonly EvalArmSpec[];
  /** Sobrescreve `serviceTier` de todos os braços (`--flex`). */
  serviceTier?: ServiceTier;
  /** Força a variante `-br-sp` em todos os braços (`--br-sp`). */
  brSp?: boolean;
  /** Sobrescreve `effort` de todos os braços (`--effort`). */
  effort?: ReasoningEffort;
  /** Células em paralelo (padrão: 4). */
  concurrency?: number;
  /** Fallback de `maxSteps` quando a tarefa não define (padrão: 18). */
  maxSteps?: number;
  /** Id da execução (padrão: `eval-<timestamp>-<rand>`). */
  runId?: string;
  /** Raiz onde `.ninho/evals/` é criado (padrão: `process.cwd()`). */
  workspaceRoot?: string;
  /** Sobrescreve o diretório de saída (padrão: `<workspaceRoot>/.ninho/evals/<runId>`). */
  outputDir?: string;
  /** Mantém os workspaces temporários para inspeção pós-execução. */
  keepWorkspaces?: boolean;
  /** Enumera as células sem criar sessões nem workspaces (não escreve relatório). */
  dryRun?: boolean;
  onProgress?: (ev: EvalProgressEvent) => void;
  /** Injetável para testes offline determinísticos. */
  sessionFactory?: EvalSessionFactory;
}

export interface EvalRunnerResult {
  runId: string;
  outputDir: string;
  /** `undefined` em `dryRun` (nada foi executado). */
  report: EvalReport | undefined;
  outcomes: EvalTaskOutcome[];
  /** Número de células planejadas (executadas em modo normal, enumeradas em dryRun). */
  plannedRuns: number;
  jsonPath?: string;
  markdownPath?: string;
}

/** Aplica os overrides globais (`--flex`, `--br-sp`, `--effort`) aos braços. */
export function resolveEvalArms(options: Pick<EvalRunnerOptions, 'arms' | 'serviceTier' | 'brSp' | 'effort'>): EvalArmSpec[] {
  const base = options.arms ?? DEFAULT_CALIBRATION_ARMS;
  return base.map((arm) => ({
    ...arm,
    ...(options.serviceTier !== undefined ? { serviceTier: options.serviceTier } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.brSp === true ? { brSp: true } : {}),
  }));
}

function generateRunId(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  return `eval-${stamp}-${rand}`;
}

/** Pool de concorrência limitada que preserva a ordem dos resultados. */
async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const current = next;
      next += 1;
      if (current >= items.length) return;
      const index = current;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await task(item, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Config da sessão por braço: `autoProfile: false` é CRÍTICO — sem ele,
 * `resolveEffectiveProfile` substituiria o perfil do braço pela recomendação
 * automática e a matriz A/B mediraria o mesmo perfil duas vezes.
 */
function armConfig(baseConfig: NinhoConfig, arm: EvalArmSpec): NinhoConfig {
  return {
    ...baseConfig,
    model: arm.model,
    profile: arm.profile,
    autoProfile: false, // força o perfil EXATO do braço A/B
    reasoningEffort: arm.effort,
    trust: 'full', // seguro: workspace temporário isolado
    verifyOnStop: false,
    skillsEnabled: true,
  };
}

/**
 * Fábrica padrão: sessão real `AgentSession` por célula (cliente Maritaca +
 * hand nativa + tools nativas via ponte quando há apiKey). O workspace
 * temporário da célula é o workspace da sessão (logs/OCR/artefatos morrem
 * com o cleanup do workspace, exceto com `keepWorkspaces`).
 */
export function createDefaultSessionFactory(): EvalSessionFactory {
  return ({ task, arm, workspaceDir, config, maxSteps }) => {
    const brSp = arm.brSp === true;
    const model = resolveEffectiveModel(arm.model, brSp);
    const effectiveConfig: NinhoConfig = { ...config, model };
    const sessionId = `eval-${arm.id}-${task.id}`;
    const sessionDir = ensureSessionDir(workspaceDir, sessionId);
    const serviceTier = arm.serviceTier;

    const client = new MaritacaClient({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      brSp,
      flexFallback: config.flexFallback,
      flexMaxRetries: config.flexMaxRetries,
      ...(brSp ? { auditLogger: new BrSpAuditLogger(sessionDir, sessionId) } : {}),
    });

    const hand = createLocalHand({
      workspaceDir,
      sessionDir,
      maxOutputChars: config.maxOutputChars,
      defaultTimeoutS: config.defaultTimeoutS,
    });

    const nativeTools =
      config.apiKey.length > 0
        ? new NativeToolsService({
            apiKey: config.apiKey,
            baseUrl: config.baseUrl,
            workspaceDir,
            sessionDir,
            sessionId,
            brSp,
            ...(serviceTier !== undefined ? { serviceTier } : {}),
            flexFallback: config.flexFallback,
            flexMaxRetries: config.flexMaxRetries,
          })
        : undefined;

    return new AgentSession({
      config: effectiveConfig,
      workspaceDir,
      sessionId,
      client,
      hand,
      interactive: false,
      maxSteps,
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      ...(nativeTools !== undefined ? { nativeTools } : {}),
      brSp,
    });
  };
}

function outcomeFrom(
  cell: { task: EvalTask; arm: EvalArmSpec },
  args: {
    gradeScore: number;
    gradePassed: boolean;
    checks: EvalTaskOutcome['checks'];
    totals: MeterTotals;
    durationMs: number;
    error?: string;
  },
): EvalTaskOutcome {
  const { task, arm } = cell;
  return {
    taskId: task.id,
    suite: task.suite,
    title: task.title,
    armId: arm.id,
    model: arm.model,
    profile: arm.profile,
    effort: arm.effort,
    serviceTier: arm.serviceTier,
    passed: args.gradePassed,
    score: args.gradeScore,
    checks: args.checks,
    turns: args.totals.turns,
    inputTokens: args.totals.inputTokens,
    cachedTokens: args.totals.cachedTokens,
    outputTokens: args.totals.outputTokens,
    reasoningTokens: args.totals.reasoningTokens,
    cacheHitRate: args.totals.cacheHitRatio,
    costBrl: args.totals.costBrl,
    durationMs: args.durationMs,
    ...(args.error !== undefined ? { error: args.error } : {}),
  };
}

const ZERO_TOTALS: MeterTotals = {
  turns: 0,
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costBrl: 0,
  cacheHitRatio: 0,
  durationMs: 0,
  toolCostBrl: 0,
  toolCalls: 0,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Executa a matriz A/B completa: uma célula `(tarefa × braço)` por vez com
 * concorrência limitada; cada célula ganha workspace temporário isolado,
 * sessão com perfil fixado do braço, correção determinística e cleanup.
 */
export async function runEvalMatrix(options: EvalRunnerOptions): Promise<EvalRunnerResult> {
  const tasks =
    options.tasks ??
    getEvalTasks({
      ...(options.suite !== undefined && options.suite !== 'all' ? { suite: options.suite } : {}),
      ...(options.taskIds !== undefined ? { taskIds: options.taskIds } : {}),
      ...(options.offlineOnly === true ? { offlineOnly: true } : {}),
    });
  const arms = resolveEvalArms(options);
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const runId = options.runId ?? generateRunId();
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const outputDir = options.outputDir ?? path.join(workspaceRoot, '.ninho', 'evals', runId);
  const onProgress = options.onProgress;
  const factory = options.sessionFactory ?? createDefaultSessionFactory();
  const defaultMaxSteps = options.maxSteps ?? 18;

  // Ordem canônica determinística: braços externos, tarefas internas.
  const cells = arms.flatMap((arm) => tasks.map((task) => ({ arm, task })));
  const total = cells.length;

  if (options.dryRun === true) {
    onProgress?.({ type: 'dry_run', runId, totalRuns: total });
    return { runId, outputDir, report: undefined, outcomes: [], plannedRuns: total };
  }

  let completed = 0;
  const outcomes = await mapPool(cells, concurrency, async (cell, index) => {
    const { task, arm } = cell;
    const maxSteps = task.maxSteps ?? defaultMaxSteps;
    const startedAt = Date.now();
    let workspaceDir: string | undefined;
    onProgress?.({ type: 'cell_start', runId, taskId: task.id, armId: arm.id, index, total });
    try {
      workspaceDir = await mkdtemp(path.join(tmpdir(), `ninho-eval-${task.id}-${arm.id}-`));
      await task.setup(workspaceDir);
      const session = await factory({
        task,
        arm,
        workspaceDir,
        config: armConfig(options.baseConfig, arm),
        maxSteps,
      });
      let finalText = '';
      let turnError: string | undefined;
      try {
        const turn = await session.runTurn(task.prompt);
        finalText = turn.finalText;
      } catch (error) {
        // A célula falhou, mas o resto da matriz continua (resiliência).
        turnError = errorMessage(error);
      } finally {
        await session.dispose();
      }
      if (turnError !== undefined) {
        const outcome = outcomeFrom(cell, {
          gradeScore: 0,
          gradePassed: false,
          checks: [],
          totals: session.meter.totals,
          durationMs: Date.now() - startedAt,
          error: turnError,
        });
        completed += 1;
        onProgress?.({ type: 'cell_end', runId, taskId: task.id, armId: arm.id, index, total, outcome });
        return outcome;
      }
      const grade = await task.grade({ workspaceDir, finalText });
      const outcome = outcomeFrom(cell, {
        gradeScore: grade.score,
        gradePassed: grade.passed,
        checks: grade.checks,
        totals: session.meter.totals,
        durationMs: Date.now() - startedAt,
      });
      completed += 1;
      onProgress?.({ type: 'cell_end', runId, taskId: task.id, armId: arm.id, index, total, outcome });
      return outcome;
    } catch (error) {
      // Erros de setup/criação de sessão/correção: célula com erro, matriz segue.
      const outcome = outcomeFrom(cell, {
        gradeScore: 0,
        gradePassed: false,
        checks: [],
        totals: ZERO_TOTALS,
        durationMs: Date.now() - startedAt,
        error: errorMessage(error),
      });
      completed += 1;
      onProgress?.({ type: 'cell_end', runId, taskId: task.id, armId: arm.id, index, total, outcome });
      return outcome;
    } finally {
      if (workspaceDir !== undefined && options.keepWorkspaces !== true) {
        await rm(workspaceDir, { recursive: true, force: true });
      }
    }
  });

  // Ordenação determinística independente da ordem de conclusão do pool.
  const order = new Map(cells.map((cell, index) => [`${cell.arm.id}\u0000${cell.task.id}`, index]));
  const sorted = [...outcomes].sort(
    (a, b) => (order.get(`${a.armId}\u0000${a.taskId}`) ?? 0) - (order.get(`${b.armId}\u0000${b.taskId}`) ?? 0),
  );

  const serviceTier: ServiceTier = options.serviceTier ?? arms[0]?.serviceTier ?? 'standard';
  const report = aggregateEvalReport({
    runId,
    serviceTier,
    ...(options.brSp !== undefined ? { brSp: options.brSp } : {}),
    arms,
    outcomes: sorted,
  });
  const written = writeEvalReportFiles(report, outputDir);
  const totalCostBrl = report.metadata.totalCostBrl;
  onProgress?.({ type: 'run_complete', runId, totalRuns: report.metadata.totalRuns, totalCostBrl });

  return {
    runId,
    outputDir,
    report,
    outcomes: sorted,
    plannedRuns: total,
    jsonPath: written.jsonPath,
    markdownPath: written.markdownPath,
  };
}

// ---------------------------------------------------------------------------
// Exportação JSONL para a Batch API (desconto de -50%)
// ---------------------------------------------------------------------------

export interface ExportEvalBatchJsonlArgs {
  tasks: readonly EvalTask[];
  arms: readonly EvalArmSpec[];
  outPath: string;
  /** Raiz dos caminhos interpolados nas instructions dos perfis (padrão: cwd). */
  workspaceDir?: string;
  /** Limita `max_output_tokens` (omitido = sem limite explícito; invariantes OK). */
  maxOutputTokens?: number;
}

/**
 * Monta as requisições Batch da matriz `(tarefas × braços)` usando as
 * instructions e tools REAIS de cada perfil (`freehandProfile` /
 * `buildGuidedInstructions` + `guidedTools`), com o esforço do braço e a
 * variante `-br-sp` quando ativa. `service_tier` nunca vai: o desconto de
 * -50% é intrínseco ao Batch.
 */
export function buildEvalBatchRequests(args: ExportEvalBatchJsonlArgs): BatchRequestInput[] {
  const workspaceDir = args.workspaceDir ?? process.cwd();
  const requests: BatchRequestInput[] = [];
  for (const arm of args.arms) {
    const sessionDir = path.join(workspaceDir, '.ninho', 'sessions', `batch-${arm.id}`);
    const instructions =
      arm.profile === 'guided'
        ? buildGuidedInstructions({
            workspaceDir,
            platform: 'windows',
            transcriptPath: path.join(sessionDir, 'transcript.json'),
            enableNativeTools: true,
          })
        : freehandProfile(sessionDir).instructions;
    const tools = arm.profile === 'guided' ? guidedTools() : freehandTools();
    for (const task of args.tasks) {
      requests.push({
        customId: `${arm.id}:${task.id}`,
        model: resolveEffectiveModel(arm.model, arm.brSp === true),
        instructions,
        prompt: task.prompt,
        tools,
        reasoning: { effort: arm.effort },
        ...(args.maxOutputTokens !== undefined ? { maxOutputTokens: args.maxOutputTokens } : {}),
      });
    }
  }
  return requests;
}

/** Exporta o JSONL Batch da matriz (uma linha por célula `braço:tarefa`). */
export function exportEvalBatchJsonl(args: ExportEvalBatchJsonlArgs): {
  outPath: string;
  lineCount: number;
  estimatedBatchSavingsPct: 50;
} {
  return exportBatchJsonl({ requests: buildEvalBatchRequests(args), outPath: args.outPath });
}
