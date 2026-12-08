/**
 * Testes OFFLINE do runner A/B de evals (Fase 5): matriz (tarefa × braço) com
 * `sessionFactory` mockado, isolamento/cleanup de workspaces temporários,
 * `autoProfile: false` estrito por braço, concorrência limitada, resiliência
 * a erros, relatórios gravados e exportação JSONL Batch. Nenhuma rede.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  exportEvalBatchJsonl,
  resolveEvalArms,
  runEvalMatrix,
  type EvalSession,
  type EvalSessionFactoryArgs,
} from '../../src/evals/runner.ts';
import { DEFAULT_CALIBRATION_ARMS } from '../../src/evals/report.ts';
import { getEvalTasks } from '../../src/evals/suites/index.ts';
import { parseBatchJsonl } from '../../src/evals/batch.ts';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import type { NinhoConfig } from '../../src/config.ts';
import type { MeterTotals } from '../../src/session/meter.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ninho-eval-runner-'));
  dirs.push(dir);
  return dir;
}

// Tarefas reais das suítes (setup escreve fixtures; grade é 100% offline).
const CODING_TASK = getEvalTasks({ taskIds: ['coding-04'] })[0]; // implementar CPF/CNPJ
const DOCS_TASKS = getEvalTasks({ taskIds: ['docs-01', 'docs-02'] });
const SAMPLE_TASKS = [CODING_TASK, ...DOCS_TASKS].filter((t) => t !== undefined);

function fakeTotals(seed: number): MeterTotals {
  return {
    turns: 3 + seed,
    inputTokens: 1000 + seed * 10,
    cachedTokens: 500 + seed * 5,
    outputTokens: 200 + seed,
    reasoningTokens: 150 + seed,
    costBrl: 0.01 + seed / 1000,
    cacheHitRatio: 0.5 + seed / 100,
    durationMs: 1000 + seed * 100,
    toolCostBrl: 0,
    toolCalls: 0,
    toolInputTokens: 0,
    toolCachedTokens: 0,
    toolOutputTokens: 0,
  };
}

interface RecordedCall {
  armId: string;
  taskId: string;
  workspaceDir: string;
  config: NinhoConfig;
  maxSteps: number;
}

interface MockHarness {
  calls: RecordedCall[];
  workspaces: Set<string>;
  maxInFlight: number;
  /** ids de célula (braço:tarefa) cujo runTurn lança erro. */
  failTurns: Set<string>;
  /** ids de braço cuja criação de sessão lança erro. */
  failCreate: Set<string>;
  sessionFactory: (args: EvalSessionFactoryArgs) => Promise<EvalSession>;
}

function makeMockHarness(options: {
  concurrencyTracker?: boolean;
  failTurns?: readonly string[];
  failCreate?: readonly string[];
} = {}): MockHarness {
  const harness: MockHarness = {
    calls: [],
    workspaces: new Set(),
    maxInFlight: 0,
    failTurns: new Set(options.failTurns ?? []),
    failCreate: new Set(options.failCreate ?? []),
    sessionFactory: async () => {
      throw new Error('não deveria ser chamado direto');
    },
  };
  let inFlight = 0;
  harness.sessionFactory = async (args: EvalSessionFactoryArgs): Promise<EvalSession> => {
    inFlight += 1;
    harness.maxInFlight = Math.max(harness.maxInFlight, inFlight);
    const cell = `${args.arm.id}:${args.task.id}`;
    try {
      if (harness.failCreate.has(args.arm.id)) {
        throw new Error(`falha de criação simulada (${args.arm.id})`);
      }
      harness.calls.push({
        armId: args.arm.id,
        taskId: args.task.id,
        workspaceDir: args.workspaceDir,
        config: args.config,
        maxSteps: args.maxSteps,
      });
      harness.workspaces.add(args.workspaceDir);
      const armIndex = DEFAULT_CALIBRATION_ARMS.findIndex((a) => a.id === args.arm.id);
      const totals = fakeTotals(Math.max(0, armIndex));
      return {
        runTurn: async () => {
          if (harness.failTurns.has(cell)) {
            throw new Error(`falha de turno simulada (${cell})`);
          }
          return { finalText: 'tarefa concluída pelo mock' };
        },
        meter: { totals },
        dispose: async () => {
          inFlight -= 1;
        },
      };
    } catch (error) {
      inFlight -= 1;
      throw error;
    }
  };
  return harness;
}

