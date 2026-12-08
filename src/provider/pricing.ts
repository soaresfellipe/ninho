/**
 * Ninho — tabela oficial de preços da Maritaca AI (BRL por 1M de tokens).
 *
 * Regras (PLAN.md §2.1):
 * - O desconto de cache aplica-se SOMENTE a `cached_tokens`.
 * - Flex (-50%), Batch (-50%) e Noturno 22h–06h BRT (-30%) aplicam-se SOMENTE
 *   aos tokens de entrada não cacheados + tokens de saída, e são mutuamente
 *   exclusivos (Flex/Batch têm precedência sobre o Noturno).
 * - O sufixo `-br-sp` aplica +30% sobre qualquer modelo base conhecido
 *   (inferência 100% em território nacional).
 */

import type { CostBreakdown, MaritacaModel, ServiceTier, TokenUsage } from '../types.ts';

/** Especificação de preço e limites de um modelo Maritaca. */
export interface ModelSpec {
  model: MaritacaModel;
  /** Janela de contexto máxima em tokens. */
  contextWindow: number;
  /** Máximo de tokens de saída (`null` quando não documentado pela API). */
  maxOutputTokens: number | null;
  /** BRL por 1M tokens de entrada (não cacheada). */
  inputBrlPerMillion: number;
  /** BRL por 1M tokens de saída (inclui tokens de raciocínio). */
  outputBrlPerMillion: number;
  /** BRL por 1M tokens de entrada cacheada (90% off em S5/S5-nano, 75% nos Sabiá 4). */
  cachedInputBrlPerMillion: number;
  /** true quando o raciocínio chega cifrado (`encrypted_content`, S5/S5-br-sp). */
  encryptedReasoning: boolean;
}

interface BaseModelSpec {
  contextWindow: number;
  maxOutputTokens: number | null;
  inputBrlPerMillion: number;
  outputBrlPerMillion: number;
  cachedInputBrlPerMillion: number;
  encryptedReasoning: boolean;
}

const BRSP_SUFFIX = '-br-sp';
const BRSP_MULTIPLIER = 1.3;

const BASE_SPECS: Record<string, BaseModelSpec> = {
  S5: {
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    inputBrlPerMillion: 0.5,
    outputBrlPerMillion: 2.5,
    cachedInputBrlPerMillion: 0.05,
    encryptedReasoning: true,
  },
  'S5-nano': {
    contextWindow: 256_000,
    maxOutputTokens: 32_000,
    inputBrlPerMillion: 0.1,
    outputBrlPerMillion: 0.6,
    cachedInputBrlPerMillion: 0.01,
    encryptedReasoning: false,
  },
  'sabia-4-thinking': {
    contextWindow: 1_000_000,
    maxOutputTokens: null,
    inputBrlPerMillion: 5.0,
    outputBrlPerMillion: 40.0,
    cachedInputBrlPerMillion: 1.25,
    encryptedReasoning: true,
  },
  'sabia-4': {
    contextWindow: 128_000,
    maxOutputTokens: null,
    inputBrlPerMillion: 5.0,
    outputBrlPerMillion: 20.0,
    cachedInputBrlPerMillion: 1.25,
    encryptedReasoning: false,
  },
  'sabiazinho-4': {
    contextWindow: 128_000,
    maxOutputTokens: null,
    inputBrlPerMillion: 1.0,
    outputBrlPerMillion: 4.0,
    cachedInputBrlPerMillion: 0.25,
    encryptedReasoning: false,
  },
};

/** Custos fixos de ferramentas server-side (BRL por unidade, PLAN.md §2.2). */
export const TOOL_COSTS_BRL = {
  webSearchPerSearch: 0.0165,
  pageReadPerPage: 0.066,
  imageGeneratedPerImage: 0.25,
  referenceImagePerImage: 0.1,
  dataOceanPerGb: 0.1,
  codeExecutionPerMinute: 0.016,
} as const;

/** Custos de OCR (`extraction_effort`) em BRL por página. */
export const OCR_COSTS_BRL = {
  pageMedium: 0.02,
  pageAdvanced: 0.025,
} as const;

/**
 * Resolvedor de especificação de modelo. Aceita o sufixo `-br-sp` sobre
 * qualquer modelo base conhecido (ex.: `sabia-4-thinking-br-sp`), aplicando
 * +30% em todos os preços.
 */
export function getModelSpec(model: MaritacaModel): ModelSpec {
  const raw = String(model);

  if (raw.endsWith(BRSP_SUFFIX)) {
    const baseName = raw.slice(0, raw.length - BRSP_SUFFIX.length);
    const base = BASE_SPECS[baseName];
    if (base === undefined) {
      throw new Error(`Modelo Maritaca desconhecido: ${JSON.stringify(raw)}`);
    }
    return {
      model: raw,
      contextWindow: base.contextWindow,
      maxOutputTokens: base.maxOutputTokens,
      inputBrlPerMillion: base.inputBrlPerMillion * BRSP_MULTIPLIER,
      outputBrlPerMillion: base.outputBrlPerMillion * BRSP_MULTIPLIER,
      cachedInputBrlPerMillion: base.cachedInputBrlPerMillion * BRSP_MULTIPLIER,
      encryptedReasoning: base.encryptedReasoning,
    };
  }

  const base = BASE_SPECS[raw];
  if (base === undefined) {
    throw new Error(`Modelo Maritaca desconhecido: ${JSON.stringify(raw)}`);
  }
  return { model: raw, ...base };
}

