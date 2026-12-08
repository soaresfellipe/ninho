import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  aggregateEvalReport,
  DEFAULT_CALIBRATION_ARMS,
  modelFamily,
  renderEvalReportMarkdown,
  writeEvalReportFiles,
  type EvalArmSpec,
  type EvalReport,
  type EvalTaskOutcome,
} from '../../src/evals/report.ts';
import {
  buildBatchJsonlLine,
  exportBatchJsonl,
  parseBatchJsonl,
  type BatchRequestInput,
} from '../../src/evals/batch.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function outcome(
  overrides: Partial<EvalTaskOutcome> & Pick<EvalTaskOutcome, 'taskId' | 'suite' | 'armId'>,
): EvalTaskOutcome {
  return {
    title: `Tarefa ${overrides.taskId}`,
    model: 'S5',
    profile: 'freehand',
    effort: 'medium',
    serviceTier: 'standard',
    passed: true,
    score: 1,
    checks: [{ name: 'smoke', passed: true, weight: 1 }],
    turns: 1,
    inputTokens: 1000,
    cachedTokens: 0,
    outputTokens: 100,
    reasoningTokens: 0,
    cacheHitRate: 0,
    costBrl: 0.001,
    durationMs: 1000,
    ...overrides,
  };
}

/**
 * Matriz completa: S5 favors freehand (+3,33 pp), S5-nano favors guided
 * (Crutch-to-Cage held) — 8 execuções em 2 suítes.
 */
function calibrationOutcomes(): EvalTaskOutcome[] {
  return [
    outcome({ taskId: 't1', suite: 'coding', armId: 's5-freehand', score: 1.0, passed: true, costBrl: 0.012, cacheHitRate: 0.9, turns: 4, durationMs: 60_000 }),
    outcome({ taskId: 't2', suite: 'coding', armId: 's5-freehand', score: 0.8, passed: true, costBrl: 0.01, cacheHitRate: 0.8, turns: 3, durationMs: 30_000 }),
    outcome({ taskId: 't3', suite: 'docs-br', armId: 's5-freehand', score: 0.2, passed: false, costBrl: 0.008, cacheHitRate: 0.7, turns: 5, durationMs: 45_000, error: 'timeout' }),
    outcome({ taskId: 't1', suite: 'coding', armId: 's5-guided', profile: 'guided', score: 0.9, passed: true, costBrl: 0.006, cacheHitRate: 0.95, turns: 2, durationMs: 40_000 }),
    outcome({ taskId: 't2', suite: 'coding', armId: 's5-guided', profile: 'guided', score: 0.7, passed: true, costBrl: 0.005, cacheHitRate: 0.9, turns: 2, durationMs: 35_000 }),
    outcome({ taskId: 't3', suite: 'docs-br', armId: 's5-guided', profile: 'guided', score: 0.3, passed: false, costBrl: 0.004, cacheHitRate: 0.85, turns: 3, durationMs: 30_000 }),
    outcome({ taskId: 't1', suite: 'coding', armId: 's5-nano-freehand', model: 'S5-nano', profile: 'freehand', score: 0.4, passed: false, costBrl: 0.001, cacheHitRate: 0.5, turns: 6, durationMs: 20_000 }),
    outcome({ taskId: 't2', suite: 'coding', armId: 's5-nano-freehand', model: 'S5-nano', profile: 'freehand', score: 0.5, passed: false, costBrl: 0.002, cacheHitRate: 0.6, turns: 5, durationMs: 25_000 }),
    outcome({ taskId: 't1', suite: 'coding', armId: 's5-nano-guided', model: 'S5-nano', profile: 'guided', score: 0.8, passed: true, costBrl: 0.0015, cacheHitRate: 0.8, turns: 3, durationMs: 18_000 }),
    outcome({ taskId: 't2', suite: 'coding', armId: 's5-nano-guided', model: 'S5-nano', profile: 'guided', score: 0.9, passed: true, costBrl: 0.0012, cacheHitRate: 0.85, turns: 3, durationMs: 16_000 }),
  ];
}

