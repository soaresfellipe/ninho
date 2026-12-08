/**
 * Ninho — cliente da Responses API da Maritaca AI (POST /v1/responses).
 *
 * Envolve o SDK oficial `openai` apontando para `https://chat.maritaca.ai/api`.
 * O SDK anexa `/responses` ao `baseURL`, então normalizamos o baseUrl para
 * terminar em `/v1` (tanto `.../api` quanto `.../api/v1` resultam em
 * `.../api/v1/responses`).
 *
 * Invariantes obrigatórios (AGENTS.md / PLAN.md §2):
 * - `store: false` sempre;
 * - nunca assumir que `output[0]` é uma mensagem (pode ser `reasoning`);
 * - não enviar `temperature` para S5/S5-br-sp/S5-nano (o modelo ignora);
 * - com `effort` médio/alto, omitir `max_output_tokens` a menos que explicitado
 *   com >= 16384 (tokens de raciocínio contam);
 * - serialização estável (chaves ordenadas, tools em ordem determinística)
 *   para preservar o prefixo de cache de 90%.
 */

import OpenAI from 'openai';
import type {
  Response as MaritacaResponse,
  ResponseCompletedEvent,
  ResponseFailedEvent,
  ResponseOutputItemDoneEvent,
  ResponseReasoningSummaryTextDeltaEvent,
  ResponseReasoningTextDeltaEvent,
  ResponseStreamEvent,
  ResponseTextDeltaEvent,
} from 'openai/resources/responses/responses';
import type {
  MaritacaModel,
  ReasoningContext,
  ReasoningEffort,
  ReasoningSummaryMode,
  ResponseInputItem,
  ResponseOutputItem,
  ServiceTier,
  ToolDefinition,
} from '../types.ts';
import { isS5Family } from './pricing.ts';

export type { MaritacaResponse };

/** Assinatura estrutural de um `fetch` customizável (mock offline). */
export type CustomFetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

const HIGH_EFFORTS: ReadonlySet<ReasoningEffort> = new Set(['medium', 'high', 'xhigh', 'max']);
const MIN_MAX_OUTPUT_TOKENS_WITH_HIGH_EFFORT = 16_384;

/**
 * Normaliza o `baseUrl` da Maritaca para a forma que o SDK `openai` precisa:
 * como o SDK anexa `/responses` ao baseURL, o resultado DEVE terminar em
 * `/v1`. Aceita `https://chat.maritaca.ai/api` e `https://chat.maritaca.ai/api/v1`.
 */
export function normalizeBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) {
    throw new Error('baseUrl da Maritaca não pode ser vazio.');
  }
  if (trimmed.endsWith('/v1')) return trimmed;
  return `${trimmed}/v1`;
}

/** Ordena chaves de objetos recursivamente; arrays preservam a ordem. */
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      out[key] = sortValue(obj[key]);
    }
    return out;
  }
  return value;
}

/**
 * Serialização JSON estável: chaves de objeto em ordem lexicográfica.
 * Obrigatória em tudo que compõe o prefixo da requisição (cache de 90%).
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

/**
 * Ordena ferramentas por nome e canoniza seus schemas — a ordem determinística
 * de `tools` é requisito do cache de prefixo.
 */
export function normalizeTools(tools: readonly ToolDefinition[] | undefined): ToolDefinition[] | undefined {
  if (tools === undefined) return undefined;
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: sortValue(tool.parameters) as Record<string, unknown>,
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    }));
}

/** Parâmetros aceitos pelo cliente Ninho (decuplagem própria, auditável). */
export interface CreateResponseOptions {
  model: MaritacaModel;
  input: ResponseInputItem[];
  instructions?: string | undefined;
  tools?: ToolDefinition[] | undefined;
  reasoning?:
    | {
        effort?: ReasoningEffort | undefined;
        summary?: ReasoningSummaryMode | undefined;
        context?: ReasoningContext | undefined;
      }
    | undefined;
  maxOutputTokens?: number | undefined;
  /** Ignorado (nunca enviado) para S5/S5-br-sp/S5-nano. */
  temperature?: number | undefined;
  /** Saída estruturada via `text.format` (json_schema, strict). */
  textFormat?: { name: string; schema: Record<string, unknown> } | undefined;
  serviceTier?: ServiceTier | undefined;
  parallelToolCalls?: boolean | undefined;
}

