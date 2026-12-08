/**
 * Ninho — agregação e relatórios do harness de evals A/B (PLAN.md §5, Fase 5).
 *
 * Módulo autocontido: não conhece `suites/` nem `runner.ts`. O runner produz
 * `EvalTaskOutcome[]` por braço; este módulo agrega, decide as recomendações
 * de calibração de defaults (*Crutch-to-Cage Reversal*, PLAN.md §3.1) e
 * materializa `report.json` + `report.md` em `.ninho/evals/<runId>/`.
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatBrl } from '../session/meter.ts';
import type { HarnessProfile, MaritacaModel, ReasoningEffort, ServiceTier } from '../types.ts';

// ---------------------------------------------------------------------------
// Contratos do relatório (sem dependências circulares com `suites/`)
// ---------------------------------------------------------------------------

/** Um braço da matriz A/B (modelo × perfil × esforço × tier). */
export interface EvalArmSpec {
  id: string;
  label: string;
  model: MaritacaModel;
  profile: HarnessProfile;
  effort: ReasoningEffort;
  serviceTier: ServiceTier;
  /** Força inferência 100% nacional (variante `-br-sp`, +30% de custo). */
  brSp?: boolean;
}

/**
 * Matriz de calibração padrão (PLAN.md §5, Fase 5): `S5` × `S5-nano` contra
 * `freehand` × `guided`, todos em `effort: 'medium'`. O runner pode trocar
 * `serviceTier` para `'flex'` via `--flex` sem alterar esta matriz.
 */
export const DEFAULT_CALIBRATION_ARMS: readonly EvalArmSpec[] = [
  { id: 's5-freehand', label: 'S5 · freehand', model: 'S5', profile: 'freehand', effort: 'medium', serviceTier: 'standard' },
  { id: 's5-guided', label: 'S5 · guided', model: 'S5', profile: 'guided', effort: 'medium', serviceTier: 'standard' },
  { id: 's5-nano-freehand', label: 'S5-nano · freehand', model: 'S5-nano', profile: 'freehand', effort: 'medium', serviceTier: 'standard' },
  { id: 's5-nano-guided', label: 'S5-nano · guided', model: 'S5-nano', profile: 'guided', effort: 'medium', serviceTier: 'standard' },
] as const;

/** Verificação individual de uma tarefa (com peso para o score agregado). */
export interface EvalCheck {
  name: string;
  passed: boolean;
  weight: number;
  detail?: string;
}

/** Resultado de uma tarefa executada por um braço da matriz. */
export interface EvalTaskOutcome {
  taskId: string;
  suite: string;
  title: string;
  armId: string;
  model: MaritacaModel;
  profile: HarnessProfile;
  effort: ReasoningEffort;
  serviceTier: ServiceTier;
  passed: boolean;
  score: number;
  checks: EvalCheck[];
  turns: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** Fração 0..1 de cache hit (cachedTokens / inputTokens). */
  cacheHitRate: number;
  costBrl: number;
  durationMs: number;
  error?: string;
}

/** Agregado de um braço (total ou recortado por suíte). */
export interface EvalArmAggregate {
  armId: string;
  label: string;
  model: MaritacaModel;
  profile: HarnessProfile;
  totalTasks: number;
  passedTasks: number;
  /** Fração 0..1. */
  passRate: number;
  meanScore: number;
  totalCostBrl: number;
  meanCostBrl: number;
  /** Fração 0..1 ponderada por tokens: sum(cachedTokens) / sum(inputTokens). */
  weightedCacheHitRate: number;
  /** Fração 0..1 média aritmética por tarefa. */
  meanCacheHitRate: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  meanTurns: number;
  meanDurationMs: number;
  errorCount: number;
}

/**
 * Recomendação empírica de default para uma família de modelo, comparando
 * `freehand` vs `guided` (Crutch-to-Cage Reversal, PLAN.md §3.1).
 */