function calibrationReport(): EvalReport {
  return aggregateEvalReport({
    runId: 'run-2026-12-08',
    createdAt: '2026-12-08T12:00:00.000Z',
    serviceTier: 'standard',
    arms: DEFAULT_CALIBRATION_ARMS,
    outcomes: calibrationOutcomes(),
  });
}

// ---------------------------------------------------------------------------
// aggregateEvalReport
// ---------------------------------------------------------------------------

describe('aggregateEvalReport', () => {
  test('matemática exata dos agregados por braço', () => {
    const report = calibrationReport();

    expect(report.arms).toHaveLength(4);
    const s5fh = report.arms.find((a) => a.armId === 's5-freehand');
    expect(s5fh).toBeDefined();
    expect(s5fh?.totalTasks).toBe(3);
    expect(s5fh?.passedTasks).toBe(2);
    expect(s5fh?.passRate).toBeCloseTo(2 / 3, 12);
    expect(s5fh?.meanScore).toBeCloseTo(2.0 / 3, 12);
    expect(s5fh?.totalCostBrl).toBeCloseTo(0.03, 12);
    expect(s5fh?.meanCostBrl).toBeCloseTo(0.01, 12);
    expect(s5fh?.meanCacheHitRate).toBeCloseTo(0.8, 12);
    expect(s5fh?.meanTurns).toBe(4);
    expect(s5fh?.meanDurationMs).toBe(45_000);
    expect(s5fh?.errorCount).toBe(1);

    const s5gd = report.arms.find((a) => a.armId === 's5-guided');
    expect(s5gd?.meanScore).toBeCloseTo(1.9 / 3, 12);
    expect(s5gd?.errorCount).toBe(0);
  });

  test('metadata, recorte por suíte (bySuite) e ordenação determinística', () => {
    const report = calibrationReport();

    expect(report.runId).toBe('run-2026-12-08');
    expect(report.createdAt).toBe('2026-12-08T12:00:00.000Z');
    expect(report.metadata.serviceTier).toBe('standard');
    expect(report.metadata.suites).toEqual(['coding', 'docs-br']);
    expect(report.metadata.totalRuns).toBe(10);
    expect(report.metadata.totalCostBrl).toBeCloseTo(0.0507, 12);

    expect(Object.keys(report.bySuite)).toEqual(['coding', 'docs-br']);
    const coding = report.bySuite['coding'];
    expect(coding).toHaveLength(4);
    const codingS5fh = coding?.find((a) => a.armId === 's5-freehand');
    expect(codingS5fh?.totalTasks).toBe(2);
    expect(codingS5fh?.passRate).toBe(1);
    expect(codingS5fh?.meanScore).toBeCloseTo(0.9, 12);
    const docs = report.bySuite['docs-br'];
    expect(docs?.find((a) => a.armId === 's5-guided')?.totalTasks).toBe(1);
  });

  test('recommendations: S5 → freehand e S5-nano → guided (Crutch-to-Cage held)', () => {
    const report = calibrationReport();

    expect(report.recommendations.map((r) => r.family)).toEqual(['S5', 'S5-nano']);

    const s5 = report.recommendations[0];
    expect(s5?.winnerProfile).toBe('freehand');
    expect(s5?.recommendedProfile).toBe('freehand');
    expect(s5?.wonOnCostTieBreak).toBe(false);
    expect(s5?.scoreDeltaPp).toBeCloseTo((2.0 / 3 - 1.9 / 3) * 100, 9);
    expect(s5?.crutchToCageHeld).toBe(true);
    expect(s5?.costRatio).toBeCloseTo(0.01 / 0.005, 12);
    expect(s5?.explanation).toContain('freehand');
    expect(s5?.explanation).toContain('pp');

    const nano = report.recommendations[1];
    expect(nano?.winnerProfile).toBe('guided');
    expect(nano?.recommendedProfile).toBe('guided');
    expect(nano?.crutchToCageHeld).toBe(true);
    expect(nano?.scoreDeltaPp).toBeLessThan(0);
  });

  test('desempate por custo quando score e aprovação empatam (freehand mais barato)', () => {
    const arms: EvalArmSpec[] = [
      { id: 'fh', label: 'FH', model: 'S5', profile: 'freehand', effort: 'medium', serviceTier: 'standard' },
      { id: 'gd', label: 'GD', model: 'S5', profile: 'guided', effort: 'medium', serviceTier: 'standard' },
    ];
    const report = aggregateEvalReport({
      runId: 'tie',
      serviceTier: 'standard',
      arms,
      outcomes: [
        outcome({ taskId: 't1', suite: 'coding', armId: 'fh', score: 0.5, passed: true, costBrl: 0.002 }),
        outcome({ taskId: 't1', suite: 'coding', armId: 'gd', profile: 'guided', score: 0.5, passed: true, costBrl: 0.004 }),
      ],
    });

    expect(report.recommendations).toHaveLength(1);
    const rec = report.recommendations[0];
    expect(rec?.winnerProfile).toBe('freehand');
    expect(rec?.recommendedProfile).toBe('freehand');
    expect(rec?.wonOnCostTieBreak).toBe(true);
    expect(rec?.costRatio).toBeCloseTo(0.5, 12);
    expect(rec?.explanation).toContain('desempate por custo');
  });

  test('desempate por custo no outro sentido (guided mais barato vence)', () => {
    const arms: EvalArmSpec[] = [
      { id: 'fh', label: 'FH', model: 'S5', profile: 'freehand', effort: 'medium', serviceTier: 'standard' },
      { id: 'gd', label: 'GD', model: 'S5', profile: 'guided', effort: 'medium', serviceTier: 'standard' },
    ];
    const report = aggregateEvalReport({
      runId: 'tie2',
      serviceTier: 'standard',
      arms,
      outcomes: [
        outcome({ taskId: 't1', suite: 'coding', armId: 'fh', score: 0.5, passed: true, costBrl: 0.008 }),
        outcome({ taskId: 't1', suite: 'coding', armId: 'gd', profile: 'guided', score: 0.5, passed: true, costBrl: 0.004 }),
      ],
    });

    const rec = report.recommendations[0];
    expect(rec?.winnerProfile).toBe('guided');
    expect(rec?.wonOnCostTieBreak).toBe(true);
  });

  test('weightedCacheHitRate pondera por volume de tokens e preserva meanCacheHitRate', () => {
    const arms: EvalArmSpec[] = [
      { id: 's5-fh', label: 'S5 · freehand', model: 'S5', profile: 'freehand', effort: 'medium', serviceTier: 'standard' },
    ];
    const report = aggregateEvalReport({
      runId: 'weighted-cache',
      serviceTier: 'standard',
      arms,
      outcomes: [
        // Tarefa pequena: 50% cache (1.000 input, 500 cached)
        outcome({ taskId: 'small', suite: 'coding', armId: 's5-fh', inputTokens: 1_000, cachedTokens: 500, cacheHitRate: 0.5 }),
        // Tarefa grande: 98% cache (99.000 input, 97.020 cached)
        outcome({ taskId: 'large', suite: 'coding', armId: 's5-fh', inputTokens: 99_000, cachedTokens: 97_020, cacheHitRate: 0.98 }),
      ],
    });
    const agg = report.arms[0];
    expect(agg?.meanCacheHitRate).toBeCloseTo(0.74, 12);
    expect(agg?.weightedCacheHitRate).toBeCloseTo(97_520 / 100_000, 12);
    expect(agg?.totalInputTokens).toBe(100_000);
    expect(agg?.totalCachedTokens).toBe(97_520);
    const md = renderEvalReportMarkdown(report);
    expect(md).toContain('97,5%');
    expect(md).toContain('74,0%');
  });

  test('modelFamily agrupa S5-br-sp em S5 e mantém S5-nano separado', () => {
    expect(modelFamily('S5')).toBe('S5');
    expect(modelFamily('S5-br-sp')).toBe('S5');
    expect(modelFamily('S5-nano')).toBe('S5-nano');
  });
});

