/**
 * Ninho — servidor ACP v1 (Agent Client Protocol) sobre stdio JSON-RPC 2.0.
 *
 * Protocolo estritamente newline-delimited JSON-RPC 2.0 em stdin/stdout:
 * - TODA resposta/notificação vai ao `stdout` como UMA linha JSON;
 * - logs de diagnóstico vão SOMENTE ao `stderr` (nunca corromper stdout).
 *
 * Métodos suportados:
 * - `initialize` — handshake (protocolo v1 + capacidades do agente);
 * - `session/new` / `session/load` — criar ou retomar sessão persistida;
 * - `session/prompt` — turno agêntico com streaming de `session/update`
 *   (thought/message chunks, tool_call/update, meter_update em BRL);
 * - `session/cancel` — aborta o turno em voo (request OU notification);
 * - `session/status` — config viva + medidor BRL;
 * - `session/set_config` / `session/set_mode` — atualiza config dinamicamente;
 * - `shutdown` — cancela turnos em voo e descarta sessões.
 *
 * Códigos de erro: -32700 parse, -32600 invalid request, -32601 method not
 * found, -32602 invalid params, -32603 internal, -32001 sessão desconhecida,
 * -32002 sessão ocupada (prompt concorrente).
 */

import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve as resolvePath } from 'node:path';
import { ensureSessionDir, resolveEffectiveModel, type ConfigOverrides, type NinhoConfig } from '../config.ts';
import { MaritacaClient } from '../provider/maritaca.ts';
import { createLocalHand } from '../hands/index.ts';
import { AgentSession, stripSessionContextHeader, type AgentSessionOptions } from '../runtime/loop.ts';
import { formatBrl, type MeterTotals } from '../session/meter.ts';
import type {
  HarnessProfile,
  MaritacaModel,
  ReasoningContext,
  ReasoningEffort,
  RiskLevel,
  ServiceTier,
  TrustMode,
  TurnTelemetry,
} from '../types.ts';

// ---------------------------------------------------------------------------
// Contratos públicos do servidor ACP
// ---------------------------------------------------------------------------

export const ACP_PROTOCOL_VERSION = 1;
export const AGENT_INFO = { name: 'ninho', version: '0.1.0' } as const;

export const AGENT_CAPABILITIES = {
  loadSession: true,
  reasoningSummary: true,
  streaming: true,
  cancellation: true,
  meter: true,
  modes: ['freehand', 'guided'],
} as const;

/** Opções de criação de sessão (params de `session/new` / `session/load`). */
export interface AcpSessionCreateOptions {
  sessionId?: string | undefined;
  cwd?: string | undefined;
  model?: MaritacaModel | undefined;
  effort?: ReasoningEffort | undefined;
  context?: ReasoningContext | undefined;
  /** Perfil explícito (`freehand`/`guided`) ou `'auto'`. */
  profile?: HarnessProfile | 'auto' | undefined;
  trust?: TrustMode | undefined;
  brSp?: boolean | undefined;
  /** `service_tier: "flex"` nesta sessão. */
  flex?: boolean | undefined;
  verifyOnStop?: boolean | undefined;
  /** `session/load`: retoma transcript + cofre do disco. */
  resume?: boolean | undefined;
}

/** Item do histórico reconstruído em `session/load` (só texto legível). */
export interface AcpHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

/** Status do medidor BRL (linha de status + totais acumulados). */
export interface AcpMeterStatus {
  statusLine: string;
  totals: MeterTotals;
}

/** Callbacks de progresso de UM turno, traduzidos em notificações `session/update`. */
export interface AcpTurnHandlers {
  onReasoningSummaryDelta?: ((delta: string) => void) | undefined;
  onReasoningTextDelta?: ((delta: string) => void) | undefined;
  onTextDelta?: ((delta: string) => void) | undefined;
  onToolCall?:
    | ((info: { callId: string; name: string; command?: string | undefined; risk?: RiskLevel | undefined }) => void)
    | undefined;
  onToolCallUpdate?:
    | ((info: {
        callId: string;
        status: 'completed' | 'denied' | 'error';
        outputPreview?: string | undefined;
        durationMs?: number | undefined;
      }) => void)
    | undefined;
  onStepTelemetry?: ((telemetry: TurnTelemetry) => void) | undefined;
}

export interface AcpTurnResult {
  stopReason: 'end_turn' | 'cancelled' | 'max_steps';
  text: string;
}

/**
 * Sessão gerenciada pelo ACP: abstração mínima sobre `AgentSession` para que
 * o protocolo rode 100% offline com mocks (e sobre a sessão real em produção).
 */