export interface EvalCalibrationRecommendation {
  /** Família de modelo (ex.: `S5`, `S5-nano`). */
  family: string;
  freehandArmId: string;
  guidedArmId: string;
  freehandMeanScore: number;
  guidedMeanScore: number;
  /** `freehand - guided` em pontos percentuais (score × 100). */
  scoreDeltaPp: number;
  freehandPassRate: number;
  guidedPassRate: number;
  /** `freehand - guided` em pontos percentuais (aprovação). */
  passRateDeltaPp: number;
  freehandMeanCostBrl: number;
  guidedMeanCostBrl: number;
  /** Custo relativo freehand/guided (> 1 = freehand mais caro). */
  costRatio: number;
  /** Braço vencedor: score; empate → aprovação; empate → custo menor. */
  winnerProfile: HarnessProfile;
  /** true quando score e aprovação empataram e o custo decidiu. */
  wonOnCostTieBreak: boolean;
  /** Default de perfil recomendado para a família. */
  recommendedProfile: HarnessProfile;
  /**
   * O vencedor empírico confirma a previsão do paper para esta família
   * (`S5` → freehand, `S5-nano` → guided)?
   */
  crutchToCageHeld: boolean;
  /** Explicação legível em PT-BR com deltas em pp e razão de custo. */
  explanation: string;
}

/** Relatório completo e reproduzível de uma execução da matriz A/B. */
export interface EvalReport {
  runId: string;
  createdAt: string;
  metadata: {
    serviceTier: ServiceTier;
    brSp?: boolean;
    suites: string[];
    totalRuns: number;
    totalCostBrl: number;
    totalDurationMs: number;
  };
  arms: EvalArmAggregate[];
  bySuite: Record<string, EvalArmAggregate[]>;
  outcomes: EvalTaskOutcome[];
  recommendations: EvalCalibrationRecommendation[];
}

// ---------------------------------------------------------------------------
// Helpers de formatação (PT-BR, determinístico — sem `toLocaleString`)
// ---------------------------------------------------------------------------

function fmtNum(value: number, decimals: number): string {
  return value.toFixed(decimals).replace('.', ',');
}

function fmtPct(fraction: number): string {
  return `${fmtNum(fraction * 100, 1)}%`;
}

function fmtRatio(value: number): string {
  if (!Number.isFinite(value)) return '∞';
  return `${fmtNum(value, 2)}×`;
}