/** true quando o modelo ignora `temperature` (família S5 usa temperatura fixa). */
export function isS5Family(model: MaritacaModel): boolean {
  return typeof model === 'string' && model.startsWith('S5');
}

/**
 * Janela noturna da Maritaca: 22:00–05:59 no fuso America/Sao_Paulo (UTC-3;
 * o Brasil aboliu o horário de verão em 2019, então o offset é fixo).
 */
export function isNightBrt(now: Date = new Date()): boolean {
  const brtMs = now.getTime() - 3 * 60 * 60 * 1000; // BRT = UTC-3
  const brtHour = Math.floor(brtMs / 3_600_000) % 24;
  return brtHour >= 22 || brtHour < 6;
}

export interface CalculateCostOptions {
  model: MaritacaModel;
  usage: TokenUsage;
  /** Tier de serviço (`flex` -50%). */
  serviceTier?: ServiceTier | undefined;
  /** Desconto Batch -50% (mutuamente exclusivo com Flex; mesmo valor). */
  batch?: boolean | undefined;
  /** Instante usado para o desconto noturno (padrão: agora). */
  now?: Date | undefined;
}

/** Custos de ferramentas server-side somados ao custo de tokens. */
function toolCostBrl(details: TokenUsage['tool_execution_details']): number {
  // A API real devolve `null` (não `undefined`) quando nenhuma tool rodou.
  if (details === undefined || details === null) return 0;
  let total = 0;
  if (details.web_searches !== undefined) {
    total += details.web_searches * TOOL_COSTS_BRL.webSearchPerSearch;
  }
  if (details.pages_read !== undefined) {
    total += details.pages_read * TOOL_COSTS_BRL.pageReadPerPage;
  }
  if (details.images_generated !== undefined) {
    total += details.images_generated * TOOL_COSTS_BRL.imageGeneratedPerImage;
  }
  if (details.reference_images !== undefined) {
    total += details.reference_images * TOOL_COSTS_BRL.referenceImagePerImage;
  }
  if (details.data_ocean_gb !== undefined) {
    total += details.data_ocean_gb * TOOL_COSTS_BRL.dataOceanPerGb;
  }
  if (details.code_execution_minutes !== undefined) {
    total += details.code_execution_minutes * TOOL_COSTS_BRL.codeExecutionPerMinute;
  }
  return total;
}

/** Custos de OCR (`extraction_details`) somados ao custo de tokens. */
function extractionCostBrl(details: TokenUsage['extraction_details']): number {
  // A API real devolve `null` quando não houve extração de documentos.
  if (details === undefined || details === null) return 0;
  let total = 0;
  if (details.pages_medium !== undefined) {
    total += details.pages_medium * OCR_COSTS_BRL.pageMedium;
  }
  if (details.pages_advanced !== undefined) {
    total += details.pages_advanced * OCR_COSTS_BRL.pageAdvanced;
  }
  return total;
}

/**
 * Calcula o custo em BRL de um turno (ou requisição) a partir da tabela
 * oficial e do `usage` reportado pela API. O desconto de cache vale apenas
 * para `cached_tokens`; Flex/Batch/Noturno valem apenas para a entrada não
 * cacheada + saída, e são mutuamente exclusivos (Flex/Batch precedem Noturno).
 */
export function calculateCostBrl(options: CalculateCostOptions): CostBreakdown {
  const spec = getModelSpec(options.model);
  const usage = options.usage;

  const inputTokens = usage.input_tokens;
  const cachedTokens = Math.min(usage.input_tokens_details?.cached_tokens ?? 0, inputTokens);
  const nonCachedTokens = inputTokens - cachedTokens;
  const outputTokens = usage.output_tokens;
  const reasoningTokens = Math.min(usage.output_tokens_details?.reasoning_tokens ?? 0, outputTokens);
  const plainOutputTokens = outputTokens - reasoningTokens;

  // Flex e Batch (-50%) são mutuamente exclusivos com o Noturno (-30%) e têm
  // precedência sobre ele.
  let nonCachedDiscount = 1;
  if (options.serviceTier === 'flex' || options.batch === true) {
    nonCachedDiscount = 0.5;
  } else if (isNightBrt(options.now)) {
    nonCachedDiscount = 0.7;
  }

  const inputCost = (nonCachedTokens / 1_000_000) * spec.inputBrlPerMillion * nonCachedDiscount;
  const cachedInputCost = (cachedTokens / 1_000_000) * spec.cachedInputBrlPerMillion;
  const outputCost = (plainOutputTokens / 1_000_000) * spec.outputBrlPerMillion * nonCachedDiscount;
  const reasoningCost = (reasoningTokens / 1_000_000) * spec.outputBrlPerMillion * nonCachedDiscount;
  const toolCost = toolCostBrl(usage.tool_execution_details);
  const extractionCost = extractionCostBrl(usage.extraction_details);
  const totalCost = inputCost + cachedInputCost + outputCost + reasoningCost + toolCost + extractionCost;

  return {
    currency: 'BRL',
    inputCost,
    cachedInputCost,
    outputCost,
    reasoningCost,
    toolCost,
    extractionCost,
    totalCost,
  };
}