/**
 * Monta o corpo da requisição `POST /v1/responses` aplicando todos os
 * invariantes da Maritaca. Pura e determinística (mesma entrada → mesmo JSON).
 */
export function buildRequestParams(options: CreateResponseOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    input: options.input,
    store: false, // modo de operação do Ninho: histórico reenviado a cada turno
  };

  if (options.instructions !== undefined) body['instructions'] = options.instructions;

  const tools = normalizeTools(options.tools);
  if (tools !== undefined) body['tools'] = tools;

  if (options.reasoning !== undefined) {
    const reasoning: Record<string, unknown> = {};
    if (options.reasoning.effort !== undefined) reasoning['effort'] = options.reasoning.effort;
    if (options.reasoning.summary !== undefined) reasoning['summary'] = options.reasoning.summary;
    if (options.reasoning.context !== undefined) reasoning['context'] = options.reasoning.context;
    if (Object.keys(reasoning).length > 0) body['reasoning'] = reasoning;
  }

  // S5/S5-br-sp/S5-nano ignoram `temperature` — não enviar nada.
  if (options.temperature !== undefined && !isS5Family(options.model)) {
    body['temperature'] = options.temperature;
  }

  const effort = options.reasoning?.effort;
  if (options.maxOutputTokens !== undefined) {
    const isHighEffort = effort !== undefined && HIGH_EFFORTS.has(effort);
    if (!isHighEffort || options.maxOutputTokens >= MIN_MAX_OUTPUT_TOKENS_WITH_HIGH_EFFORT) {
      body['max_output_tokens'] = options.maxOutputTokens;
    }
  }

  if (options.textFormat !== undefined) {
    body['text'] = {
      format: {
        type: 'json_schema',
        name: options.textFormat.name,
        schema: options.textFormat.schema,
        strict: true,
      },
    };
  }

  if (options.serviceTier !== undefined && options.serviceTier !== 'standard') {
    body['service_tier'] = options.serviceTier;
  }

  if (options.parallelToolCalls !== undefined) {
    body['parallel_tool_calls'] = options.parallelToolCalls;
  }

  return body;
}

/**
 * Extrai o texto da resposta filtrando itens `message` — NUNCA assuma que
 * `output[0]` é uma mensagem (no S5 o primeiro item é `reasoning`).
 */
export function extractOutputText(output: readonly ResponseOutputItem[]): string {
  const messages = output
    .filter((item): item is { type: 'message'; content: Array<{ type: string; text?: string }> } => {
      return typeof item === 'object' && item !== null && (item as { type?: string }).type === 'message';
    })
    .map((message) =>
      Array.isArray(message.content)
        ? message.content
            .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
            .map((part) => part.text as string)
            .join('')
        : '',
    )
    .filter((text) => text.length > 0);
  return messages.join('\n');
}

/** Callbacks de streaming SSE (eventos de interesse do loop agêntico). */
export interface StreamHandlers {
  onTextDelta?: ((delta: string) => void) | undefined;
  onReasoningSummaryDelta?: ((delta: string) => void) | undefined;
  onReasoningTextDelta?: ((delta: string) => void) | undefined;
  onOutputItemDone?: ((item: ResponseOutputItem) => void) | undefined;
  onCompleted?: ((response: MaritacaResponse) => void) | undefined;
  onFailed?: ((error: { code: string; message: string }) => void) | undefined;
}

export interface StreamResult {
  /** Resposta final do evento `response.completed` (undefined em falha). */
  response: MaritacaResponse | undefined;
  /** Itens completos recebidos via `response.output_item.done`. */
  output: ResponseOutputItem[];
  /** Texto acumulado de `response.output_text.delta`. */
  text: string;
  /** Resumos acumulados de `response.reasoning_summary_text.delta`. */
  reasoningSummaryText: string;
}