function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${fmtNum(ms / 1000, 1)}s`;
  return `${fmtNum(ms / 60_000, 1)}m`;
}

// ---------------------------------------------------------------------------
// Agregação
// ---------------------------------------------------------------------------

const EPSILON = 1e-9;

/**
 * Família de modelo para calibração: `S5-nano` é uma família própria; os
 * demais `S5*` (incluindo `-br-sp`) agrupam em `S5`; outros modelos ficam
 * com o nome base sem sufixo `-br-sp`.
 */
export function modelFamily(model: MaritacaModel): string {
  const raw = String(model);
  const base = raw.endsWith('-br-sp') ? raw.slice(0, -'-br-sp'.length) : raw;
  if (base.startsWith('S5-nano')) return 'S5-nano';
  if (base.startsWith('S5')) return 'S5';
  return base;
}

function aggregateArm(arm: EvalArmSpec, outcomes: readonly EvalTaskOutcome[]): EvalArmAggregate {
  const total = outcomes.length;
  const passed = outcomes.filter((o) => o.passed).length;
  const sum = (pick: (o: EvalTaskOutcome) => number): number => outcomes.reduce((acc, o) => acc + pick(o), 0);
  const totalInputTokens = sum((o) => o.inputTokens);
  const totalCachedTokens = sum((o) => o.cachedTokens);
  const weightedCacheHitRate = totalInputTokens > 0 ? totalCachedTokens / totalInputTokens : 0;
  return {
    armId: arm.id,
    label: arm.label,
    model: arm.model,
    profile: arm.profile,
    totalTasks: total,
    passedTasks: passed,
    passRate: total === 0 ? 0 : passed / total,
    meanScore: total === 0 ? 0 : sum((o) => o.score) / total,
    totalCostBrl: sum((o) => o.costBrl),
    meanCostBrl: total === 0 ? 0 : sum((o) => o.costBrl) / total,
    weightedCacheHitRate,
    meanCacheHitRate: total === 0 ? 0 : sum((o) => o.cacheHitRate) / total,
    totalInputTokens,
    totalCachedTokens,
    meanTurns: total === 0 ? 0 : sum((o) => o.turns) / total,
    meanDurationMs: total === 0 ? 0 : sum((o) => o.durationMs) / total,
    errorCount: outcomes.filter((o) => o.error !== undefined).length,
  };
}

/** Previsão do paper (PLAN.md §3.1) por família: forte → freehand, compacto → guided. */
function paperPrediction(family: string): HarnessProfile {
  return family === 'S5-nano' ? 'guided' : 'freehand';
}

function buildExplanation(rec: Omit<EvalCalibrationRecommendation, 'explanation'>): string {
  const winnerMeanScore = rec.winnerProfile === 'freehand' ? rec.freehandMeanScore : rec.guidedMeanScore;
  const loserMeanScore = rec.winnerProfile === 'freehand' ? rec.guidedMeanScore : rec.freehandMeanScore;
  const decision = rec.wonOnCostTieBreak
    ? `empate técnico em score (${fmtPct(rec.freehandMeanScore)} vs ${fmtPct(rec.guidedMeanScore)}) e aprovação; venceu no desempate por custo (${fmtRatio(rec.costRatio)} do custo do adversário)`
    : `score ${fmtPct(winnerMeanScore)} vs ${fmtPct(loserMeanScore)} (${rec.scoreDeltaPp >= 0 ? '+' : ''}${fmtNum(rec.scoreDeltaPp, 1)} pp) e aprovação ${fmtPct(rec.freehandPassRate)} vs ${fmtPct(rec.guidedPassRate)} (${rec.passRateDeltaPp >= 0 ? '+' : ''}${fmtNum(rec.passRateDeltaPp, 1)} pp)`;
  const verdict = rec.crutchToCageHeld
    ? `*Crutch-to-Cage Reversal* confirmado empiricamente para ${rec.family}.`
    : `*Crutch-to-Cage Reversal* NÃO se confirmou empiricamente para ${rec.family} (previsão do paper: ${paperPrediction(rec.family)}).`;
  return (
    `${rec.family}: \`${rec.winnerProfile}\` vence \`${rec.winnerProfile === 'freehand' ? 'guided' : 'freehand'}\` por ${decision}, ` +
    `com custo médio ${formatBrl(rec.freehandMeanCostBrl)} (freehand) vs ${formatBrl(rec.guidedMeanCostBrl)} (guided), razão ${fmtRatio(rec.costRatio)}. ` +
    `Default recomendado para ${rec.family}: \`${rec.recommendedProfile}\`. ${verdict}`
  );
}

function buildRecommendations(
  arms: readonly EvalArmSpec[],
  outcomes: readonly EvalTaskOutcome[],
): EvalCalibrationRecommendation[] {
  const perFamily = new Map<string, { freehand?: EvalArmAggregate; guided?: EvalArmAggregate }>();

  for (const arm of arms) {
    const family = modelFamily(arm.model);
    const entry = perFamily.get(family) ?? {};
    const agg = aggregateArm(arm, outcomes.filter((o) => o.armId === arm.id));
    entry[arm.profile] = agg;
    perFamily.set(family, entry);
  }

  const recommendations: EvalCalibrationRecommendation[] = [];
  const families = [...perFamily.keys()].sort();

  for (const family of families) {
    const entry = perFamily.get(family);
    const freehandAgg = entry?.freehand;
    const guidedAgg = entry?.guided;
    if (freehandAgg === undefined || guidedAgg === undefined) continue;
    if (freehandAgg.totalTasks === 0 && guidedAgg.totalTasks === 0) continue;

    const freehandArmId = freehandAgg.armId;
    const guidedArmId = guidedAgg.armId;

    const scoreDeltaPp = (freehandAgg.meanScore - guidedAgg.meanScore) * 100;
    const passRateDeltaPp = (freehandAgg.passRate - guidedAgg.passRate) * 100;
    const costRatio =
      guidedAgg.meanCostBrl === 0
        ? freehandAgg.meanCostBrl === 0
          ? 1
          : Number.POSITIVE_INFINITY
        : freehandAgg.meanCostBrl / guidedAgg.meanCostBrl;

    // Vencedor: score; empate → aprovação; empate → custo menor; empate total →
    // freehand (princípio Freehand-First, PLAN.md §3.1).
    let winnerProfile: HarnessProfile;
    let wonOnCostTieBreak = false;
    if (Math.abs(freehandAgg.meanScore - guidedAgg.meanScore) > EPSILON) {
      winnerProfile = freehandAgg.meanScore > guidedAgg.meanScore ? 'freehand' : 'guided';
    } else if (Math.abs(freehandAgg.passRate - guidedAgg.passRate) > EPSILON) {
      winnerProfile = freehandAgg.passRate > guidedAgg.passRate ? 'freehand' : 'guided';
    } else if (Math.abs(freehandAgg.meanCostBrl - guidedAgg.meanCostBrl) > EPSILON) {
      winnerProfile = freehandAgg.meanCostBrl < guidedAgg.meanCostBrl ? 'freehand' : 'guided';
      wonOnCostTieBreak = true;
    } else {
      winnerProfile = 'freehand';
    }

    const base: Omit<EvalCalibrationRecommendation, 'explanation'> = {
      family,
      freehandArmId,
      guidedArmId,
      freehandMeanScore: freehandAgg.meanScore,
      guidedMeanScore: guidedAgg.meanScore,
      scoreDeltaPp,
      freehandPassRate: freehandAgg.passRate,
      guidedPassRate: guidedAgg.passRate,
      passRateDeltaPp,
      freehandMeanCostBrl: freehandAgg.meanCostBrl,
      guidedMeanCostBrl: guidedAgg.meanCostBrl,
      costRatio,
      winnerProfile,
      wonOnCostTieBreak,
      recommendedProfile: winnerProfile,
      crutchToCageHeld: winnerProfile === paperPrediction(family),
    };
    recommendations.push({ ...base, explanation: buildExplanation(base) });
  }

  return recommendations;
}