export interface AcpManagedSession {
  readonly sessionId: string;
  /** Modelo solicitado (antes do sufixo `-br-sp`). */
  readonly model: MaritacaModel;
  /** Modelo efetivo (com `-br-sp` quando a soberania está ativa). */
  readonly effectiveModel: MaritacaModel;
  readonly effort: ReasoningEffort;
  readonly context: ReasoningContext;
  readonly profile: HarnessProfile;
  readonly trust: TrustMode;
  readonly brSp: boolean;
  readonly serviceTier: ServiceTier;
  meterStatus(): AcpMeterStatus;
  /** Histórico legível user/assistant do transcript (para `session/load`). */
  history(): AcpHistoryItem[];
  setConfig(changes: {
    model?: MaritacaModel | undefined;
    effort?: ReasoningEffort | undefined;
    context?: ReasoningContext | undefined;
    profile?: HarnessProfile | 'auto' | undefined;
    trust?: TrustMode | undefined;
  }): void;
  runTurn(
    prompt: string,
    handlers: AcpTurnHandlers,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<AcpTurnResult>;
  dispose(): Promise<void>;
}

/** Fábrica de sessões injetável (padrão: `AgentSession` real via `runtime/loop.ts`). */
export type AcpSessionFactory = (
  opts: AcpSessionCreateOptions,
) => Promise<AcpManagedSession> | AcpManagedSession;

export interface AcpServerOptions {
  /** Config-base (defaults < global < projeto; overrides por sessão). */
  baseConfig: NinhoConfig;
  /** Diretório raiz dos workspaces de sessão (default: `process.cwd()`). */
  cwd?: string | undefined;
  /** Fábrica de sessões injetável (testes offline usam mocks). */
  sessionFactory?: AcpSessionFactory | undefined;
  /** Escrita de uma linha JSON no transporte (default: `process.stdout`). */
  writeLine?: ((jsonLine: string) => void) | undefined;
  /** Log de diagnóstico (default: `stderr`). NUNCA vai ao stdout. */
  onLog?: ((message: string) => void) | undefined;
}

// ---------------------------------------------------------------------------
// Erros JSON-RPC
// ---------------------------------------------------------------------------

export const AcpErrorCodes = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  UNKNOWN_SESSION: -32001,
  BUSY_SESSION: -32002,
} as const;

export class AcpJsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpJsonRpcError';
    this.code = code;
    this.data = data;
  }
}

// ---------------------------------------------------------------------------
// Parsing de params (tolerante, com validação estrita dos obrigatórios)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value !== 'undefined' && typeof value === 'object' && !Array.isArray(value);
}

type AcpParams = Record<string, unknown>;

function parseParams(raw: unknown): AcpParams {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) {
    throw new AcpJsonRpcError(AcpErrorCodes.INVALID_PARAMS, '`params` deve ser um objeto JSON.');
  }
  return raw;
}

function requiredString(params: AcpParams, field: string): string {
  const value = params[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new AcpJsonRpcError(AcpErrorCodes.INVALID_PARAMS, `Campo obrigatório ausente ou vazio: '${field}'.`);
  }
  return value;
}

function optionalString(params: AcpParams, field: string): string | undefined {
  const value = params[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalBool(params: AcpParams, field: string): boolean | undefined {
  const value = params[field];
  return typeof value === 'boolean' ? value : undefined;
}

function optionalEnum<T extends string>(params: AcpParams, field: string, allowed: readonly T[]): T | undefined {
  const value = params[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new AcpJsonRpcError(
      AcpErrorCodes.INVALID_PARAMS,
      `Campo '${field}' inválido: ${String(value)}. Opções: ${allowed.join(', ')}.`,
    );
  }
  return value as T;
}

const EFFORTS: readonly ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const CONTEXTS: readonly ReasoningContext[] = ['all_turns', 'current_turn'];
const TRUSTS: readonly TrustMode[] = ['ask', 'full'];
const PROFILES: readonly (HarnessProfile | 'auto')[] = ['freehand', 'guided', 'auto'];

/** `prompt`: string ou array de blocos `{ type: 'text', text }`. */
function parsePrompt(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const block of raw) {
      if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
        parts.push(block['text']);
      } else {
        throw new AcpJsonRpcError(
          AcpErrorCodes.INVALID_PARAMS,
          "Blocos de `prompt` devem ser `{ type: 'text', text: string }`.",
        );
      }
    }
    return parts.join('\n');
  }
  throw new AcpJsonRpcError(
    AcpErrorCodes.INVALID_PARAMS,
    "`prompt` deve ser uma string ou array de `{ type: 'text', text }`.",
  );
}

interface SessionParams {
  sessionId?: string | undefined;
  cwd?: string | undefined;
  model?: MaritacaModel | undefined;
  effort?: ReasoningEffort | undefined;
  context?: ReasoningContext | undefined;
  profile?: HarnessProfile | 'auto' | undefined;
  trust?: TrustMode | undefined;
  brSp?: boolean | undefined;
  flex?: boolean | undefined;
  verifyOnStop?: boolean | undefined;
  resume?: boolean | undefined;
  replay?: boolean | undefined;
}