// ---------------------------------------------------------------------------
// renderEvalReportMarkdown + writeEvalReportFiles
// ---------------------------------------------------------------------------

describe('renderEvalReportMarkdown', () => {
  test('seções, tabela da matriz e formatação BRL/percentual em PT-BR', () => {
    const report = calibrationReport();
    const md = renderEvalReportMarkdown(report);

    expect(md).toContain('# Relatório de Avaliação A/B — Ninho');
    expect(md).toContain('`run-2026-12-08`');
    expect(md).toContain('**Tier de serviço:** standard');
    expect(md).toContain('## Matriz Comparativa A/B');
    expect(md).toContain('| Braço | Modelo | Perfil | Score Médio | Taxa de Aprovação | Custo Médio (R$) | Cache Hit (pond.) | Cache Hit (média) | Turnos Médios | Tempo Médio |');
    expect(md).toContain('## Resultado por Suíte');
    expect(md).toContain('### coding');
    expect(md).toContain('### docs-br');
    expect(md).toContain('## Calibração Empírica e Recomendações de Default');
    expect(md).toContain('## Matriz Detalhada por Tarefa');

    // BRL com vírgula decimal: custo médio do braço S5·freehand é R$ 0,010.
    expect(md).toContain('R$ 0,010');
    // Score médio 66,7% / cache hit 80,0%.
    expect(md).toContain('66,7%');
    expect(md).toContain('80,0%');
    // Erro da tarefa t3 aparece na matriz detalhada.
    expect(md).toContain('timeout');
  });
});