function baseOptions(): { baseConfig: NinhoConfig } {
  return { baseConfig: { ...DEFAULT_CONFIG, apiKey: 'teste-offline' } };
}

// -- Matriz completa com mock -------------------------------------------------

describe('runEvalMatrix (sessionFactory mockado)', () => {
  test('executa 4 braços × 3 tarefas com perfil estrito, workspaces limpos e relatórios', async () => {
    const harness = makeMockHarness();
    const outputDir = path.join(tempDir(), 'relatorio');
    const result = await runEvalMatrix({
      ...baseOptions(),
      tasks: SAMPLE_TASKS,
      concurrency: 4,
      outputDir,
      runId: 'run-teste-ab',
      sessionFactory: harness.sessionFactory,
    });

    // 12 células, todas concluídas (grade offline reprova, mas sem erro).
    expect(result.plannedRuns).toBe(12);
    expect(result.outcomes).toHaveLength(12);
    expect(result.outcomes.every((o) => o.error === undefined)).toBe(true);
    expect(result.outcomes.every((o) => o.passed === false)).toBe(true); // mock não conserta os fixtures
    expect(result.outcomes.every((o) => o.turns > 0)).toBe(true);

    // Ordenação determinística: braços na ordem canônica, tarefas dentro do braço.
    const expected = DEFAULT_CALIBRATION_ARMS.flatMap((arm) => SAMPLE_TASKS.map((task) => `${arm.id}:${task?.id}`));
    expect(result.outcomes.map((o) => `${o.armId}:${o.taskId}`)).toEqual(expected);

    // autoProfile: false + perfil EXATO do braço (Crutch-to-Cage A/B estrito).
    for (const call of harness.calls) {
      expect(call.config.autoProfile).toBe(false);
      const arm = DEFAULT_CALIBRATION_ARMS.find((a) => a.id === call.armId);
      if (arm === undefined) throw new Error(`braço inesperado: ${call.armId}`);
      expect(call.config.profile).toBe(arm.profile);
      expect(call.config.trust).toBe('full');
      expect(call.config.model).toBe(arm.model);
      expect(call.config.reasoningEffort).toBe(arm.effort);
    }
    const profilesPorBraço = new Map(harness.calls.map((c) => [c.armId, c.config.profile]));
    expect(profilesPorBraço.get('s5-freehand')).toBe('freehand');
    expect(profilesPorBraço.get('s5-guided')).toBe('guided');
    expect(profilesPorBraço.get('s5-nano-freehand')).toBe('freehand');
    expect(profilesPorBraço.get('s5-nano-guided')).toBe('guided');

    // Workspaces isolados: todos distintos, no tmpdir, e REMOVIDOS no fim.
    expect(harness.workspaces.size).toBe(12);
    for (const workspace of harness.workspaces) {
      expect(path.dirname(workspace)).toBe(tmpdir());
      expect(existsSync(workspace)).toBe(false);
    }

    // Relatórios gravados.
    expect(result.jsonPath).toBe(path.join(outputDir, 'report.json'));
    expect(result.markdownPath).toBe(path.join(outputDir, 'report.md'));
    if (result.jsonPath === undefined || result.markdownPath === undefined) throw new Error('caminhos de relatório ausentes');
    expect(existsSync(result.jsonPath)).toBe(true);
    expect(existsSync(result.markdownPath)).toBe(true);
    const report = JSON.parse(readFileSync(result.jsonPath, 'utf8')) as {
      runId: string;
      arms: Array<{ armId: string; totalTasks: number }>;
      recommendations: Array<{ family: string }>;
      metadata: { totalRuns: number };
    };
    expect(report.runId).toBe('run-teste-ab');
    expect(report.metadata.totalRuns).toBe(12);
    expect(report.arms).toHaveLength(4);
    expect(report.arms.every((a) => a.totalTasks === 3)).toBe(true);
    expect(report.recommendations.map((r) => r.family).sort()).toEqual(['S5', 'S5-nano']);
  });

  test('concorrência limitada é respeitada (nunca excede o limite)', async () => {
    const harness = makeMockHarness({ concurrencyTracker: true });
    await runEvalMatrix({
      ...baseOptions(),
      tasks: DOCS_TASKS,
      concurrency: 2,
      outputDir: path.join(tempDir(), 'conc'),
      sessionFactory: harness.sessionFactory,
    });
    expect(harness.maxInFlight).toBeLessThanOrEqual(2);
    expect(harness.calls).toHaveLength(8); // 4 braços × 2 tarefas
  });

  test('resiliência: falha de runTurn registra erro na célula sem abortar a matriz', async () => {
    const harness = makeMockHarness({ failTurns: ['s5-guided:docs-01'] });
    const result = await runEvalMatrix({
      ...baseOptions(),
      tasks: DOCS_TASKS,
      outputDir: path.join(tempDir(), 'resiliencia'),
      sessionFactory: harness.sessionFactory,
    });
    expect(result.outcomes).toHaveLength(8);
    const failed = result.outcomes.find((o) => o.armId === 's5-guided' && o.taskId === 'docs-01');
    expect(failed?.error).toContain('falha de turno simulada');
    expect(failed?.turns).toBeGreaterThan(0); // telemetria do turno preservada
    expect(failed?.passed).toBe(false);
    // Todas as outras células saíram sem erro.
    expect(result.outcomes.filter((o) => o.error !== undefined)).toHaveLength(1);
    expect(result.report?.arms.every((a) => a.totalTasks === 2)).toBe(true);
  });

  test('resiliência: falha de criação de sessão zera a célula e a matriz continua', async () => {
    const harness = makeMockHarness({ failCreate: ['s5-nano-freehand'] });
    const result = await runEvalMatrix({
      ...baseOptions(),
      tasks: DOCS_TASKS,
      outputDir: path.join(tempDir(), 'falha-criacao'),
      sessionFactory: harness.sessionFactory,
    });
    const failed = result.outcomes.filter((o) => o.armId === 's5-nano-freehand');
    expect(failed).toHaveLength(2);
    expect(failed.every((o) => o.error?.includes('falha de criação simulada'))).toBe(true);
    expect(failed.every((o) => o.turns === 0 && o.costBrl === 0)).toBe(true);
    expect(result.outcomes.filter((o) => o.armId !== 's5-nano-freehand' && o.error === undefined)).toHaveLength(6);
    expect(result.markdownPath !== undefined && existsSync(result.markdownPath)).toBe(true);
  });

  test('keepWorkspaces: true preserva os workspaces temporários', async () => {
    const harness = makeMockHarness();
    try {
      const result = await runEvalMatrix({
        ...baseOptions(),
        tasks: DOCS_TASKS,
        keepWorkspaces: true,
        outputDir: path.join(tempDir(), 'keep'),
        sessionFactory: harness.sessionFactory,
      });
      for (const workspace of harness.workspaces) {
        expect(existsSync(workspace)).toBe(true);
        expect(statSync(workspace).isDirectory()).toBe(true);
      }
      expect(result.outcomes).toHaveLength(8);
    } finally {
      for (const workspace of harness.workspaces) rmSync(workspace, { recursive: true, force: true });
    }
  });

  test('dryRun: enumera as células sem criar sessões, workspaces ou relatórios', async () => {
    const harness = makeMockHarness();
    const outputDir = path.join(tempDir(), 'dry');
    const result = await runEvalMatrix({
      ...baseOptions(),
      tasks: SAMPLE_TASKS,
      outputDir,
      dryRun: true,
      sessionFactory: harness.sessionFactory,
    });
    expect(result.plannedRuns).toBe(12);
    expect(result.report).toBeUndefined();
    expect(result.outcomes).toHaveLength(0);
    expect(harness.calls).toHaveLength(0);
    expect(harness.workspaces.size).toBe(0);
    expect(existsSync(outputDir)).toBe(false);
  });

  test('resolveEvalArms aplica overrides de tier/br-sp/effort sem mutar os braços base', () => {
    const arms = resolveEvalArms({ serviceTier: 'flex', brSp: true, effort: 'low' });
    expect(arms).toHaveLength(4);
    expect(arms.every((a) => a.serviceTier === 'flex' && a.brSp === true && a.effort === 'low')).toBe(true);
    expect(DEFAULT_CALIBRATION_ARMS.every((a) => a.serviceTier === 'standard' && a.brSp === undefined)).toBe(true);
  });

  test('suite/taskIds/offlineOnly via seleção canônica (sem tasks explícitas)', async () => {
    const harness = makeMockHarness();
    const result = await runEvalMatrix({
      ...baseOptions(),
      suite: 'brasil',
      offlineOnly: true,
      arms: [DEFAULT_CALIBRATION_ARMS[0]!],
      outputDir: path.join(tempDir(), 'selecao'),
      sessionFactory: harness.sessionFactory,
    });
    // brasil: 3 tarefas offline (brasil-04/05 exigem rede).
    expect(result.outcomes).toHaveLength(3);
    expect(result.outcomes.every((o) => o.suite === 'brasil')).toBe(true);
    expect(result.outcomes.every((o) => o.armId === 's5-freehand')).toBe(true);
  });
});