function parseSessionParams(raw: unknown): SessionParams {
  const params = parseParams(raw);
  const model = optionalString(params, 'model');
  const out: SessionParams = {
    ...(optionalString(params, 'sessionId') !== undefined ? { sessionId: optionalString(params, 'sessionId') } : {}),
    ...(optionalString(params, 'cwd') !== undefined ? { cwd: optionalString(params, 'cwd') } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(optionalEnum(params, 'effort', EFFORTS) !== undefined ? { effort: optionalEnum(params, 'effort', EFFORTS) } : {}),
    ...(optionalEnum(params, 'context', CONTEXTS) !== undefined
      ? { context: optionalEnum(params, 'context', CONTEXTS) }
      : {}),
    ...(optionalEnum(params, 'profile', PROFILES) !== undefined
      ? { profile: optionalEnum(params, 'profile', PROFILES) }
      : {}),
    ...(optionalEnum(params, 'trust', TRUSTS) !== undefined ? { trust: optionalEnum(params, 'trust', TRUSTS) } : {}),
    ...(optionalBool(params, 'brSp') !== undefined ? { brSp: optionalBool(params, 'brSp') } : {}),
    ...(optionalBool(params, 'flex') !== undefined ? { flex: optionalBool(params, 'flex') } : {}),
    ...(optionalBool(params, 'verifyOnStop') !== undefined
      ? { verifyOnStop: optionalBool(params, 'verifyOnStop') }
      : {}),
    ...(optionalBool(params, 'resume') !== undefined ? { resume: optionalBool(params, 'resume') } : {}),
    ...(optionalBool(params, 'replay') !== undefined ? { replay: optionalBool(params, 'replay') } : {}),
  };
  return out;
}

interface AcpSetConfigChanges {
  model?: MaritacaModel | undefined;
  effort?: ReasoningEffort | undefined;
  context?: ReasoningContext | undefined;
  profile?: HarnessProfile | 'auto' | undefined;
  trust?: TrustMode | undefined;
}

interface SetConfigParams {
  sessionId: string;
  changes: AcpSetConfigChanges;
}

function parseSetConfigParams(raw: unknown): SetConfigParams {
  const params = parseParams(raw);
  const sessionId = requiredString(params, 'sessionId');
  const model = optionalString(params, 'model');
  const effort = optionalEnum(params, 'effort', EFFORTS);
  const context = optionalEnum(params, 'context', CONTEXTS);
  const profile = optionalEnum(params, 'profile', PROFILES);
  const trust = optionalEnum(params, 'trust', TRUSTS);
  const changes: AcpSetConfigChanges = {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(trust !== undefined ? { trust } : {}),
  };
  return { sessionId, changes };
}

// ---------------------------------------------------------------------------
// Adaptador padrão: AgentSession real → AcpManagedSession
// ---------------------------------------------------------------------------

const MAX_STEPS_NOTICE = '[ninho] Limite de';

/**
 * Ponte entre o `AgentSession` (runtime/loop.ts) e o contrato ACP.
 *
 * Limitação v1: `AgentSession.runTurn` não aceita `AbortSignal` — o
 * cancelamento aqui é observável no nível do protocolo (a resposta do
 * `session/prompt` resolve imediatamente com `stopReason: 'cancelled'` quando
 * o sinal dispara), mas o turno subjacente pode terminar de gravar eventos
 * pendentes no log da sessão. Mocks injetados respeitam o sinal de fato.
 */
export class AgentSessionManagedSession implements AcpManagedSession {
  readonly agent: AgentSession;
  private readonly requestedModel: MaritacaModel;
  private callCounter = 0;
  /** Handlers do turno EM VOO (as callbacks fixas do loop delegam a eles). */
  private currentHandlers: AcpTurnHandlers | undefined;

  /**
   * Constrói o `AgentSession` real com `LoopCallbacks` que delegam aos
   * handlers do turno corrente (`runTurn` do loop NÃO aceita callbacks por
   * chamada — elas são fixadas na construção da sessão).
   */
  constructor(options: AgentSessionOptions, requestedModel?: MaritacaModel | undefined) {
    this.agent = new AgentSession({
      ...options,
      callbacks: {
        onTextDelta: (delta) => this.currentHandlers?.onTextDelta?.(delta),
        onReasoningSummaryDelta: (delta) => this.currentHandlers?.onReasoningSummaryDelta?.(delta),
        onReasoningTextDelta: (delta) => this.currentHandlers?.onReasoningTextDelta?.(delta),
        onToolCall: (info) => {
          this.callCounter += 1;
          const callId = `call_${this.callCounter}`;
          this.currentHandlers?.onToolCall?.({ callId, name: 'shell', command: info.command, risk: info.risk });
          if (info.decision === 'deny') {
            this.currentHandlers?.onToolCallUpdate?.({ callId, status: 'denied' });
          }
        },
        onStepTelemetry: (telemetry) => this.currentHandlers?.onStepTelemetry?.(telemetry),
      },
    });
    this.requestedModel = requestedModel ?? options.config.model;
  }

  get sessionId(): string {
    return this.agent.sessionId;
  }

  get model(): MaritacaModel {
    return this.requestedModel;
  }

  get effectiveModel(): MaritacaModel {
    return this.agent.currentModel;
  }

  get effort(): ReasoningEffort {
    return this.agent.currentEffort;
  }

  get context(): ReasoningContext {
    return this.agent.currentContext;
  }

  get profile(): HarnessProfile {
    return this.agent.currentProfile;
  }

  get trust(): TrustMode {
    return this.agent.currentTrust;
  }

  get brSp(): boolean {
    return this.agent.brSpEnabled;
  }

  get serviceTier(): ServiceTier {
    return this.agent.currentServiceTier;
  }

  meterStatus(): AcpMeterStatus {
    const live = this.agent.meter.totals;
    if (live.turns > 0) return { statusLine: this.agent.meterLine(), totals: live };
    // Sessão retomada (sem turnos nesta encarnação): reconstrói os totais
    // acumulados do log de eventos (`turn_end`/`tool_usage` persistidos).
    const restored = this.reconstructTotalsFromEvents();
    if (restored !== undefined && restored.turns > 0) {
      return { statusLine: restoredStatusLine(restored), totals: restored };
    }
    return { statusLine: this.agent.meterLine(), totals: live };
  }

  /** Totais acumulados a partir dos eventos persistidos da sessão. */
  private reconstructTotalsFromEvents(): MeterTotals | undefined {
    let turns = 0;
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let costBrl = 0;
    let durationMs = 0;
    let toolCostBrl = 0;
    let toolCalls = 0;
    let toolInputTokens = 0;
    let toolCachedTokens = 0;
    let toolOutputTokens = 0;
    try {
      for (const event of this.agent.store.readEvents()) {
        if (event.type === 'turn_end') {
          turns += 1;
          const usage = event.telemetry.usage;
          const cost = event.telemetry.cost;
          inputTokens += usage.input_tokens;
          cachedTokens += Math.min(usage.input_tokens_details?.cached_tokens ?? 0, usage.input_tokens);
          outputTokens += usage.output_tokens;
          reasoningTokens += Math.min(
            usage.output_tokens_details?.reasoning_tokens ?? 0,
            usage.output_tokens,
          );
          costBrl += cost.totalCost;
          durationMs += event.telemetry.durationMs;
        } else if (event.type === 'tool_usage') {
          toolCalls += 1;
          toolCostBrl += event.costBrl;
          costBrl += event.costBrl;
          if (event.usage !== undefined && event.cached !== true) {
            toolInputTokens += event.usage.input_tokens;
            toolCachedTokens += Math.min(
              event.usage.input_tokens_details?.cached_tokens ?? 0,
              event.usage.input_tokens,
            );
            toolOutputTokens += event.usage.output_tokens;
          }
        }
      }
    } catch {
      return undefined; // log corrompido: melhor meter zerado que erro no load
    }
    return {
      turns,
      inputTokens,
      cachedTokens,
      outputTokens,
      reasoningTokens,
      costBrl,
      cacheHitRatio: inputTokens > 0 ? cachedTokens / inputTokens : 0,
      durationMs,
      toolCostBrl,
      toolCalls,
      toolInputTokens,
      toolCachedTokens,
      toolOutputTokens,
    };
  }

  history(): AcpHistoryItem[] {
    const items: AcpHistoryItem[] = [];
    for (const item of this.agent.transcript.items) {
      if (item.type !== 'message') continue;
      if (item.role !== 'user' && item.role !== 'assistant') continue;
      const rawText = item.content
        .map((part) => (part.type === 'input_text' || part.type === 'output_text' ? part.text : ''))
        .join('');
      const text = item.role === 'user' ? stripSessionContextHeader(rawText) : rawText;
      if (text.length > 0) items.push({ role: item.role, text });
    }
    return items;
  }

  setConfig(changes: {
    model?: MaritacaModel | undefined;
    effort?: ReasoningEffort | undefined;
    context?: ReasoningContext | undefined;
    profile?: HarnessProfile | 'auto' | undefined;
    trust?: TrustMode | undefined;
  }): void {
    if (changes.model !== undefined) this.agent.setModel(changes.model);
    if (changes.effort !== undefined) this.agent.setEffort(changes.effort);
    if (changes.context !== undefined) this.agent.setContext(changes.context);
    if (changes.profile !== undefined) this.agent.setProfile(changes.profile);
    if (changes.trust !== undefined) this.agent.setTrust(changes.trust);
  }

  async runTurn(
    prompt: string,
    handlers: AcpTurnHandlers,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<AcpTurnResult> {
    this.currentHandlers = handlers;
    const runPromise = this.agent.runTurn(prompt);
    const signal = options?.signal;
    try {
      if (signal === undefined) {
        const result = await runPromise;
        return { stopReason: this.stopReasonFrom(result.finalText), text: result.finalText };
      }

      // Cancelamento: a resposta resolve na HORA que o sinal dispara; o turno
      // subjacente (sem suporte a signal no loop) é abandonado com catch vazio.
      let cleanup = (): void => {};
      const abortPromise = new Promise<never>((_, reject) => {
        const onAbort = (): void => {
          cleanup();
          reject(new Error('A sessão foi cancelada via session/cancel.'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        cleanup = () => signal.removeEventListener('abort', onAbort);
      });
      void runPromise.catch(() => {});
      try {
        const winner = await Promise.race([runPromise, abortPromise]);
        return { stopReason: this.stopReasonFrom(winner.finalText), text: winner.finalText };
      } catch {
        return { stopReason: 'cancelled', text: '' };
      } finally {
        cleanup();
      }
    } finally {
      this.currentHandlers = undefined;
    }
  }

  /** Detecta o aviso de limite de passos anexado pelo loop ao texto final. */
  private stopReasonFrom(finalText: string): 'end_turn' | 'max_steps' {
    return finalText.includes(MAX_STEPS_NOTICE) ? 'max_steps' : 'end_turn';
  }

  async dispose(): Promise<void> {
    await this.agent.dispose();
  }
}

function generateSessionId(): string {
  const now = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `s_${now}_${rand}`;
}

function compactTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
}

/** Linha de status sintetizada para sessões retomadas (totais do disco). */
function restoredStatusLine(totals: MeterTotals): string {
  const cachePct = Math.round(totals.cacheHitRatio * 100);
  const seconds = Math.round(totals.durationMs / 1000);
  return (
    `[ninho] turno ${totals.turns}` +
    ` | in ${compactTokens(totals.inputTokens)} (cache ${cachePct}%)` +
    ` | out ${compactTokens(totals.outputTokens)}` +
    ` | R$ ${formatBrl(totals.costBrl)}` +
    ` | ${seconds}s`
  );
}

// ---------------------------------------------------------------------------
// AcpServer
// ---------------------------------------------------------------------------

type JsonRpcId = string | number | null;

interface AcpUpdate {
  type: string;
  [key: string]: unknown;
}

export class AcpServer {
  private readonly baseConfig: NinhoConfig;
  private readonly cwd: string;
  private readonly sessionFactory: AcpSessionFactory;
  private readonly writeLineFn: (jsonLine: string) => void;
  private readonly onLogFn: (message: string) => void;

  private readonly sessions = new Map<string, AcpManagedSession>();
  /** AbortController do turno em voo por sessionId (busy guard + cancel). */
  private readonly activePrompts = new Map<string, AbortController>();
  private disposed = false;

  constructor(options: AcpServerOptions) {
    this.baseConfig = options.baseConfig;
    this.cwd = resolvePath(options.cwd ?? process.cwd());
    this.sessionFactory = options.sessionFactory ?? ((opts) => this.defaultSessionFactory(opts));
    this.writeLineFn = options.writeLine ?? ((line) => process.stdout.write(`${line}\n`));
    this.onLogFn = options.onLog ?? ((message) => process.stderr.write(`${message}\n`));
  }

  // -- Transporte -----------------------------------------------------------

  /** Envia UMA linha JSON ao transporte (stdout no stdio real). */
  private send(payload: Record<string, unknown>): void {
    if (this.disposed) return;
    this.writeLineFn(JSON.stringify(payload));
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  private sendError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  private log(message: string): void {
    // Diagnóstico vai SOMENTE ao stderr: nunca corromper o canal JSON.
    this.onLogFn(`[acp] ${message}`);
  }

  /**
   * Processa UMA linha do stdin. Para `session/prompt` retorna IMEDIATAMENTE
   * (dispatch fire-and-forget): a linha seguinte (ex.: `session/cancel`) é
   * lida enquanto o turno está em voo.
   */
  async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      this.sendError(null, AcpErrorCodes.PARSE, 'Parse error: linha não é JSON válido.', {
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (!isRecord(parsed)) {
      this.sendError(null, AcpErrorCodes.INVALID_REQUEST, 'Invalid Request: payload não é um objeto.');
      return;
    }
    // id é extraído ANTES das validações: respostas de erro ecoam o id do
    // chamador quando ele está presente (JSON-RPC 2.0 §4).
    const hasId = 'id' in parsed && parsed['id'] !== undefined;
    const id: JsonRpcId = hasId ? (parsed['id'] as JsonRpcId) : null;
    if (parsed['jsonrpc'] !== '2.0') {
      this.sendError(id, AcpErrorCodes.INVALID_REQUEST, "Invalid Request: campo 'jsonrpc' deve ser '2.0'.");
      return;
    }
    const method = parsed['method'];
    if (typeof method !== 'string' || method.length === 0) {
      this.sendError(id, AcpErrorCodes.INVALID_REQUEST, "Invalid Request: campo 'method' ausente ou inválido.");
      return;
    }

    try {
      await this.dispatch(method, parsed['params'], id, hasId);
    } catch (error) {
      if (error instanceof AcpJsonRpcError) {
        this.sendError(id, error.code, error.message, error.data);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log(`erro interno em ${method}: ${message}`);
      this.sendError(id, AcpErrorCodes.INTERNAL, `Internal error: ${message}`);
    }
  }

  private async dispatch(method: string, rawParams: unknown, id: JsonRpcId, hasId: boolean): Promise<void> {
    switch (method) {
      case 'initialize': {
        const params = parseParams(rawParams);
        this.log(
          `initialize: client=${JSON.stringify(params['clientInfo'] ?? null)} protocol=${String(
            params['protocolVersion'] ?? '(ausente)',
          )}`,
        );
        this.sendResult(id, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentInfo: AGENT_INFO,
          agentCapabilities: AGENT_CAPABILITIES,
        });
        return;
      }

      case 'session/new': {
        const params = parseSessionParams(rawParams);
        const session = await this.sessionFactory({ ...params, resume: false });
        if (this.sessions.has(session.sessionId)) {
          await session.dispose();
          throw new AcpJsonRpcError(
            AcpErrorCodes.INTERNAL,
            `Sessão '${session.sessionId}' já existe neste servidor.`,
          );
        }
        this.sessions.set(session.sessionId, session);
        this.sendResult(id, {
          sessionId: session.sessionId,
          model: session.model,
          effectiveModel: session.effectiveModel,
          profile: session.profile,
          trust: session.trust,
          brSp: session.brSp,
          serviceTier: session.serviceTier,
        });
        return;
      }

      case 'session/load': {
        const params = parseSessionParams(rawParams);
        const sessionId = params.sessionId;
        if (sessionId === undefined) {
          throw new AcpJsonRpcError(AcpErrorCodes.INVALID_PARAMS, "Campo obrigatório ausente: 'sessionId'.");
        }
        const existing = this.sessions.get(sessionId);
        if (existing === undefined) {
          const sessionDir = this.persistedSessionDir(sessionId);
          if (!existsSync(sessionDir)) {
            throw new AcpJsonRpcError(
              AcpErrorCodes.UNKNOWN_SESSION,
              `Sessão '${sessionId}' não existe nem em memória nem no disco de ${this.cwd}.`,
            );
          }
          const created = await this.sessionFactory({ ...params, sessionId, resume: true });
          if (created.sessionId !== sessionId) {
            await created.dispose();
            throw new AcpJsonRpcError(
              AcpErrorCodes.INTERNAL,
              `Fábrica devolveu sessão '${created.sessionId}' em vez de '${sessionId}'.`,
            );
          }
          this.sessions.set(sessionId, created);
        }
        const session = this.sessions.get(sessionId)!;
        const history = session.history();
        if (params.replay === true) {
          for (const item of history) {
            if (item.role === 'assistant') {
              this.sendSessionUpdate(sessionId, { type: 'agent_message_chunk', text: item.text });
            }
          }
        }
        this.sendResult(id, {
          sessionId,
          history,
          meter: session.meterStatus(),
        });
        return;
      }

      case 'session/prompt': {
        // NÃO aguardar o turno: retornar já para ler a próxima linha do stdin.
        const params = parseParams(rawParams);
        const sessionId = requiredString(params, 'sessionId');
        const prompt = parsePrompt(params['prompt']);
        const session = this.requireSession(sessionId);
        if (this.activePrompts.has(sessionId)) {
          throw new AcpJsonRpcError(
            AcpErrorCodes.BUSY_SESSION,
            `Sessão '${sessionId}' está ocupada: outro session/prompt está em voo.`,
          );
        }
        const controller = new AbortController();
        this.activePrompts.set(sessionId, controller);
        void this.runPromptTurn(session, prompt, controller, id);
        return;
      }

      case 'session/cancel': {
        const params = parseParams(rawParams);
        const sessionId = requiredString(params, 'sessionId');
        const controller = this.activePrompts.get(sessionId);
        let cancelled = false;
        if (controller !== undefined) {
          controller.abort();
          cancelled = true;
          this.log(`session/cancel: sinal enviado à sessão ${sessionId}`);
        }
        // Notification (sem id) não recebe resposta; request responde.
        if (hasId) this.sendResult(id, { cancelled });
        return;
      }

      case 'session/status': {
        const params = parseParams(rawParams);
        const sessionId = requiredString(params, 'sessionId');
        const session = this.requireSession(sessionId);
        this.sendResult(id, {
          sessionId,
          model: session.model,
          effectiveModel: session.effectiveModel,
          effort: session.effort,
          context: session.context,
          profile: session.profile,
          trust: session.trust,
          brSp: session.brSp,
          serviceTier: session.serviceTier,
          meter: session.meterStatus(),
        });
        return;
      }

      case 'session/set_config':
      case 'session/set_mode': {
        const params = parseSetConfigParams(rawParams);
        const session = this.requireSession(params.sessionId);
        session.setConfig(params.changes);
        this.sendResult(id, {
          sessionId: session.sessionId,
          model: session.model,
          effectiveModel: session.effectiveModel,
          effort: session.effort,
          context: session.context,
          profile: session.profile,
          trust: session.trust,
          brSp: session.brSp,
          serviceTier: session.serviceTier,
        });
        return;
      }

      case 'shutdown': {
        await this.disposeAllSessions();
        this.sendResult(id, { ok: true });
        return;
      }

      default:
        throw new AcpJsonRpcError(AcpErrorCodes.METHOD_NOT_FOUND, `Método desconhecido: ${method}`);
    }
  }

  private requireSession(sessionId: string): AcpManagedSession {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new AcpJsonRpcError(AcpErrorCodes.UNKNOWN_SESSION, `Sessão desconhecida: '${sessionId}'.`);
    }
    return session;
  }

  /**
   * Diretório persistido de uma sessão (mesmo layout de `ensureSessionDir`).
   * Valida o id para impedir path traversal via `session/load`.
   */
  private persistedSessionDir(sessionId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(sessionId)) {
      throw new AcpJsonRpcError(
        AcpErrorCodes.INVALID_PARAMS,
        `ID de sessão inválido: ${JSON.stringify(sessionId)}.`,
      );
    }
    return join(this.cwd, '.ninho', 'sessions', sessionId);
  }

  // -- Turno em voo (session/prompt) ---------------------------------------

  private sendSessionUpdate(sessionId: string, update: AcpUpdate): void {
    this.sendNotification('session/update', { sessionId, update });
  }

  private async runPromptTurn(
    session: AcpManagedSession,
    prompt: string,
    controller: AbortController,
    id: JsonRpcId,
  ): Promise<void> {
    const sessionId = session.sessionId;
    const emitMeter = (statusLine: string, totals: MeterTotals): void => {
      this.sendSessionUpdate(sessionId, { type: 'meter_update', statusLine, totals });
    };
    const handlers: AcpTurnHandlers = {
      onReasoningSummaryDelta: (text) => this.sendSessionUpdate(sessionId, { type: 'agent_thought_chunk', text }),
      onReasoningTextDelta: (text) => this.sendSessionUpdate(sessionId, { type: 'agent_thought_chunk', text }),
      onTextDelta: (text) => this.sendSessionUpdate(sessionId, { type: 'agent_message_chunk', text }),
      onToolCall: (info) =>
        this.sendSessionUpdate(sessionId, {
          type: 'tool_call',
          callId: info.callId,
          name: info.name,
          ...(info.command !== undefined ? { command: info.command } : {}),
          ...(info.risk !== undefined ? { risk: info.risk } : {}),
        }),
      onToolCallUpdate: (info) =>
        this.sendSessionUpdate(sessionId, {
          type: 'tool_call_update',
          callId: info.callId,
          status: info.status,
          ...(info.outputPreview !== undefined ? { outputPreview: info.outputPreview } : {}),
          ...(info.durationMs !== undefined ? { durationMs: info.durationMs } : {}),
        }),
      onStepTelemetry: (telemetry: TurnTelemetry) => {
        const status = session.meterStatus();
        void telemetry;
        emitMeter(status.statusLine, status.totals);
      },
    };

    try {
      const result = await session.runTurn(prompt, handlers, { signal: controller.signal });
      const meter = session.meterStatus();
      emitMeter(meter.statusLine, meter.totals);
      this.sendResult(id, {
        sessionId,
        stopReason: result.stopReason,
        text: result.text,
        meter: { statusLine: meter.statusLine, totals: meter.totals },
      });
    } catch (error) {
      if (controller.signal.aborted) {
        // Cancelado via session/cancel: responder como turno abortado.
        const meter = session.meterStatus();
        this.sendResult(id, {
          sessionId,
          stopReason: 'cancelled',
          text: '',
          meter: { statusLine: meter.statusLine, totals: meter.totals },
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log(`session/prompt falhou na sessão ${sessionId}: ${message}`);
      this.sendError(id, AcpErrorCodes.INTERNAL, `Internal error: ${message}`);
    } finally {
      this.activePrompts.delete(sessionId);
    }
  }

  // -- Ciclo de vida --------------------------------------------------------

  /**
   * Executa o servidor sobre stdio (stdin → linhas JSON, stdout → respostas).
   * Cada linha é despachada com `handleLine`; `session/prompt` não bloqueia a
   * leitura das linhas seguintes. EOF/SIGINT/SIGTERM → `dispose()`.
   */
  async run(options?: { signals?: boolean | undefined }): Promise<void> {
    const useSignals = options?.signals ?? true;
    const onSignal = (): void => {
      void this.dispose();
    };
    if (useSignals) {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }
    const rl = createInterface({ input: process.stdin, terminal: false });
    try {
      for await (const line of rl) {
        if (this.disposed) break;
        await this.handleLine(line);
      }
    } finally {
      rl.close();
      if (useSignals) {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
      }
      await this.dispose();
    }
  }

  /**
   * Cancela turnos em voo, descarta TODAS as sessões e encerra o servidor
   * (stdin EOF / SIGINT / SIGTERM / `shutdown`). Idempotente.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.disposeAllSessions();
  }

  /** Cancela prompts em voo e descarta todas as sessões (mapa fica vazio). */
  private async disposeAllSessions(): Promise<void> {
    for (const controller of this.activePrompts.values()) {
      controller.abort();
    }
    // Dá um microturno ao event loop para as promessas abortadas resolverem.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    this.activePrompts.clear();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) {
      try {
        await session.dispose();
      } catch (error) {
        this.log(`falha ao descartar sessão ${session.sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`);
      }
    }
  }

  // -- Fábrica padrão (AgentSession real) -----------------------------------

  private async defaultSessionFactory(opts: AcpSessionCreateOptions): Promise<AcpManagedSession> {
    const cwd = resolvePath(opts.cwd ?? this.cwd);
    // O baseConfig já é o config resolvido (defaults < global < projeto < env
    // < CLI, feito pelo entrypoint); as sessões apenas aplicam overrides
    // ACP sobre ele — sem reler arquivos de config por sessão.
    const overrides: ConfigOverrides = {};
    if (opts.model !== undefined) overrides.model = opts.model;
    if (opts.effort !== undefined) overrides.reasoningEffort = opts.effort;
    if (opts.context !== undefined) overrides.reasoningContext = opts.context;
    if (opts.trust !== undefined) overrides.trust = opts.trust;
    if (opts.profile !== undefined) {
      if (opts.profile === 'auto') {
        overrides.autoProfile = true;
      } else {
        overrides.profile = opts.profile;
        overrides.autoProfile = false;
      }
    }
    if (opts.verifyOnStop !== undefined) overrides.verifyOnStop = opts.verifyOnStop;

    const config: NinhoConfig = { ...this.baseConfig, ...overrides };
    const brSp = opts.brSp ?? false;
    const requestedModel = opts.model ?? config.model;
    const effectiveConfig = { ...config, model: resolveEffectiveModel(config.model, brSp) };
    const serviceTier: ServiceTier | undefined = opts.flex === true ? 'flex' : undefined;
    const sessionId = opts.sessionId ?? generateSessionId();
    const sessionDir = ensureSessionDir(cwd, sessionId);

    const client = new MaritacaClient({
      apiKey: effectiveConfig.apiKey,
      baseUrl: effectiveConfig.baseUrl,
      brSp,
      flexFallback: effectiveConfig.flexFallback,
      flexMaxRetries: effectiveConfig.flexMaxRetries,
    });
    const hand = createLocalHand({
      workspaceDir: cwd,
      sessionDir,
      maxOutputChars: effectiveConfig.maxOutputChars,
      defaultTimeoutS: effectiveConfig.defaultTimeoutS,
    });
    return new AgentSessionManagedSession(
      {
        config: effectiveConfig,
        workspaceDir: cwd,
        sessionId,
        client,
        hand,
        interactive: false, // headless: risco alto é negado pela política
        ...(serviceTier !== undefined ? { serviceTier } : {}),
        brSp,
        resume: opts.resume === true,
      },
      requestedModel,
    );
  }
}

// ---------------------------------------------------------------------------
// Entrypoint stdio (`ninho acp`)
// ---------------------------------------------------------------------------

/** Sobe o servidor ACP v1 sobre stdin/stdout do processo atual. */
export async function runAcpStdioServer(options: AcpServerOptions): Promise<void> {
  const server = new AcpServer(options);
  await server.run();
}
