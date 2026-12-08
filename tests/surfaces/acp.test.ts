/**
 * Testes offline de protocolo do servidor ACP v1 (src/surfaces/acp.ts).
 *
 * 100% offline: sessões mock implementam `AcpManagedSession`; o teste de
 * reload usa um `AgentSession` REAL (runtime/loop.ts) sobre um
 * `MaritacaClient` com mock do SDK `openai`, em workspace temporário.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import type { AgentSessionOptions } from '../../src/runtime/loop.ts';
import type { Hand } from '../../src/types.ts';
import type { TurnTelemetry } from '../../src/types.ts';
import {
  AGENT_CAPABILITIES,
  AGENT_INFO,
  ACP_PROTOCOL_VERSION,
  AcpServer,
  AcpErrorCodes,
  AgentSessionManagedSession,
  type AcpHistoryItem,
  type AcpManagedSession,
  type AcpMeterStatus,
  type AcpSessionCreateOptions,
  type AcpTurnHandlers,
  type AcpTurnResult,
} from '../../src/surfaces/acp.ts';

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'ninho-acp-'));
}

interface WrittenMessage {
  [key: string]: unknown;
}

/** Servidor de teste com transporte em memória. */
function makeServer(options: {
  sessionFactory: AcpServerOptionsFactory;
  cwd?: string | undefined;
  baseConfig?: Partial<typeof DEFAULT_CONFIG> | undefined;
}): { server: AcpServer; lines: WrittenMessage[] } {
  const lines: WrittenMessage[] = [];
  const server = new AcpServer({
    baseConfig: { ...DEFAULT_CONFIG, apiKey: 'test-key', ...options.baseConfig },
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    sessionFactory: options.sessionFactory,
    writeLine: (line) => lines.push(JSON.parse(line) as WrittenMessage),
    onLog: () => {},
  });
  return { server, lines };
}

type AcpServerOptionsFactory = (opts: AcpSessionCreateOptions) => Promise<AcpManagedSession> | AcpManagedSession;

function send(server: AcpServer, message: Record<string, unknown>): Promise<void> {
  return server.handleLine(JSON.stringify(message));
}

function responseFor(lines: WrittenMessage[], id: unknown): Record<string, unknown> | undefined {
  const found = lines.find((line) => line['id'] === id && ('result' in line || 'error' in line));
  return found as Record<string, unknown> | undefined;
}

function notificationUpdates(lines: WrittenMessage[]): Array<{ sessionId: unknown; update: Record<string, unknown> }> {
  return lines
    .filter((line) => line['method'] === 'session/update')
    .map((line) => line['params'] as { sessionId: unknown; update: Record<string, unknown> });
}

