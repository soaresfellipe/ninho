/**
 * Ninho — medidor de recursos por turno (BRL + cache 90%).
 *
 * Anexado em 1 linha ao retorno de cada turno e exibido na TUI (PLAN.md §3.3):
 * `[ninho] turno 8 | ctx 34.1k/1M | in 182k (cache 91%) | out 4.2k (reason 3.1k) | R$ 0,024 | 1.4m`
 */

import { calculateCostBrl, getModelSpec, isNightBrt } from '../provider/pricing.ts';
import type {
  MaritacaModel,
  ServiceTier,
  TokenUsage,
  TurnTelemetry,
} from '../types.ts';

export interface RecordTurnOptions {
  usage: TokenUsage;
  durationMs: number;
  serviceTier?: ServiceTier | undefined;
  batch?: boolean | undefined;
  /** Instante usado para o desconto noturno (padrão: agora). */
  now?: Date | undefined;
}

/**
 * Uso de uma tool externa (ponte `ninho-*`: search, data-ocean, ocr, image)
 * acumulado no total da sessão. `cached: true` (cache hit de OCR) custa R$ 0.
 */
export interface RecordToolCostOptions {
  operation: string;
  model?: MaritacaModel | undefined;
  usage?: TokenUsage | undefined;
  /** Custo já calculado pelo chamador; sem ele, deriva do `usage`. */
  costBrl?: number | undefined;
  /** Serve do cache local (0 chamadas à API): custo forçado para R$ 0. */
  cached?: boolean | undefined;
}

