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

import { createHash } from 'node:crypto';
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
  TokenUsage,
  ToolDefinition,
} from '../types.ts';
import { enforceBrSpModel, type BrSpAuditInput, BrSpAuditLogger } from './audit.ts';
import { withFlexRetry } from './flex.ts';
import { calculateCostBrl, isS5Family } from './pricing.ts';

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
  /** Chave determinística de afinidade de KV-cache (enviada como `prompt_cache_key`). */
  promptCacheKey?: string | undefined;
  /** Força a variante `-br-sp` nesta chamada (sobrepõe o valor do cliente). */
  brSp?: boolean | undefined;
  /**
   * Não é enviado à API: `store: false` é o modo de operação do Ninho e é
   * forçado em `buildRequestParams`. Passar `true` lança `Error` (hard-lock;
   * em modo BR-SP a checagem também é feita antes da requisição).
   */
  store?: boolean | undefined;
}

/**
 * Monta o corpo da requisição `POST /v1/responses` aplicando todos os
 * invariantes da Maritaca. Pura e determinística (mesma entrada → mesmo JSON).
 */
export function buildRequestParams(options: CreateResponseOptions): Record<string, unknown> {
  if (options.store === true) {
    throw new Error(
      'store: true não é suportado no Ninho: `store: false` é o modo de operação (invariante 1 da API Maritaca).',
    );
  }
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

  if (options.promptCacheKey !== undefined && options.promptCacheKey.length > 0) {
    body['prompt_cache_key'] = options.promptCacheKey;
  }

  return body;
}

/**
 * Deriva uma chave determinística de afinidade de cache de prefixo por
 * `(model, profile, sha256(instructions + stableStringify(tools)).slice(0, 16))`.
 * Mesmas instructions + tools + modelo + perfil produzem a mesma chave em
 * todas as sessões e tarefas.
 */