// -- Exportação JSONL Batch ---------------------------------------------------

describe('exportEvalBatchJsonl', () => {
  test('gera JSONL Batch válido com instructions/tools reais por perfil', () => {
    const outPath = path.join(tempDir(), 'lote.jsonl');
    const arms = DEFAULT_CALIBRATION_ARMS.filter((a) => a.id === 's5-freehand' || a.id === 's5-nano-guided');
    const result = exportEvalBatchJsonl({ tasks: DOCS_TASKS, arms, outPath, workspaceDir: 'C:/ws-eval' });

    expect(result.lineCount).toBe(4); // 2 braços × 2 tarefas
    expect(result.estimatedBatchSavingsPct).toBe(50);
    expect(existsSync(outPath)).toBe(true);

    const records = parseBatchJsonl(readFileSync(outPath, 'utf8'));
    expect(records).toHaveLength(4);
    const porId = new Map(records.map((r) => [r.customId, r]));

    const freehand = porId.get('s5-freehand:docs-01');
    expect(freehand).toBeDefined();
    expect(freehand?.method).toBe('POST');
    expect(freehand?.url).toBe('/v1/responses');
    const freehandBody = freehand?.body as Record<string, unknown>;
    expect(freehandBody['store']).toBe(false);
    expect(freehandBody['temperature']).toBeUndefined(); // S5 ignora; nunca enviar
    expect(freehandBody['service_tier']).toBeUndefined(); // desconto do Batch é intrínseco
    const freehandTools = freehandBody['tools'] as Array<{ name: string }>;
    expect(freehandTools).toHaveLength(1); // freehand: única tool `shell`
    expect(freehandTools[0]?.name).toBe('shell');
    const freehandInstructions = freehandBody['instructions'] as string;
    expect(freehandInstructions).toContain('exatamente uma ferramenta');
    // Prefixo 100% estático: nunca interpola workspaceDir nas instructions.
    expect(freehandInstructions).not.toContain('C:/ws-eval');

    const guided = porId.get('s5-nano-guided:docs-02');
    expect(guided).toBeDefined();
    const guidedBody = guided?.body as Record<string, unknown>;
    expect(guidedBody['store']).toBe(false);
    const guidedToolsOut = guidedBody['tools'] as Array<{ name: string }>;
    const names = guidedToolsOut.map((t) => t.name);
    expect(names).toEqual([...names].sort()); // ordem determinística (prefixo estável)
    expect(names).toEqual(['edit_file', 'read_file', 'search_files', 'shell']);
    const guidedReasoning = guidedBody['reasoning'] as { effort?: string };
    expect(guidedReasoning['effort']).toBe('medium');
    expect((guidedBody['instructions'] as string)).toContain('edit_file');

    // custom_ids únicos e cobertura completa da matriz.
    expect(new Set(records.map((r) => r.customId)).size).toBe(4);
    expect(porId.has('s5-freehand:docs-02')).toBe(true);
    expect(porId.has('s5-nano-guided:docs-01')).toBe(true);
  });

  test('determinismo: mesma entrada → bytes idênticos no JSONL', () => {
    const a = path.join(tempDir(), 'a.jsonl');
    const b = path.join(tempDir(), 'b.jsonl');
    const arms = DEFAULT_CALIBRATION_ARMS.filter((arm) => arm.id === 's5-guided');
    exportEvalBatchJsonl({ tasks: DOCS_TASKS, arms, outPath: a, workspaceDir: 'C:/ws' });
    exportEvalBatchJsonl({ tasks: DOCS_TASKS, arms, outPath: b, workspaceDir: 'C:/ws' });
    expect(readFileSync(a, 'utf8')).toBe(readFileSync(b, 'utf8'));
  });
});
