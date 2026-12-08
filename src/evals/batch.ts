/**
 * Ninho — exportador JSONL para a Batch API da Maritaca (PLAN.md §5, Fase 5).
 *
 * Suítes maiores podem rodar com -50% de custo via Batch (mesmo desconto do
 * Flex, mutuamente exclusivos com o Noturno — ver `provider/pricing.ts`).
 * Cada linha é um registro Batch no formato OpenAI/Maritaca:
 *
 * ```json
 * { "custom_id": "...", "method": "POST", "url": "/v1/responses", "body": { ... } }
 * ```
 *
 * O corpo é montado por `buildRequestParams` (`provider/maritaca.ts`), que
 * aplica todos os invariantes: `store: false` SEMPRE, sem `temperature` na
 * família S5, tools ordenadas e `max_output_tokens` >= 16K em efforts altos.
 * A serialização usa `stableStringify` (chaves ordenadas) para byte-estabilidade.
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildRequestParams, stableStringify } from '../provider/maritaca.ts';
import type {
  MaritacaModel,
  ReasoningContext,
  ReasoningEffort,
  ReasoningSummaryMode,
  ToolDefinition,
} from '../types.ts';

/** Requisição individual de um lote Batch. */
export interface BatchRequestInput {
  /** Identificador único dentro do lote (ecoado na resposta do batch). */
  customId: string;
  model: MaritacaModel;
  instructions: string;
  /** Prompt do usuário (torna-se a única mensagem `user` do `input`). */
  prompt: string;
  tools?: readonly ToolDefinition[];
  reasoning?: {
    effort: ReasoningEffort;
    summary?: ReasoningSummaryMode;
    context?: ReasoningContext;
  };
  maxOutputTokens?: number;
}

/** Registro Batch validado no round-trip de `parseBatchJsonl`. */
export interface ParsedBatchRecord {
  customId: string;
  method: string;
  url: string;
  body: Record<string, unknown>;
}

/** Desconto oficial do Batch da Maritaca sobre tokens não cacheados + saída. */
export const BATCH_SAVINGS_PCT = 50 as const;

/**
 * Monta UMA linha JSONL do lote Batch. Pura e determinística: mesma entrada →
 * mesma string (chaves ordenadas via `stableStringify`, requisito de
 * reproducibilidade do harness de evals).
 */
export function buildBatchJsonlLine(req: BatchRequestInput): string {
  const body = buildRequestParams({
    model: req.model,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: req.prompt }] }],
    instructions: req.instructions,
    // `[...req.tools]` materializa o readonly array como cópia mutável.
    tools: req.tools === undefined ? undefined : [...req.tools],
    reasoning: req.reasoning,
    maxOutputTokens: req.maxOutputTokens,
    // service_tier nunca é enviado: o desconto de -50% é intrínseco ao Batch.
    serviceTier: undefined,
  });

  const record = {
    custom_id: req.customId,
    method: 'POST',
    url: '/v1/responses',
    body,
  };
  return stableStringify(record);
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

/**
 * Exporta o lote como JSONL (uma linha por requisição, terminada em `\n`),
 * atomicamente. Rejeita `custom_id` duplicado (a API retorna erro — ou pior,
 * ambiguidade de resultado — com ids repetidos).
 */
export function exportBatchJsonl(args: {
  requests: readonly BatchRequestInput[];
  outPath: string;
}): { outPath: string; lineCount: number; estimatedBatchSavingsPct: typeof BATCH_SAVINGS_PCT } {
  const seen = new Set<string>();
  for (const req of args.requests) {
    if (seen.has(req.customId)) {
      throw new Error(`custom_id duplicado no lote Batch: ${JSON.stringify(req.customId)}`);
    }
    seen.add(req.customId);
  }

  const lines = args.requests.map(buildBatchJsonlLine);
  const content = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
  atomicWrite(args.outPath, content);

  return { outPath: args.outPath, lineCount: lines.length, estimatedBatchSavingsPct: BATCH_SAVINGS_PCT };
}

/**
 * Lê e valida JSONL de lote Batch de volta (verificação e testes offline).
 * Linhas vazias são ignoradas; linha malformada lança `Error` com o número
 * da linha.
 */
export function parseBatchJsonl(content: string): ParsedBatchRecord[] {
  const records: ParsedBatchRecord[] = [];
  const lines = content.split('\n').filter((line) => line.trim().length > 0);

  lines.forEach((line, index) => {
    const fail = (reason: string): Error =>
      new Error(`Linha ${index + 1} do JSONL Batch inválida (${reason}).`);
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw fail('JSON malformado');
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw fail('registro não é um objeto');
    }
    const record = raw as Record<string, unknown>;
    const { custom_id: customId, method, url, body } = record;
    if (typeof customId !== 'string' || customId.length === 0) throw fail('custom_id ausente');
    if (method !== 'POST') throw fail(`method inesperado: ${JSON.stringify(method)}`);
    if (url !== '/v1/responses') throw fail(`url inesperada: ${JSON.stringify(url)}`);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw fail('body não é um objeto');

    records.push({ customId, method, url, body: body as Record<string, unknown> });
  });

  return records;
}