/**
 * Agrega os resultados brutos do runner no relatório completo: agregados por
 * braço (total e por suíte) + recomendações de calibração de defaults.
 */
export function aggregateEvalReport(args: {
  runId: string;
  createdAt?: string;
  serviceTier: ServiceTier;
  brSp?: boolean;
  arms: readonly EvalArmSpec[];
  outcomes: readonly EvalTaskOutcome[];
}): EvalReport {
  const arms = args.arms.map((arm) => aggregateArm(arm, args.outcomes.filter((o) => o.armId === arm.id)));
  const bySuite: Record<string, EvalArmAggregate[]> = {};
  for (const suite of [...new Set(args.outcomes.map((o) => o.suite))].sort()) {
    bySuite[suite] = args.arms.map((arm) =>
      aggregateArm(arm, args.outcomes.filter((o) => o.armId === arm.id && o.suite === suite)),
    );
  }

  const metadata: EvalReport['metadata'] = {
    serviceTier: args.serviceTier,
    suites: [...new Set(args.outcomes.map((o) => o.suite))].sort(),
    totalRuns: args.outcomes.length,
    totalCostBrl: args.outcomes.reduce((acc, o) => acc + o.costBrl, 0),
    totalDurationMs: args.outcomes.reduce((acc, o) => acc + o.durationMs, 0),
    ...(args.brSp !== undefined ? { brSp: args.brSp } : {}),
  };

  return {
    runId: args.runId,
    createdAt: args.createdAt ?? new Date().toISOString(),
    metadata,
    arms,
    bySuite,
    outcomes: [...args.outcomes],
    recommendations: buildRecommendations(args.arms, args.outcomes),
  };
}

// ---------------------------------------------------------------------------
// Renderização Markdown (PT-BR)
// ---------------------------------------------------------------------------

function renderArmTable(rows: readonly EvalArmAggregate[]): string {
  const header =
    '| Braço | Modelo | Perfil | Score Médio | Taxa de Aprovação | Custo Médio (R$) | Cache Hit (pond.) | Cache Hit (média) | Turnos Médios | Tempo Médio |';
  const separator = '|---|---|---|---|---|---|---|---|---|---|';
  const lines = rows.map(
    (r) =>
      `| ${r.label} | ${r.model} | ${r.profile} | ${fmtPct(r.meanScore)} | ${fmtPct(r.passRate)} | R$ ${formatBrl(r.meanCostBrl)} | ${fmtPct(r.weightedCacheHitRate)} | ${fmtPct(r.meanCacheHitRate)} | ${fmtNum(r.meanTurns, 1)} | ${fmtDuration(r.meanDurationMs)} |`,
  );
  return [header, separator, ...lines].join('\n');
}