export function buildPromptCacheKey(params: {
  model: MaritacaModel;
  profile: string;
  instructions: string;
  tools?: readonly ToolDefinition[] | undefined;
}): string {
  const normalized = normalizeTools(params.tools) ?? [];
  const hash = createHash('sha256')
    .update(params.instructions, 'utf8')
    .update('\0', 'utf8')
    .update(stableStringify(normalized), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `ninho:${String(params.model)}:${params.profile}:${hash}`;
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
  /** Soberania BR-SP: força `-br-sp`, trava `store:false` e audita chamadas. */
  brSp?: boolean | undefined;
  /** Flex: cai para `standard` ao esgotar as retentativas (padrão true). */
  flexFallback?: boolean | undefined;
  /** Flex: retentativas extras após a primeira falha (padrão 4). */
  flexMaxRetries?: number | undefined;
  /** Trilha de auditoria BR-SP (só escreve quando `brSp` está ativo). */
  auditLogger?: BrSpAuditLogger | undefined;
  /** Injetáveis para testes determinísticos do backoff Flex. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

export class MaritacaClient {
  private readonly openai: OpenAI;
  /** baseURL normalizado usado na construção do cliente (vazio com mock injetado). */
  readonly resolvedBaseUrl: string;
  private readonly brSp: boolean;
  private readonly flexFallback: boolean;
  private readonly flexMaxRetries: number;
  private readonly auditLogger: BrSpAuditLogger | undefined;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(options: MaritacaClientOptions) {
    this.brSp = options.brSp ?? false;
    this.flexFallback = options.flexFallback ?? true;
    this.flexMaxRetries = options.flexMaxRetries ?? 4;
    this.auditLogger = options.auditLogger;
    this.sleepFn = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.randomFn = options.random ?? Math.random;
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

  /** Escreve na trilha de auditoria quando BR-SP está ativo (metadados só). */
  private writeAudit(brSp: boolean, input: BrSpAuditInput): void {
    if (!brSp || this.auditLogger === undefined) return;
    this.auditLogger.log(input);
  }

  private static errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Normaliza o `usage` da resposta: a API real pode devolver `null` em
   * `tool_execution_details`/`extraction_details` (o que quebraria o cálculo
   * de custo); campos ausentes/não numéricos descartam o objeto.
   */
  private static normalizeUsage(raw: unknown): TokenUsage | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const rec = raw as Record<string, unknown>;
    const numberOrUndefined = (value: unknown): number | undefined =>
      typeof value === 'number' ? value : undefined;
    const inputTokens = numberOrUndefined(rec['input_tokens']);
    const outputTokens = numberOrUndefined(rec['output_tokens']);
    const totalTokens = numberOrUndefined(rec['total_tokens']);
    if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
      return undefined;
    }
    const inputDetails =
      typeof rec['input_tokens_details'] === 'object' && rec['input_tokens_details'] !== null
        ? (rec['input_tokens_details'] as NonNullable<TokenUsage['input_tokens_details']>)
        : undefined;
    const outputDetails =
      typeof rec['output_tokens_details'] === 'object' && rec['output_tokens_details'] !== null
        ? (rec['output_tokens_details'] as NonNullable<TokenUsage['output_tokens_details']>)
        : undefined;
    const toolDetails =
      typeof rec['tool_execution_details'] === 'object' && rec['tool_execution_details'] !== null
        ? (rec['tool_execution_details'] as NonNullable<TokenUsage['tool_execution_details']>)
        : undefined;
    const extractionDetails =
      typeof rec['extraction_details'] === 'object' && rec['extraction_details'] !== null
        ? (rec['extraction_details'] as NonNullable<TokenUsage['extraction_details']>)
        : undefined;
    return {
      input_tokens: inputTokens,
      ...(inputDetails !== undefined ? { input_tokens_details: inputDetails } : {}),
      output_tokens: outputTokens,
      ...(outputDetails !== undefined ? { output_tokens_details: outputDetails } : {}),
      total_tokens: totalTokens,
      ...(toolDetails !== undefined ? { tool_execution_details: toolDetails } : {}),
      ...(extractionDetails !== undefined ? { extraction_details: extractionDetails } : {}),
    };
  }

  /** Chamada não-streaming (`stream: false` — exigido por tools server-side). */
  async createResponse(options: CreateResponseOptions): Promise<MaritacaResponse> {
    const brSp = options.brSp ?? this.brSp;
    if (brSp && options.store === true) {
      throw new Error(
        'store: true é proibido em modo BR-SP (LGPD): nada pode persistir fora do território nacional.',
      );
    }
    const requestedModel = String(options.model);
    const effectiveModel = brSp ? enforceBrSpModel(options.model) : options.model;
    const requestedTier: ServiceTier = options.serviceTier ?? 'standard';
    const endpoint =
      this.resolvedBaseUrl.length > 0 ? `${this.resolvedBaseUrl}/responses` : 'responses';

    const callOnce = (tier: ServiceTier, _attempt: number): Promise<MaritacaResponse> => {
      const body = buildRequestParams({ ...options, model: effectiveModel, serviceTier: tier });
      return this.openai.responses.create(
        body as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming,
      );
    };

    let response: MaritacaResponse;
    let effectiveTier: ServiceTier = requestedTier;
    try {
      if (requestedTier === 'flex') {
        const flex = await withFlexRetry(callOnce, {
          serviceTier: 'flex',
          maxRetries: this.flexMaxRetries,
          fallbackToStandard: this.flexFallback,
          sleep: this.sleepFn,
          random: this.randomFn,
          onRetry: (info) => {
            this.writeAudit(brSp, {
              operation: 'responses',
              requestedModel,
              effectiveModel,
              serviceTier: requestedTier,
              endpoint,
              status: 'error',
              ...(info.status !== undefined ? { note: `flex retry ${info.attempt}: ${info.reason} (HTTP ${info.status})` } : { note: `flex retry ${info.attempt}: ${info.reason}` }),
            });
          },
        });
        response = flex.result;
        effectiveTier = flex.effectiveTier;
      } else {
        response = await callOnce(requestedTier, 1);
      }
    } catch (error) {
      this.writeAudit(brSp, {
        operation: 'responses',
        requestedModel,
        effectiveModel,
        serviceTier: requestedTier,
        endpoint,
        status: 'error',
        note: MaritacaClient.errorMessage(error),
      });
      throw error;
    }

    const usage = MaritacaClient.normalizeUsage((response as unknown as { usage?: unknown }).usage);
    const costBrl =
      usage !== undefined
        ? calculateCostBrl({ model: effectiveModel, usage, serviceTier: effectiveTier }).totalCost
        : undefined;
    this.writeAudit(brSp, {
      operation: 'responses',
      requestedModel,
      effectiveModel,
      serviceTier: requestedTier,
      endpoint,
      status: effectiveTier === requestedTier ? 'ok' : 'fallback',
      ...(usage !== undefined ? { usage } : {}),
      ...(costBrl !== undefined ? { costBrl } : {}),
    });
    return response;
  }

  /**
   * Chamada em streaming SSE. Encaminha os eventos de interesse para os
   * handlers e retorna o resultado agregado. Em `response.failed`, invoca
   * `onFailed` e lança `MaritacaApiError`.
   *
   * No Flex, apenas a abertura do stream é retentada (429/fila/timeout);
   * depois que chunks começam a chegar, erros NÃO são retentados — o cache
   * de prefixo e a ordem dos eventos seriam violados por um restart cego.
   */
  async streamResponse(
    options: CreateResponseOptions,
    handlers: StreamHandlers = {},
  ): Promise<StreamResult> {
    const brSp = options.brSp ?? this.brSp;
    if (brSp && options.store === true) {
      throw new Error(
        'store: true é proibido em modo BR-SP (LGPD): nada pode persistir fora do território nacional.',
      );
    }
    const requestedModel = String(options.model);
    const effectiveModel = brSp ? enforceBrSpModel(options.model) : options.model;
    const requestedTier: ServiceTier = options.serviceTier ?? 'standard';
    const endpoint =
      this.resolvedBaseUrl.length > 0 ? `${this.resolvedBaseUrl}/responses` : 'responses';

    const openStream = (tier: ServiceTier, _attempt: number) => {
      const body = { ...buildRequestParams({ ...options, model: effectiveModel, serviceTier: tier }), stream: true };
      return this.openai.responses.create(
        body as unknown as OpenAI.Responses.ResponseCreateParamsStreaming,
      );
    };

    let stream: Awaited<ReturnType<typeof openStream>>;
    let effectiveTier: ServiceTier = requestedTier;
    try {
      if (requestedTier === 'flex') {
        const flex = await withFlexRetry(openStream, {
          serviceTier: 'flex',
          maxRetries: this.flexMaxRetries,
          fallbackToStandard: this.flexFallback,
          sleep: this.sleepFn,
          random: this.randomFn,
          onRetry: (info) => {
            this.writeAudit(brSp, {
              operation: 'responses',
              requestedModel,
              effectiveModel,
              serviceTier: requestedTier,
              endpoint,
              status: 'error',
              ...(info.status !== undefined ? { note: `flex retry ${info.attempt}: ${info.reason} (HTTP ${info.status})` } : { note: `flex retry ${info.attempt}: ${info.reason}` }),
            });
          },
        });
        stream = flex.result;
        effectiveTier = flex.effectiveTier;
      } else {
        stream = await openStream(requestedTier, 1);
      }
    } catch (error) {
      this.writeAudit(brSp, {
        operation: 'responses',
        requestedModel,
        effectiveModel,
        serviceTier: requestedTier,
        endpoint,
        status: 'error',
        note: MaritacaClient.errorMessage(error),
      });
      throw error;
    }

    const result: StreamResult = { response: undefined, output: [], text: '', reasoningSummaryText: '' };

    try {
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
    } catch (error) {
      this.writeAudit(brSp, {
        operation: 'responses',
        requestedModel,
        effectiveModel,
        serviceTier: requestedTier,
        endpoint,
        status: 'error',
        note: MaritacaClient.errorMessage(error),
      });
      throw error;
    }

    const usage = MaritacaClient.normalizeUsage(
      (result.response as unknown as { usage?: unknown } | undefined)?.usage,
    );
    const costBrl =
      usage !== undefined
        ? calculateCostBrl({ model: effectiveModel, usage, serviceTier: effectiveTier }).totalCost
        : undefined;
    this.writeAudit(brSp, {
      operation: 'responses',
      requestedModel,
      effectiveModel,
      serviceTier: requestedTier,
      endpoint,
      status: effectiveTier === requestedTier ? 'ok' : 'fallback',
      ...(usage !== undefined ? { usage } : {}),
      ...(costBrl !== undefined ? { costBrl } : {}),
    });

    return result;
  }
}