export interface MeterTotals {
  turns: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costBrl: number;
  /** Fração acumulada de cache hit (cachedTokens / inputTokens). */
  cacheHitRatio: number;
  /** Duração acumulada da sessão em ms. */
  durationMs: number;
  /** Custo acumulado das tools nativas via ponte (incluído em `costBrl`). */
  toolCostBrl: number;
  /** Chamadas de tool registradas via `recordToolCost`. */
  toolCalls: number;
  /** Tokens de entrada de tools nativas/subagentes (separados da sessão principal). */
  toolInputTokens: number;
  /** Tokens cacheados de tools nativas/subagentes (separados da sessão principal). */
  toolCachedTokens: number;
  /** Tokens de saída de tools nativas/subagentes (separados da sessão principal). */
  toolOutputTokens: number;
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  if (k >= 100) return `${Math.round(k)}k`;
  const fixed = k.toFixed(1);
  return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}k`;
}

function formatContextLimit(n: number): string {
  if (n >= 1_000_000) return `${n / 1_000_000}M`;
  return `${Math.round(n / 1000)}K`;
}

/** BRL com vírgula decimal: < R$ 1 → 3 casas; ≥ R$ 1 → 2 casas. */
export function formatBrl(value: number): string {
  const decimals = value < 1 ? 3 : 2;
  return value.toFixed(decimals).replace('.', ',');
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

export class SessionMeter {
  private turnCount = 0;
  private totalInputTokens = 0;
  private totalCachedTokens = 0;
  private totalOutputTokens = 0;
  private totalReasoningTokens = 0;
  private totalCostBrl = 0;
  private totalToolCostBrl = 0;
  private toolCallCount = 0;
  private totalToolInputTokens = 0;
  private totalToolCachedTokens = 0;
  private totalToolOutputTokens = 0;
  private totalDurationMs = 0;
  private lastTelemetry: TurnTelemetry | undefined;
  private model: MaritacaModel;
  private contextLimit: number;

  constructor(options: { model: MaritacaModel; contextLimit?: number | undefined }) {
    this.model = options.model;
    this.contextLimit = options.contextLimit ?? getModelSpec(options.model).contextWindow;
  }

  get lastTurn(): TurnTelemetry | undefined {
    return this.lastTelemetry;
  }

  get totals(): MeterTotals {
    return {
      turns: this.turnCount,
      inputTokens: this.totalInputTokens,
      cachedTokens: this.totalCachedTokens,
      outputTokens: this.totalOutputTokens,
      reasoningTokens: this.totalReasoningTokens,
      costBrl: this.totalCostBrl,
      cacheHitRatio: this.totalInputTokens > 0 ? this.totalCachedTokens / this.totalInputTokens : 0,
      durationMs: this.totalDurationMs,
      toolCostBrl: this.totalToolCostBrl,
      toolCalls: this.toolCallCount,
      toolInputTokens: this.totalToolInputTokens,
      toolCachedTokens: this.totalToolCachedTokens,
      toolOutputTokens: this.totalToolOutputTokens,
    };
  }

  /**
   * Troca o modelo em curso (`/model`, `--br-sp`): turnos futuros são
   * precificados pelo novo modelo; totais acumulados são preservados.
   */
  switchModel(model: MaritacaModel): void {
    if (model === this.model) return;
    this.model = model;
    this.contextLimit = getModelSpec(model).contextWindow;
  }

  /** Registra um turno: calcula custo via `pricing.ts` e acumula telemetria. */
  recordTurn(options: RecordTurnOptions): TurnTelemetry {
    const usage = options.usage;
    this.turnCount += 1;

    const cachedTokens = Math.min(usage.input_tokens_details?.cached_tokens ?? 0, usage.input_tokens);
    const reasoningTokens = Math.min(
      usage.output_tokens_details?.reasoning_tokens ?? 0,
      usage.output_tokens,
    );

    const cost = calculateCostBrl({
      model: this.model,
      usage,
      serviceTier: options.serviceTier,
      batch: options.batch,
      now: options.now,
    });

    const isFlex = options.serviceTier === 'flex';
    const isBatch = options.batch === true;

    const telemetry: TurnTelemetry = {
      turn: this.turnCount,
      model: this.model,
      contextTokens: usage.input_tokens,
      contextLimit: this.contextLimit,
      usage,
      cost,
      cacheHitRatio: usage.input_tokens > 0 ? cachedTokens / usage.input_tokens : 0,
      tier: isFlex ? 'flex' : 'standard',
      nightDiscount: !isFlex && !isBatch && isNightBrt(options.now),
      brSp: String(this.model).endsWith('-br-sp'),
      durationMs: options.durationMs,
    };

    this.totalInputTokens += usage.input_tokens;
    this.totalCachedTokens += cachedTokens;
    this.totalOutputTokens += usage.output_tokens;
    this.totalReasoningTokens += reasoningTokens;
    this.totalCostBrl += cost.totalCost;
    this.totalDurationMs += options.durationMs;
    this.lastTelemetry = telemetry;

    return telemetry;
  }

  /**
   * Registra o uso de uma tool nativa chamada via ponte (`ninho-search`,
   * `ninho-data-ocean`, `ninho-ocr`, `ninho-image`): soma o custo em BRL (e os
   * tokens, quando reportados) nos totais da sessão — o valor aparece na linha
   * `[ninho]` e em `/status`, sem contar como turno de API.
   */
  recordToolCost(options: RecordToolCostOptions): { costBrl: number } {
    const usage = options.usage;
    let costBrl: number;
    if (options.cached === true) {
      costBrl = 0; // cache hit (OCR): zero chamadas à API
    } else if (options.costBrl !== undefined) {
      costBrl = options.costBrl;
    } else if (usage !== undefined) {
      costBrl = calculateCostBrl({
        model: options.model ?? this.model,
        usage,
      }).totalCost;
    } else {
      costBrl = 0;
    }

    this.toolCallCount += 1;
    this.totalToolCostBrl += costBrl;
    this.totalCostBrl += costBrl;
    // Tokens de tools nativas/subagentes são rastreados separadamente para
    // não distorcer `inputTokens`/`cachedTokens`/`cacheHitRatio` da sessão
    // principal (o custo BRL continua somado ao `totalCostBrl`).
    if (usage !== undefined && options.cached !== true) {
      this.totalToolInputTokens += usage.input_tokens;
      this.totalToolCachedTokens += Math.min(usage.input_tokens_details?.cached_tokens ?? 0, usage.input_tokens);
      this.totalToolOutputTokens += usage.output_tokens;
    }
    return { costBrl };
  }

  /**
   * Linha de status de 1 linha (formato exato do PLAN.md §3.3):
   * `[ninho] turno 8 | ctx 34.1k/1M | in 182k (cache 91%) | out 4.2k (reason 3.1k) | R$ 0,024 | 1.4m`
   */
  formatStatusLine(): string {
    const last = this.lastTelemetry;
    if (last === undefined) return '[ninho] aguardando primeiro turno';

    const totals = this.totals;
    const cachePct = Math.round(totals.cacheHitRatio * 100);

    return (
      `[ninho] turno ${totals.turns}` +
      ` | ctx ${formatTokens(last.contextTokens)}/${formatContextLimit(last.contextLimit)}` +
      ` | in ${formatTokens(totals.inputTokens)} (cache ${cachePct}%)` +
      ` | out ${formatTokens(totals.outputTokens)} (reason ${formatTokens(totals.reasoningTokens)})` +
      ` | R$ ${formatBrl(totals.costBrl)}` +
      ` | ${formatDuration(totals.durationMs)}`
    );
  }
}