/** Renderiza o relatório completo em Markdown PT-BR determinístico. */
export function renderEvalReportMarkdown(report: EvalReport): string {
  const lines: string[] = [];

  lines.push('# Relatório de Avaliação A/B — Ninho');
  lines.push('');
  lines.push(`- **Run:** \`${report.runId}\``);
  lines.push(`- **Gerado em:** ${report.createdAt}`);
  lines.push(`- **Tier de serviço:** ${report.metadata.serviceTier}`);
  lines.push(`- **Inferência BR-SP:** ${report.metadata.brSp === true ? 'sim' : 'não'}`);
  lines.push(`- **Execuções:** ${report.metadata.totalRuns}`);
  lines.push(`- **Custo total:** R$ ${formatBrl(report.metadata.totalCostBrl)}`);
  lines.push(`- **Duração total:** ${fmtDuration(report.metadata.totalDurationMs)}`);
  lines.push('');

  lines.push('## Matriz Comparativa A/B');
  lines.push('');
  lines.push(renderArmTable(report.arms));
  lines.push('');

  lines.push('## Resultado por Suíte');
  lines.push('');
  const suites = Object.keys(report.bySuite).sort();
  if (suites.length === 0) {
    lines.push('_Nenhuma suíte executada._');
    lines.push('');
  }
  for (const suite of suites) {
    const rows = report.bySuite[suite];
    if (rows === undefined) continue;
    lines.push(`### ${suite}`);
    lines.push('');
    lines.push(renderArmTable(rows));
    lines.push('');
  }

  lines.push('## Calibração Empírica e Recomendações de Default');
  lines.push('');
  if (report.recommendations.length === 0) {
    lines.push('_Sem pares freehand/guided suficientes para calibrar defaults._');
    lines.push('');
  }
  for (const rec of report.recommendations) {
    lines.push(`### ${rec.family}`);
    lines.push('');
    lines.push(`- **Delta score (freehand − guided):** ${rec.scoreDeltaPp >= 0 ? '+' : ''}${fmtNum(rec.scoreDeltaPp, 1)} pp`);
    lines.push(`- **Delta aprovação (freehand − guided):** ${rec.passRateDeltaPp >= 0 ? '+' : ''}${fmtNum(rec.passRateDeltaPp, 1)} pp`);
    lines.push(`- **Custo relativo (freehand/guided):** ${fmtRatio(rec.costRatio)}`);
    lines.push(`- **Vencedor:** \`${rec.winnerProfile}\`${rec.wonOnCostTieBreak ? ' (desempate por custo)' : ''}`);
    lines.push(`- **Default recomendado:** \`${rec.recommendedProfile}\``);
    lines.push(`- **Crutch-to-Cage:** ${rec.crutchToCageHeld ? 'confirmado' : 'não confirmado'}`);
    lines.push('');
    lines.push(rec.explanation);
    lines.push('');
  }

  lines.push('## Matriz Detalhada por Tarefa');
  lines.push('');
  if (report.outcomes.length === 0) {
    lines.push('_Nenhuma tarefa executada._');
    lines.push('');
  } else {
    lines.push('| Suíte | Tarefa | Braço | Score | Passou | Custo (R$) | Erro |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const o of report.outcomes) {
      const arm = report.arms.find((a) => a.armId === o.armId);
      lines.push(
        `| ${o.suite} | ${o.title} | ${arm?.label ?? o.armId} | ${fmtNum(o.score, 2)} | ${o.passed ? 'sim' : 'não'} | R$ ${formatBrl(o.costBrl)} | ${o.error ?? '—'} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Persistência (writes atômicos)
// ---------------------------------------------------------------------------

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

/**
 * Grava `report.json` + `report.md` atomicamente dentro de `outputDir`
 * (ex.: `.ninho/evals/<runId>/`) e devolve os caminhos gerados.
 */
export function writeEvalReportFiles(
  report: EvalReport,
  outputDir: string,
): { jsonPath: string; markdownPath: string } {
  const jsonPath = join(outputDir, 'report.json');
  const markdownPath = join(outputDir, 'report.md');
  atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  atomicWrite(markdownPath, renderEvalReportMarkdown(report));
  return { jsonPath, markdownPath };
}
