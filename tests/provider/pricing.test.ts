import { describe, expect, test } from 'bun:test';
import { calculateCostBrl, getModelSpec, isNightBrt, OCR_COSTS_BRL, TOOL_COSTS_BRL } from '../../src/provider/pricing.ts';
import type { TokenUsage } from '../../src/types.ts';

function usage(partial: Partial<TokenUsage>): TokenUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: (partial.input_tokens ?? 0) + (partial.output_tokens ?? 0),
    ...partial,
  };
}

// BRT = UTC-3.
const DAY_BRT = new Date('2026-12-08T15:00:00Z'); // 12:00 BRT
const NIGHT_BRT = new Date('2026-12-08T02:00:00Z'); // 23:00 BRT

describe('getModelSpec', () => {
  test('tabela oficial dos 6 modelos', () => {
    expect(getModelSpec('S5')).toEqual({
      model: 'S5',
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      inputBrlPerMillion: 0.5,
      outputBrlPerMillion: 2.5,
      cachedInputBrlPerMillion: 0.05,
      encryptedReasoning: true,
    });
    expect(getModelSpec('S5-br-sp').inputBrlPerMillion).toBe(0.65);
    expect(getModelSpec('S5-br-sp').outputBrlPerMillion).toBe(3.25);
    expect(getModelSpec('S5-br-sp').cachedInputBrlPerMillion).toBe(0.065);
    expect(getModelSpec('S5-nano')).toEqual({
      model: 'S5-nano',
      contextWindow: 256_000,
      maxOutputTokens: 32_000,
      inputBrlPerMillion: 0.1,
      outputBrlPerMillion: 0.6,
      cachedInputBrlPerMillion: 0.01,
      encryptedReasoning: false,
    });
    expect(getModelSpec('sabia-4-thinking').maxOutputTokens).toBeNull();
    expect(getModelSpec('sabia-4').contextWindow).toBe(128_000);
    expect(getModelSpec('sabia-4').outputBrlPerMillion).toBe(20.0);
    expect(getModelSpec('sabiazinho-4').inputBrlPerMillion).toBe(1.0);
  });

  test('sufixo -br-sp dinâmico aplica +30% sobre qualquer modelo base', () => {
    const spec = getModelSpec('sabia-4-thinking-br-sp');
    expect(spec.inputBrlPerMillion).toBeCloseTo(6.5, 10);
    expect(spec.outputBrlPerMillion).toBeCloseTo(52.0, 10);
    expect(spec.cachedInputBrlPerMillion).toBeCloseTo(1.625, 10);
    expect(spec.contextWindow).toBe(1_000_000);
  });

  test('modelo desconhecido lança erro', () => {
    expect(() => getModelSpec('gpt-4o')).toThrow();
    expect(() => getModelSpec('S5-unknown')).toThrow();
  });
});

describe('isNightBrt', () => {
  test('janela 22h–05h59 BRT', () => {
    expect(isNightBrt(new Date('2026-12-08T01:00:00Z'))).toBe(true); // 22:00 BRT
    expect(isNightBrt(new Date('2026-12-08T00:59:00Z'))).toBe(false); // 21:59 BRT
    expect(isNightBrt(new Date('2026-12-08T08:59:00Z'))).toBe(true); // 05:59 BRT
    expect(isNightBrt(new Date('2026-12-08T09:00:00Z'))).toBe(false); // 06:00 BRT
    expect(isNightBrt(new Date('2026-12-08T15:00:00Z'))).toBe(false); // 12:00 BRT
    expect(isNightBrt(new Date('2026-12-08T04:30:00Z'))).toBe(true); // 01:30 BRT
  });
});

