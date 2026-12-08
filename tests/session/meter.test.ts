import { describe, expect, test } from 'bun:test';
import { SessionMeter, formatBrl } from '../../src/session/meter.ts';
import type { TokenUsage } from '../../src/types.ts';

function usage(input: number, cached: number, output: number, reasoning: number): TokenUsage {
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output,
  };
}

// 12:00 BRT → fora da janela noturna.
const DAY_BRT = new Date('2026-12-08T15:00:00Z');

describe('formatBrl', () => {
  test('vírgula decimal; < R$ 1 usa 3 casas, ≥ R$ 1 usa 2', () => {
    expect(formatBrl(0.024)).toBe('0,024');
    expect(formatBrl(1.25)).toBe('1,25');
    expect(formatBrl(0)).toBe('0,000');
    expect(formatBrl(12.5)).toBe('12,50');
  });
});

describe('SessionMeter.formatStatusLine', () => {
  test('formato do PLAN.md: turno 8, janela 1M, totais em k, duração 1.4m', () => {
    const exact = new SessionMeter({ model: 'S5' });
    const perTurn = usage(182_000, 165_620, 4_200, 3_100);
    for (let turn = 1; turn <= 8; turn++) {
      exact.recordTurn({ usage: perTurn, durationMs: 10_500, now: DAY_BRT });
    }
    const line = exact.formatStatusLine();
    expect(line.startsWith('[ninho] turno 8 | ')).toBe(true);
    expect(line).toMatch(/ctx [\d.]+k\/1M/);
    expect(line).toMatch(/\| in [\d.]+k \(cache \d+%\)/);
    expect(line).toMatch(/\| out [\d.]+k \(reason [\d.]+k\)/);
    expect(line).toMatch(/\| R\$ [\d,]+ \| 1\.4m$/);
  });

  test('cenário determinístico completo', () => {
    const meter = new SessionMeter({ model: 'S5' });
    meter.recordTurn({
      usage: usage(100_000, 90_000, 1_000, 500),
      durationMs: 45_000,
      now: DAY_BRT,
    });
    // Custo: 10k×0.5/M + 90k×0.05/M + 500×2.5/M + 500×2.5/M = 0.012
    expect(meter.formatStatusLine()).toBe(
      '[ninho] turno 1 | ctx 100k/1M | in 100k (cache 90%) | out 1k (reason 500) | R$ 0,012 | 45s',
    );
  });

  test('formatos de números: 34.1k, 182k, 4.2k, 3.1k e 1.4m', () => {
    const meter = new SessionMeter({ model: 'S5' });
    for (let turn = 1; turn <= 8; turn++) {
      meter.recordTurn({
        usage: usage(182_000, 165_620, 4_200, 3_100),
        durationMs: 10_500,
        now: DAY_BRT,
      });
    }
    const line = meter.formatStatusLine();
    expect(line).toBe(
      '[ninho] turno 8 | ctx 182k/1M | in 1456k (cache 91%) | out 33.6k (reason 24.8k) | R$ 0,216 | 1.4m',
    );
  });

  test('janela de contexto do S5-nano aparece como 256K', () => {
    const meter = new SessionMeter({ model: 'S5-nano' });
    meter.recordTurn({ usage: usage(1_000, 0, 100, 0), durationMs: 1_000, now: DAY_BRT });
    expect(meter.formatStatusLine()).toContain('ctx 1k/256K');
  });

  test('sem turnos → linha de espera', () => {
    const meter = new SessionMeter({ model: 'S5' });
    expect(meter.formatStatusLine()).toBe('[ninho] aguardando primeiro turno');
  });
});

describe('SessionMeter — acumulação e descontos', () => {
  const turnUsage = usage(1_000_000, 900_000, 100_000, 60_000);

  test('totais acumulam entre turnos (tokens, cache %, custo)', () => {
    const meter = new SessionMeter({ model: 'S5' });
    meter.recordTurn({ usage: usage(1_000, 500, 200, 100), durationMs: 1_000, now: DAY_BRT });
    meter.recordTurn({ usage: usage(2_000, 500, 300, 100), durationMs: 2_000, now: DAY_BRT });

    const totals = meter.totals;
    expect(totals.turns).toBe(2);
    expect(totals.inputTokens).toBe(3_000);
    expect(totals.cachedTokens).toBe(1_000);
    expect(totals.outputTokens).toBe(500);
    expect(totals.reasoningTokens).toBe(200);
    expect(totals.cacheHitRatio).toBeCloseTo(1_000 / 3_000, 10);
    expect(totals.durationMs).toBe(3_000);
  });

  test('noturno -30% reduz o custo acumulado vs dia', () => {
    const day = new SessionMeter({ model: 'S5' });
    const night = new SessionMeter({ model: 'S5' });
    day.recordTurn({ usage: turnUsage, durationMs: 1_000, now: DAY_BRT });
    night.recordTurn({
      usage: turnUsage,
      durationMs: 1_000,
      now: new Date('2026-12-08T02:00:00Z'), // 23:00 BRT
    });

    expect(night.totals.costBrl).toBeLessThan(day.totals.costBrl);
    const ratio = night.totals.costBrl / day.totals.costBrl;
    // Não-cacheado + saída caem a 70%: (0.05+0.1+0.15)*0.7 + 0.045 = 0.255; 0.255/0.345
    expect(ratio).toBeCloseTo(0.7391, 3);
    expect(night.lastTurn?.nightDiscount).toBe(true);
    expect(day.lastTurn?.nightDiscount).toBe(false);
  });

  test('flex -50% e telemetria de tier', () => {
    const meter = new SessionMeter({ model: 'S5' });
    const telemetry = meter.recordTurn({
      usage: turnUsage,
      durationMs: 1_000,
      serviceTier: 'flex',
      now: DAY_BRT,
    });
    expect(telemetry.tier).toBe('flex');
    expect(telemetry.nightDiscount).toBe(false);
    expect(telemetry.cacheHitRatio).toBeCloseTo(0.9, 10);
  });

  test('brSp é refletido na telemetria e no custo (+30%)', () => {
    const base = new SessionMeter({ model: 'S5' });
    const brsp = new SessionMeter({ model: 'S5-br-sp' });
    const t1 = base.recordTurn({ usage: turnUsage, durationMs: 1_000, now: DAY_BRT });
    const t2 = brsp.recordTurn({ usage: turnUsage, durationMs: 1_000, now: DAY_BRT });
    expect(t1.brSp).toBe(false);
    expect(t2.brSp).toBe(true);
    expect(t2.cost.totalCost / t1.cost.totalCost).toBeCloseTo(1.3, 10);
  });

  test('telemetria carrega contexto e janela do modelo', () => {
    const meter = new SessionMeter({ model: 'S5' });
    const telemetry = meter.recordTurn({ usage: usage(50_000, 25_000, 1_000, 0), durationMs: 500, now: DAY_BRT });
    expect(telemetry.turn).toBe(1);
    expect(telemetry.contextTokens).toBe(50_000);
    expect(telemetry.contextLimit).toBe(1_000_000);
    expect(telemetry.usage.output_tokens_details?.reasoning_tokens).toBe(0);
  });
});