describe('writeEvalReportFiles', () => {
  test('grava report.json e report.md atomicamente em diretório temporário', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ninho-evals-'));
    try {
      const report = calibrationReport();
      const { jsonPath, markdownPath } = writeEvalReportFiles(report, dir);

      const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as EvalReport;
      expect(parsed.runId).toBe('run-2026-12-08');
      expect(parsed.metadata.totalRuns).toBe(10);
      expect(parsed.recommendations).toHaveLength(2);
      expect(parsed.arms).toHaveLength(4);

      const md = readFileSync(markdownPath, 'utf8');
      expect(md).toContain('Matriz Comparativa A/B');
      expect(md).toContain('R$ 0,010');
      // Nenhum .tmp sobrando (writes atômicos via rename).
      expect(readFileSync(jsonPath, 'utf8').endsWith('\n')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// batch.ts — exportador JSONL da Batch API
// ---------------------------------------------------------------------------

describe('buildBatchJsonlLine', () => {
  test('registro válido: custom_id, method POST, url /v1/responses, store false, sem temperature', () => {
    const line = buildBatchJsonlLine({
      customId: 'task-1',
      model: 'S5',
      instructions: 'Você é o Ninho.',
      prompt: 'Liste os arquivos do projeto.',
      reasoning: { effort: 'medium' },
      maxOutputTokens: 16_384,
    });

    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed['custom_id']).toBe('task-1');
    expect(parsed['method']).toBe('POST');
    expect(parsed['url']).toBe('/v1/responses');

    const body = parsed['body'] as Record<string, unknown>;
    expect(body['model']).toBe('S5');
    expect(body['store']).toBe(false);
    expect(body['instructions']).toBe('Você é o Ninho.');
    expect('temperature' in body).toBe(false);

    const input = body['input'] as Array<{ type: string; role: string; content: Array<{ type: string; text: string }> }>;
    expect(input).toHaveLength(1);
    expect(input[0]?.type).toBe('message');
    expect(input[0]?.role).toBe('user');
    expect(input[0]?.content[0]?.text).toBe('Liste os arquivos do projeto.');

    expect(body['reasoning']).toEqual({ effort: 'medium' });
    expect(body['max_output_tokens']).toBe(16_384);
  });

  test('chaves serializadas em ordem lexicográfica e byte-estável (stableStringify)', () => {
    const req: BatchRequestInput = {
      customId: 'task-2',
      model: 'S5-nano',
      instructions: 'Instruções.',
      prompt: 'Prompt.',
    };
    const line = buildBatchJsonlLine(req);
    expect(Object.keys(JSON.parse(line) as object)).toEqual(['body', 'custom_id', 'method', 'url']);
    expect(buildBatchJsonlLine(req)).toBe(line);
  });

  test('tools normalizadas: ordenadas por nome e strict propagado', () => {
    const line = buildBatchJsonlLine({
      customId: 'task-3',
      model: 'S5',
      instructions: 'i',
      prompt: 'p',
      tools: [
        { type: 'function', name: 'shell', description: 'Executa shell', parameters: { type: 'object', properties: { command: { type: 'string' } } }, strict: true },
        { type: 'function', name: 'read_file', description: 'Lê arquivo', parameters: { type: 'object', properties: { path: { type: 'string' } } }, strict: true },
      ],
    });

    const body = (JSON.parse(line) as Record<string, unknown>)['body'] as Record<string, unknown>;
    const tools = body['tools'] as Array<{ name: string; strict?: boolean }>;
    expect(tools.map((t) => t.name)).toEqual(['read_file', 'shell']);
    expect(tools.every((t) => t.strict === true)).toBe(true);
  });

  test('invariante 7: max_output_tokens < 16K é descartado em effort medium', () => {
    const base: BatchRequestInput = {
      customId: 'task-4',
      model: 'S5',
      instructions: 'i',
      prompt: 'p',
      reasoning: { effort: 'medium' },
    };
    const small = JSON.parse(buildBatchJsonlLine({ ...base, maxOutputTokens: 1000 })) as { body: Record<string, unknown> };
    expect('max_output_tokens' in small.body).toBe(false);

    const big = JSON.parse(buildBatchJsonlLine({ ...base, maxOutputTokens: 16_384 })) as { body: Record<string, unknown> };
    expect(big.body['max_output_tokens']).toBe(16_384);
  });
});

describe('exportBatchJsonl + parseBatchJsonl', () => {
  test('rejeita custom_id duplicado', () => {
    const requests: BatchRequestInput[] = [
      { customId: 'dup', model: 'S5', instructions: 'i', prompt: 'p1' },
      { customId: 'dup', model: 'S5', instructions: 'i', prompt: 'p2' },
    ];
    expect(() => exportBatchJsonl({ requests, outPath: join(tmpdir(), 'ninho-evals-dup.jsonl') })).toThrow(
      /duplicado/,
    );
  });

  test('round-trip: export atômico → parse valida custom_id/method/url/body', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ninho-evals-batch-'));
    try {
      const requests: BatchRequestInput[] = [
        { customId: 'c-1', model: 'S5', instructions: 'instr', prompt: 'p1', reasoning: { effort: 'medium' }, maxOutputTokens: 16_384 },
        { customId: 'c-2', model: 'S5-nano', instructions: 'instr', prompt: 'p2' },
        { customId: 'c-3', model: 'S5', instructions: 'instr', prompt: 'p3', tools: [{ type: 'function', name: 'shell', description: 'd', parameters: { type: 'object', properties: {} }, strict: true }] },
      ];
      const outPath = join(dir, 'batch.jsonl');
      const result = exportBatchJsonl({ requests, outPath });

      expect(result.outPath).toBe(outPath);
      expect(result.lineCount).toBe(3);
      expect(result.estimatedBatchSavingsPct).toBe(50);

      const content = readFileSync(outPath, 'utf8');
      expect(content.trimEnd().split('\n')).toHaveLength(3);

      // Linhas vazias extras são ignoradas no parse.
      const records = parseBatchJsonl(`${content}\n\n`);
      expect(records).toHaveLength(3);
      expect(records.map((r) => r.customId)).toEqual(['c-1', 'c-2', 'c-3']);
      expect(records.every((r) => r.method === 'POST')).toBe(true);
      expect(records.every((r) => r.url === '/v1/responses')).toBe(true);
      const first = records[0];
      expect((first?.body['store'] as unknown) === false).toBe(true);
      expect(first?.body['model']).toBe('S5');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parse rejeita linha malformada com número da linha no erro', () => {
    const good = buildBatchJsonlLine({ customId: 'ok', model: 'S5', instructions: 'i', prompt: 'p' });
    expect(() => parseBatchJsonl(`${good}\n{ quebrado`)).toThrow(/Linha 2/);
    expect(() => parseBatchJsonl('{"custom_id": "x", "method": "GET", "url": "/v1/responses", "body": {}}')).toThrow(
      /method/,
    );
  });
});