describe('calculateCostBrl', () => {
  test('desconto de cache vale SOMENTE para cached_tokens (S5, dia, standard)', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      usage: usage({
        input_tokens: 1_000_000,
        input_tokens_details: { cached_tokens: 900_000 },
        output_tokens: 100_000,
        output_tokens_details: { reasoning_tokens: 60_000 },
      }),
      now: DAY_BRT,
    });
    // input não cacheado: 100k × R$ 0,50/M = 0.05
    expect(cost.inputCost).toBeCloseTo(0.05, 10);
    // cacheado: 900k × R$ 0,05/M = 0.045 (90% off só nos tokens cacheados)
    expect(cost.cachedInputCost).toBeCloseTo(0.045, 10);
    // saída simples: 40k × R$ 2,50/M = 0.10
    expect(cost.outputCost).toBeCloseTo(0.1, 10);
    // raciocínio: 60k × R$ 2,50/M = 0.15
    expect(cost.reasoningCost).toBeCloseTo(0.15, 10);
    expect(cost.totalCost).toBeCloseTo(0.345, 10);
  });

  test('sem tokens cacheados o custo de cache é zero', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      usage: usage({ input_tokens: 1_000_000, output_tokens: 0 }),
      now: DAY_BRT,
    });
    expect(cost.cachedInputCost).toBe(0);
    expect(cost.inputCost).toBeCloseTo(0.5, 10);
  });

  test('Flex -50% aplica-se só a entrada não cacheada + saída', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      serviceTier: 'flex',
      usage: usage({
        input_tokens: 1_000_000,
        input_tokens_details: { cached_tokens: 900_000 },
        output_tokens: 100_000,
      }),
      now: DAY_BRT,
    });
    expect(cost.inputCost).toBeCloseTo(0.025, 10);
    expect(cost.cachedInputCost).toBeCloseTo(0.045, 10); // cache não recebe desconto flex
    expect(cost.outputCost).toBeCloseTo(0.125, 10);
    expect(cost.totalCost).toBeCloseTo(0.195, 10);
  });

  test('Batch -50% equivalente ao Flex', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      batch: true,
      usage: usage({
        input_tokens: 1_000_000,
        input_tokens_details: { cached_tokens: 900_000 },
        output_tokens: 100_000,
      }),
      now: DAY_BRT,
    });
    expect(cost.totalCost).toBeCloseTo(0.195, 10);
  });

  test('Noturno -30% aplica-se só a entrada não cacheada + saída', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      usage: usage({
        input_tokens: 1_000_000,
        input_tokens_details: { cached_tokens: 900_000 },
        output_tokens: 100_000,
      }),
      now: NIGHT_BRT,
    });
    expect(cost.inputCost).toBeCloseTo(0.035, 10);
    expect(cost.cachedInputCost).toBeCloseTo(0.045, 10);
    expect(cost.outputCost).toBeCloseTo(0.175, 10);
    expect(cost.totalCost).toBeCloseTo(0.255, 10);
  });

  test('Flex e Noturno são mutuamente exclusivos (Flex precede)', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      serviceTier: 'flex',
      usage: usage({
        input_tokens: 1_000_000,
        input_tokens_details: { cached_tokens: 900_000 },
        output_tokens: 100_000,
      }),
      now: NIGHT_BRT, // 23:00 BRT com flex → -50%, nunca -80%
    });
    expect(cost.totalCost).toBeCloseTo(0.195, 10);
    // Igual ao Flex de dia (0.195) e menor que o Noturno puro (0.255):
    expect(cost.totalCost).toBeGreaterThan(0.15);
    expect(cost.totalCost).toBeLessThan(0.255);
  });

  test('br-sp +30% sobre o S5', () => {
    const base = calculateCostBrl({
      model: 'S5',
      usage: usage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }),
      now: DAY_BRT,
    });
    const brsp = calculateCostBrl({
      model: 'S5-br-sp',
      usage: usage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }),
      now: DAY_BRT,
    });
    expect(brsp.totalCost / base.totalCost).toBeCloseTo(1.3, 10);
  });

  test('custos de ferramentas server-side', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      usage: usage({
        tool_execution_details: {
          web_searches: 2, // 2 × 0.0165
          pages_read: 1, // 1 × 0.066
          images_generated: 1, // 1 × 0.25
          reference_images: 2, // 2 × 0.10
          data_ocean_gb: 2, // 2 × 0.10
          code_execution_minutes: 1, // 1 × 0.016
        },
      }),
      now: DAY_BRT,
    });
    const expected =
      2 * TOOL_COSTS_BRL.webSearchPerSearch +
      1 * TOOL_COSTS_BRL.pageReadPerPage +
      1 * TOOL_COSTS_BRL.imageGeneratedPerImage +
      2 * TOOL_COSTS_BRL.referenceImagePerImage +
      2 * TOOL_COSTS_BRL.dataOceanPerGb +
      1 * TOOL_COSTS_BRL.codeExecutionPerMinute;
    expect(cost.toolCost).toBeCloseTo(expected, 10);
    expect(expected).toBeCloseTo(0.765, 10);
    expect(cost.totalCost).toBeCloseTo(expected, 10);
  });

  test('custos de OCR por esforço', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      usage: usage({
        extraction_details: { pages_medium: 10, pages_advanced: 4 },
      }),
      now: DAY_BRT,
    });
    expect(cost.extractionCost).toBeCloseTo(
      10 * OCR_COSTS_BRL.pageMedium + 4 * OCR_COSTS_BRL.pageAdvanced,
      10,
    );
    expect(cost.extractionCost).toBeCloseTo(0.3, 10);
  });

  test('cached_tokens acima do input são limitados ao input', () => {
    const cost = calculateCostBrl({
      model: 'S5',
      usage: usage({
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 999 },
      }),
      now: DAY_BRT,
    });
    expect(cost.inputCost).toBe(0);
    expect(cost.cachedInputCost).toBeCloseTo((100 / 1_000_000) * 0.05, 12);
  });

  test('tool_execution_details/extraction_details null (API real) não quebram o cálculo', () => {
    // A Maritaca devolve `null` (não ausente) quando nenhuma tool/extração
    // rodou — antes da defensiva, isso lançava TypeError em vez de custo 0.
    const cost = calculateCostBrl({
      model: 'S5',
      usage: {
        input_tokens: 1_000,
        output_tokens: 100,
        total_tokens: 1_100,
        // A API real devolve `null` (não ausente) nos detalhes não usados;
        // o tipo oficial declara `| undefined`, então o null entra via cast.
        tool_execution_details: null as unknown as TokenUsage['tool_execution_details'],
        extraction_details: null as unknown as TokenUsage['extraction_details'],
      } as TokenUsage,
      now: DAY_BRT,
    });
    expect(cost.toolCost).toBe(0);
    expect(cost.extractionCost).toBe(0);
    expect(cost.totalCost).toBeGreaterThan(0);
  });
});