export class MaritacaApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`API Maritaca falhou (${code}): ${message}`);
    this.name = 'MaritacaApiError';
    this.code = code;
  }
}

export interface MaritacaClientOptions {
  apiKey: string;
  baseUrl: string;
  /** Fetch customizável para testes offline determinísticos. */
  fetch?: CustomFetch | undefined;
  maxRetries?: number | undefined;
  timeoutMs?: number | undefined;
  defaultHeaders?: Record<string, string> | undefined;
  /** Cliente OpenAI totalmente injetado (mock); ignora as demais opções. */
  client?: OpenAI | undefined;
}

export class MaritacaClient {
  private readonly openai: OpenAI;
  /** baseURL normalizado usado na construção do cliente (vazio com mock injetado). */
  readonly resolvedBaseUrl: string;

  constructor(options: MaritacaClientOptions) {
    if (options.client !== undefined) {
      this.openai = options.client;
      this.resolvedBaseUrl = '';
      return;
    }
    this.resolvedBaseUrl = normalizeBaseUrl(options.baseUrl);
    this.openai = new OpenAI({
      apiKey: options.apiKey.length > 0 ? options.apiKey : 'missing-maritaca-api-key',
      baseURL: this.resolvedBaseUrl,
      maxRetries: options.maxRetries ?? 2,
      timeout: options.timeoutMs ?? 600_000,
      ...(options.fetch !== undefined ? { fetch: options.fetch as typeof globalThis.fetch } : {}),
      ...(options.defaultHeaders !== undefined ? { defaultHeaders: options.defaultHeaders } : {}),
    });
  }

  /** Chamada não-streaming (`stream: false` — exigido por tools server-side). */
  async createResponse(options: CreateResponseOptions): Promise<MaritacaResponse> {
    const body = buildRequestParams(options);
    return await this.openai.responses.create(
      body as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming,
    );
  }

  /**
   * Chamada em streaming SSE. Encaminha os eventos de interesse para os
   * handlers e retorna o resultado agregado. Em `response.failed`, invoca
   * `onFailed` e lança `MaritacaApiError`.
   */
  async streamResponse(
    options: CreateResponseOptions,
    handlers: StreamHandlers = {},
  ): Promise<StreamResult> {
    const body = { ...buildRequestParams(options), stream: true };
    const stream = await this.openai.responses.create(
      body as unknown as OpenAI.Responses.ResponseCreateParamsStreaming,
    );

    const result: StreamResult = { response: undefined, output: [], text: '', reasoningSummaryText: '' };

    for await (const event of stream as AsyncIterable<ResponseStreamEvent>) {
      switch (event.type) {
        case 'response.output_text.delta': {
          const deltaEvent = event as ResponseTextDeltaEvent;
          result.text += deltaEvent.delta;
          handlers.onTextDelta?.(deltaEvent.delta);
          break;
        }
        case 'response.reasoning_summary_text.delta': {
          const deltaEvent = event as ResponseReasoningSummaryTextDeltaEvent;
          result.reasoningSummaryText += deltaEvent.delta;
          handlers.onReasoningSummaryDelta?.(deltaEvent.delta);
          break;
        }
        case 'response.reasoning_text.delta': {
          const deltaEvent = event as ResponseReasoningTextDeltaEvent;
          handlers.onReasoningTextDelta?.(deltaEvent.delta);
          break;
        }
        case 'response.output_item.done': {
          const itemEvent = event as ResponseOutputItemDoneEvent;
          const item = itemEvent.item as ResponseOutputItem;
          result.output.push(item);
          handlers.onOutputItemDone?.(item);
          break;
        }
        case 'response.completed': {
          const completed = event as ResponseCompletedEvent;
          result.response = completed.response;
          handlers.onCompleted?.(completed.response);
          break;
        }
        case 'response.failed': {
          const failed = event as ResponseFailedEvent;
          const code = failed.response.error?.code ?? 'unknown_error';
          const message = failed.response.error?.message ?? 'resposta falhou sem detalhes';
          handlers.onFailed?.({ code, message });
          throw new MaritacaApiError(code, message);
        }
        default:
          break;
      }
    }

    return result;
  }
}