async function waitFor<T>(fn: () => T | undefined, what: string, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timeout aguardando ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// Sessão mock (protocolo puro, offline)
// ---------------------------------------------------------------------------

const FAKE_TELEMETRY: TurnTelemetry = {
  turn: 1,
  model: 'S5',
  contextTokens: 1_000,
  contextLimit: 1_000_000,
  usage: {
    input_tokens: 100,
    input_tokens_details: { cached_tokens: 90 },
    output_tokens: 20,
    output_tokens_details: { reasoning_tokens: 10 },
    total_tokens: 120,
  },
  cost: {
    currency: 'BRL',
    inputCost: 0.00005,
    cachedInputCost: 0.0000045,
    outputCost: 0.00005,
    reasoningCost: 0.000025,
    toolCost: 0,
    extractionCost: 0,
    totalCost: 0.00013,
  },
  cacheHitRatio: 0.9,
  tier: 'standard',
  nightDiscount: false,
  brSp: false,
  durationMs: 500,
};

function fakeTotals() {
  return {
    turns: 1,
    inputTokens: 100,
    cachedTokens: 90,
    outputTokens: 20,
    reasoningTokens: 10,
    costBrl: 0.0123,
    cacheHitRatio: 0.9,
    durationMs: 500,
    toolCostBrl: 0,
    toolCalls: 0,
    toolInputTokens: 0,
    toolCachedTokens: 0,
    toolOutputTokens: 0,
  };
}

const FAKE_METER: AcpMeterStatus = {
  statusLine: '[ninho] turno 1 | ctx 1.0k/1M | in 100 (cache 90%) | out 20 (reason 10) | R$ 0,012 | 1s',
  totals: fakeTotals(),
};

/**
 * Sessão mock configurável:
 * - `script`: emite os callbacks do turno e devolve o resultado;
 * - `gate`: segura o turno aberto até `release()` (teste de busy);
 * - `abortAware`: resolve `cancelled` quando o AbortSignal dispara.
 */
class MockManagedSession implements AcpManagedSession {
  prompts: string[] = [];
  configChanges: Array<Record<string, unknown>> = [];
  disposed = false;

  private modelValue: string;
  private effortValue: 'low' | 'high' = 'low';
  private trustValue: 'ask' | 'full' = 'ask';
  private profileValue: 'freehand' | 'guided' = 'freehand';

  constructor(
    readonly sessionId: string,
    private readonly options: {
      script?: ((handlers: AcpTurnHandlers) => AcpTurnResult) | undefined;
      gate?: Promise<AcpTurnResult> | undefined;
      abortAware?: boolean | undefined;
      model?: string | undefined;
    } = {},
  ) {
    this.modelValue = options.model ?? 'S5';
  }

  get model(): string {
    return this.modelValue;
  }
  get effectiveModel(): string {
    return this.modelValue;
  }
  get effort(): 'low' | 'high' {
    return this.effortValue;
  }
  get context(): 'all_turns' {
    return 'all_turns';
  }
  get profile(): 'freehand' | 'guided' {
    return this.profileValue;
  }
  get trust(): 'ask' | 'full' {
    return this.trustValue;
  }
  get brSp(): boolean {
    return false;
  }
  get serviceTier(): 'standard' {
    return 'standard';
  }

  meterStatus(): AcpMeterStatus {
    return FAKE_METER;
  }

  history(): AcpHistoryItem[] {
    return this.prompts.map((text) => ({ role: 'user' as const, text }));
  }

  setConfig(changes: {
    model?: string | undefined;
    effort?: 'low' | 'high' | undefined;
    context?: 'all_turns' | undefined;
    profile?: 'freehand' | 'guided' | 'auto' | undefined;
    trust?: 'ask' | 'full' | undefined;
  }): void {
    this.configChanges.push(changes);
    if (changes.model !== undefined) this.modelValue = changes.model;
    if (changes.effort !== undefined) this.effortValue = changes.effort;
    if (changes.trust !== undefined) this.trustValue = changes.trust;
    if (changes.profile !== undefined && changes.profile !== 'auto') this.profileValue = changes.profile;
  }

  runTurn(prompt: string, handlers: AcpTurnHandlers, options?: { signal?: AbortSignal | undefined }): Promise<AcpTurnResult> {
    this.prompts.push(prompt);
    if (this.options.gate !== undefined) return this.options.gate;
    if (this.options.abortAware) {
      const signal = options?.signal;
      return new Promise((resolve) => {
        const settle = (): void => resolve({ stopReason: 'cancelled', text: '' });
        if (signal !== undefined && signal.aborted) {
          settle();
          return;
        }
        signal?.addEventListener('abort', settle, { once: true });
      });
    }
    const script = this.options.script ?? (() => ({ stopReason: 'end_turn' as const, text: 'ok' }));
    return Promise.resolve(script(handlers));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

function scriptedSession(sessionId: string): MockManagedSession {
  return new MockManagedSession(sessionId, {
    script: (handlers) => {
      handlers.onReasoningSummaryDelta?.('Analisando o pedido');
      handlers.onReasoningTextDelta?.('raciocínio aberto');
      handlers.onTextDelta?.('Olá');
      handlers.onToolCall?.({ callId: 'call_1', name: 'shell', command: 'bun test', risk: 'low' });
      handlers.onToolCallUpdate?.({ callId: 'call_1', status: 'completed', outputPreview: '3 passed', durationMs: 120 });
      handlers.onStepTelemetry?.(FAKE_TELEMETRY);
      return { stopReason: 'end_turn', text: 'Olá, mundo' };
    },
  });
}

// ---------------------------------------------------------------------------
// Handshake e erros de protocolo
// ---------------------------------------------------------------------------

describe('AcpServer — handshake e erros JSON-RPC', () => {
  test('initialize devolve protocolo v1 + capacidades', async () => {
    const { server, lines } = makeServer({ sessionFactory: () => new MockManagedSession('s1') });
    await send(server, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const response = responseFor(lines, 1);
    expect(response).toBeDefined();
    expect(response!['result']).toEqual({
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentInfo: AGENT_INFO,
      agentCapabilities: AGENT_CAPABILITIES,
    });
    expect(AGENT_INFO.name).toBe('ninho');
    expect(AGENT_CAPABILITIES.loadSession).toBe(true);
    expect(AGENT_CAPABILITIES.meter).toBe(true);
    await server.dispose();
  });

  test('JSON inválido → -32700; request inválido → -32600; método desconhecido → -32601', async () => {
    const { server, lines } = makeServer({ sessionFactory: () => new MockManagedSession('s1') });

    await server.handleLine('isto não é json {');
    const parseError = responseFor(lines, null);
    expect(parseError).toBeDefined();
    expect((parseError!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.PARSE);

    await send(server, { id: 2, method: 'initialize' }); // sem jsonrpc
    const invalid = responseFor(lines, 2);
    expect((invalid!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.INVALID_REQUEST);

    await send(server, { jsonrpc: '2.0', id: 3, method: 'metodo/que/não/existe' });
    const notFound = responseFor(lines, 3);
    expect((notFound!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.METHOD_NOT_FOUND);
    await server.dispose();
  });

  test('session/prompt em sessão desconhecida → -32001; params inválidos → -32602', async () => {
    const { server, lines } = makeServer({ sessionFactory: () => new MockManagedSession('s1') });

    await send(server, { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'nope', prompt: 'oi' } });
    const unknown = responseFor(lines, 1);
    expect((unknown!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.UNKNOWN_SESSION);

    await send(server, { jsonrpc: '2.0', id: 2, method: 'session/cancel', params: {} });
    const missing = responseFor(lines, 2);
    expect((missing!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.INVALID_PARAMS);

    await send(server, { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's1', prompt: 42 } });
    const badPrompt = responseFor(lines, 3);
    expect((badPrompt!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.INVALID_PARAMS);
    await server.dispose();
  });
});

// ---------------------------------------------------------------------------
// session/new + session/prompt: streaming completo
// ---------------------------------------------------------------------------

describe('AcpServer — streaming de turno', () => {
  test('emite thought/message chunks, tool_call/update, meter_update e termina com end_turn', async () => {
    const session = scriptedSession('s_stream');
    const { server, lines } = makeServer({ sessionFactory: () => session });

    await send(server, { jsonrpc: '2.0', id: 1, method: 'session/new', params: { model: 'S5', trust: 'full' } });
    const created = responseFor(lines, 1)!;
    expect(created['result']).toEqual({
      sessionId: 's_stream',
      model: 'S5',
      effectiveModel: 'S5',
      profile: 'freehand',
      trust: 'ask',
      brSp: false,
      serviceTier: 'standard',
    });

    await send(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId: 's_stream', prompt: [{ type: 'text', text: 'escreve um teste' }] },
    });
    const final = await waitFor(() => responseFor(lines, 2), 'resposta final do prompt');
    expect(final!['result']).toMatchObject({
      sessionId: 's_stream',
      stopReason: 'end_turn',
      text: 'Olá, mundo',
    });
    const meter = (final!['result'] as Record<string, unknown>)['meter'] as AcpMeterStatus;
    expect(meter.statusLine).toContain('[ninho] turno 1');
    expect(meter.totals.costBrl).toBeGreaterThan(0);

    const updates = notificationUpdates(lines);
    const updateTypes = updates.map((u) => u.update['type']);
    expect(updateTypes).toContain('agent_thought_chunk');
    expect(updateTypes).toContain('agent_message_chunk');
    expect(updateTypes).toContain('tool_call');
    expect(updateTypes).toContain('tool_call_update');
    expect(updateTypes).toContain('meter_update');

    const thought = updates.find((u) => u.update['type'] === 'agent_thought_chunk')!;
    expect(thought.sessionId).toBe('s_stream');
    expect(thought.update['text']).toBe('Analisando o pedido');

    const message = updates.find((u) => u.update['type'] === 'agent_message_chunk')!;
    expect(message.update['text']).toBe('Olá');

    const toolCall = updates.find((u) => u.update['type'] === 'tool_call')!;
    expect(toolCall.update).toMatchObject({ callId: 'call_1', name: 'shell', command: 'bun test', risk: 'low' });

    const toolUpdate = updates.find((u) => u.update['type'] === 'tool_call_update')!;
    expect(toolUpdate.update).toMatchObject({ callId: 'call_1', status: 'completed', outputPreview: '3 passed' });

    const meterUpdate = updates.find((u) => u.update['type'] === 'meter_update')!;
    expect((meterUpdate.update['statusLine'] as string)).toContain('[ninho] turno 1');
    expect((meterUpdate.update['totals'] as Record<string, unknown>)['costBrl']).toBeGreaterThan(0);

    expect(session.prompts).toEqual(['escreve um teste']);
    await server.dispose();
  });

  test('prompt concorrente na mesma sessão → -32002 busy', async () => {
    let release!: (result?: AcpTurnResult) => void;
    const gate = new Promise<AcpTurnResult>((resolve) => {
      release = () => resolve({ stopReason: 'end_turn', text: 'liberado' });
    });
    const session = new MockManagedSession('s_busy', { gate });
    const { server, lines } = makeServer({ sessionFactory: () => session });

    await send(server, { jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await send(server, { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's_busy', prompt: 'primeiro' } });
    await send(server, { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 's_busy', prompt: 'segundo' } });

    const busy = responseFor(lines, 3);
    expect((busy!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.BUSY_SESSION);

    release();
    const first = await waitFor(() => responseFor(lines, 2), 'resposta do primeiro prompt');
    expect((first!['result'] as Record<string, unknown>)['stopReason']).toBe('end_turn');
    await server.dispose();
  });
});

// ---------------------------------------------------------------------------
// Cancelamento real no meio do turno
// ---------------------------------------------------------------------------

describe('AcpServer — cancelamento mid-turn', () => {
  test('session/cancel na linha seguinte aborta o prompt em voo → stopReason cancelled', async () => {
    const session = new MockManagedSession('s_cancel', { abortAware: true });
    const { server, lines } = makeServer({ sessionFactory: () => session });

    await send(server, { jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });

    // Enfileira o prompt (handleLine NÃO aguarda o turno) e cancela na
    // linha seguinte do stdin, com o prompt ainda em voo.
    await send(server, { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's_cancel', prompt: 'tarefa longa' } });
    await send(server, { jsonrpc: '2.0', id: 3, method: 'session/cancel', params: { sessionId: 's_cancel' } });

    const promptResponse = await waitFor(() => responseFor(lines, 2), 'resposta cancelada do prompt');
    expect((promptResponse!['result'] as Record<string, unknown>)['stopReason']).toBe('cancelled');

    const cancelResponse = responseFor(lines, 3);
    expect(cancelResponse).toBeDefined();
    expect(cancelResponse!['result']).toEqual({ cancelled: true });
    await server.dispose();
  });

  test('session/cancel como notification não responde; sem turno em voo → cancelled false', async () => {
    const session = new MockManagedSession('s_idle');
    const { server, lines } = makeServer({ sessionFactory: () => session });
    await send(server, { jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    const before = lines.length;

    await send(server, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's_idle' } });
    expect(lines.length).toBe(before); // notification: nenhuma resposta

    await send(server, { jsonrpc: '2.0', id: 2, method: 'session/cancel', params: { sessionId: 's_idle' } });
    expect(responseFor(lines, 2)!['result']).toEqual({ cancelled: false });
    await server.dispose();
  });
});

// ---------------------------------------------------------------------------
// Status e configuração dinâmica
// ---------------------------------------------------------------------------

describe('AcpServer — status e set_config/set_mode', () => {
  test('session/status devolve config + medidor; set_config aplica mudanças', async () => {
    const session = new MockManagedSession('s_cfg', { model: 'S5-nano' });
    const { server, lines } = makeServer({ sessionFactory: () => session });

    await send(server, { jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });
    await send(server, { jsonrpc: '2.0', id: 2, method: 'session/status', params: { sessionId: 's_cfg' } });
    const status = (responseFor(lines, 2)!['result'] as Record<string, unknown>);
    expect(status).toMatchObject({
      sessionId: 's_cfg',
      model: 'S5-nano',
      effectiveModel: 'S5-nano',
      effort: 'low',
      trust: 'ask',
      brSp: false,
      serviceTier: 'standard',
    });
    expect((status['meter'] as AcpMeterStatus).statusLine).toContain('[ninho] turno 1');

    await send(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_config',
      params: { sessionId: 's_cfg', model: 'S5', effort: 'high', trust: 'full' },
    });
    const updated = responseFor(lines, 3)!['result'] as Record<string, unknown>;
    expect(updated).toMatchObject({ model: 'S5', effort: 'high', trust: 'full' });
    expect(session.configChanges.at(-1)).toEqual({ model: 'S5', effort: 'high', trust: 'full' });

    // Alias session/set_mode funciona igual.
    await send(server, {
      jsonrpc: '2.0',
      id: 4,
      method: 'session/set_mode',
      params: { sessionId: 's_cfg', profile: 'guided' },
    });
    expect(responseFor(lines, 4)).toBeDefined();
    expect(session.configChanges.at(-1)).toEqual({ profile: 'guided' });
    await server.dispose();
  });

  test('session/status em sessão desconhecida → -32001; shutdown devolve ok e descarta sessões', async () => {
    const session = new MockManagedSession('s_down');
    const { server, lines } = makeServer({ sessionFactory: () => session });
    await send(server, { jsonrpc: '2.0', id: 1, method: 'session/new', params: {} });

    await send(server, { jsonrpc: '2.0', id: 2, method: 'session/status', params: { sessionId: 'ghost' } });
    expect((responseFor(lines, 2)!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.UNKNOWN_SESSION);

    await send(server, { jsonrpc: '2.0', id: 3, method: 'shutdown', params: {} });
    expect(responseFor(lines, 3)!['result']).toEqual({ ok: true });
    expect(session.disposed).toBe(true);
    await server.dispose();
  });
});

// ---------------------------------------------------------------------------
// session/load com AgentSession REAL (mock do SDK openai) + reload em novo servidor
// ---------------------------------------------------------------------------

class NoopHand implements Hand {
  readonly name = 'noop';
  async execute(): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
    return { exitCode: 0, output: '', timedOut: false, durationMs: 1 };
  }
  async dispose(): Promise<void> {}
}

/** Mock do SDK openai: um turno que responde texto direto (sem tools). */
function fakeOpenAI(text: string): OpenAI {
  return {
    responses: {
      create: async () =>
        (async function* () {
          yield {
            type: 'response.output_item.done',
            item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
          };
          yield {
            type: 'response.completed',
            response: {
              output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
              usage: {
                input_tokens: 200,
                input_tokens_details: { cached_tokens: 100 },
                output_tokens: 40,
                output_tokens_details: { reasoning_tokens: 15 },
                total_tokens: 240,
              },
            },
          };
        })(),
    },
  } as unknown as OpenAI;
}

function makeRealAgentSessionOptions(
  workspace: string,
  sessionId: string,
  replyText: string,
  resume: boolean,
): AgentSessionOptions {
  return {
    config: { ...DEFAULT_CONFIG, apiKey: 'k', model: 'S5', reasoningEffort: 'low', trust: 'full' },
    workspaceDir: workspace,
    sessionId,
    client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fakeOpenAI(replyText) }),
    hand: new NoopHand(),
    interactive: false,
    resume,
  };
}

describe('AcpServer — session/load (persistência real)', () => {
  test('turno persistido em servidor #1 é recarregado com histórico em servidor #2', async () => {
    const workspace = tempDir();
    const sessionId = 's_acp_reload';

    // Servidor #1: sessão real com mock da API; roda um turno completo.
    const server1 = new AcpServer({
      baseConfig: { ...DEFAULT_CONFIG, apiKey: 'k' },
      cwd: workspace,
      sessionFactory: () => new AgentSessionManagedSession(makeRealAgentSessionOptions(workspace, sessionId, 'resposta persistida', false)),
      writeLine: () => {},
      onLog: () => {},
    });
    await send(server1, { jsonrpc: '2.0', id: 1, method: 'session/new', params: { sessionId } });
    await send(server1, {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId, prompt: 'qual é a capital do Brasil?' },
    });
    // (resposta do turno fica em linhas que este transporte descarta; o que
    // importa é o estado persistido em .ninho/sessions/<id>/)
    await server1.dispose();

    // Servidor #2 novo: nada em memória — session/load recupera do disco.
    const lines2: WrittenMessage[] = [];
    const server2 = new AcpServer({
      baseConfig: { ...DEFAULT_CONFIG, apiKey: 'k' },
      cwd: workspace,
      sessionFactory: (opts) =>
        new AgentSessionManagedSession(
          makeRealAgentSessionOptions(workspace, opts.sessionId!, 'resposta após reload', true),
        ),
      writeLine: (line) => lines2.push(JSON.parse(line) as WrittenMessage),
      onLog: () => {},
    });

    // Sessão inexistente → -32001.
    await send(server2, { jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId: 's_nao_existe' } });
    expect((responseFor(lines2, 3)!['error'] as Record<string, unknown>)['code']).toBe(AcpErrorCodes.UNKNOWN_SESSION);

    // Reload da sessão persistida.
    await send(server2, { jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId, replay: true } });
    const loaded = responseFor(lines2, 4)!['result'] as {
      sessionId: string;
      history: AcpHistoryItem[];
      meter: AcpMeterStatus;
    };
    expect(loaded.sessionId).toBe(sessionId);
    expect(loaded.history).toEqual([
      { role: 'user', text: 'qual é a capital do Brasil?' },
      { role: 'assistant', text: 'resposta persistida' },
    ]);
    expect(loaded.meter.statusLine).toContain('[ninho] turno 1');
    expect(loaded.meter.totals.inputTokens).toBeGreaterThan(0);

    // Replay: histórico do assistente chega como agent_message_chunk.
    const updates = notificationUpdates(lines2);
    const replayChunk = updates.find((u) => u.update['type'] === 'agent_message_chunk');
    expect(replayChunk).toBeDefined();
    expect(replayChunk!.update['text']).toBe('resposta persistida');

    // Estado recarregado funciona: novo turno responde de verdade.
    await send(server2, {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId, prompt: 'e agora?' },
    });
    const afterReload = await waitFor(() => responseFor(lines2, 5), 'turno pós-reload');
    expect(afterReload!['result']).toMatchObject({ sessionId, stopReason: 'end_turn', text: 'resposta após reload' });
    await server2.dispose();
  });
});
