import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enforceBrSpModel, BrSpAuditLogger } from '../../src/provider/audit.ts';
import { flexFailureReason, withFlexRetry } from '../../src/provider/flex.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import type { CustomFetch } from '../../src/provider/maritaca.ts';
import type { ServiceTier } from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-flex-brsp-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const fastSleep = async (): Promise<void> => {}; // injectable: zero espera real
const one = (): number => 1;

function httpError(status: number, message: string): Error {
  const error = new Error(message) as Error & { status?: number };
  error.status = status;
  return error;
}

// ---------------------------------------------------------------------------
// enforceBrSpModel
// ---------------------------------------------------------------------------

describe('enforceBrSpModel', () => {
  test('aplica -br-sp em todos os modelos conhecidos', () => {
    expect(enforceBrSpModel('S5')).toBe('S5-br-sp');
    expect(enforceBrSpModel('S5-nano')).toBe('S5-nano-br-sp');
    expect(enforceBrSpModel('sabia-4-thinking')).toBe('sabia-4-thinking-br-sp');
    expect(enforceBrSpModel('sabia-4')).toBe('sabia-4-br-sp');
    expect(enforceBrSpModel('sabiazinho-4')).toBe('sabiazinho-4-br-sp');
  });

  test('nunca duplica o sufixo', () => {
    for (const model of ['S5', 'sabia-4-thinking', 'sabiazinho-4'] as const) {
      const once = enforceBrSpModel(model);
      expect(enforceBrSpModel(once)).toBe(once);
    }
    expect(enforceBrSpModel('S5-br-sp')).toBe('S5-br-sp');
  });
});

// ---------------------------------------------------------------------------
// withFlexRetry
// ---------------------------------------------------------------------------

describe('withFlexRetry', () => {
  test('tier standard roda uma única vez, sem overhead de Flex', async () => {
    let calls = 0;
    const result = await withFlexRetry(async () => {
      calls += 1;
      return 'ok';
    }, { serviceTier: 'standard' });
    expect(result).toEqual({ result: 'ok', effectiveTier: 'standard', attempts: 1, fellBackToStandard: false });
    expect(calls).toBe(1);
  });

  test('flex: 429 na 1ª tentativa, sucesso na 2ª, com backoff exponencial + jitter', async () => {
    const tiers: ServiceTier[] = [];
    const retries: Array<{ attempt: number; delayMs: number; status?: number; reason: string }> = [];
    let calls = 0;

    const result = await withFlexRetry(async (tier, attempt) => {
      tiers.push(tier);
      calls += 1;
      if (attempt === 1) throw httpError(429, 'rate limited');
      return `ok-${attempt}`;
    }, {
      serviceTier: 'flex',
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      maxRetries: 3,
      sleep: fastSleep,
      random: one, // jitter máximo: delay = exponential * (0.5 + 0.5·1)
      onRetry: (info) => retries.push(info),
    });

    expect(calls).toBe(2);
    expect(result).toEqual({ result: 'ok-2', effectiveTier: 'flex', attempts: 2, fellBackToStandard: false });
    expect(tiers).toEqual(['flex', 'flex']);
    // random = 1 → delay = min(maxDelay, base·2^(attempt-1)) = 100·2^0 = 100
    expect(retries).toEqual([{ attempt: 1, delayMs: 100, status: 429, reason: 'http_429' }]);
  });

  test('flex: backoff dobra entre tentativas (attempt 2 → 200ms com base 100)', async () => {
    const retries: Array<{ delayMs: number }> = [];
    await withFlexRetry(async (_tier, attempt) => {
      if (attempt <= 2) throw httpError(429, 'rate limited');
      return 'ok';
    }, {
      serviceTier: 'flex',
      baseDelayMs: 100,
      maxRetries: 3,
      sleep: fastSleep,
      random: one,
      onRetry: (info) => retries.push({ delayMs: info.delayMs }),
    });
    expect(retries.map((r) => r.delayMs)).toEqual([100, 200]);
  });

  test('flex: esgota retentativas e cai para standard (fallback uma única vez)', async () => {
    const tiers: ServiceTier[] = [];
    const fallbacks: Array<{ reason: string; attempts: number }> = [];

    const result = await withFlexRetry(async (tier) => {
      tiers.push(tier);
      if (tier === 'flex') throw httpError(429, 'queue full');
      return 'via-standard';
    }, {
      serviceTier: 'flex',
      maxRetries: 2,
      sleep: fastSleep,
      random: one,
      onFallback: (info) => fallbacks.push(info),
    });

    expect(result.effectiveTier).toBe('standard');
    expect(result.fellBackToStandard).toBe(true);
    expect(result.result).toBe('via-standard');
    expect(result.attempts).toBe(4); // 3 tentativas flex + 1 standard
    expect(tiers).toEqual(['flex', 'flex', 'flex', 'standard']);
    expect(fallbacks).toEqual([{ reason: 'http_429', attempts: 3 }]);
  });

  test('flex: com fallback desativado, propaga o erro ao esgotar', async () => {
    let calls = 0;
    expect(
      withFlexRetry(async () => {
        calls += 1;
        throw httpError(503, 'overloaded');
      }, { serviceTier: 'flex', maxRetries: 2, fallbackToStandard: false, sleep: fastSleep, random: one }),
    ).rejects.toThrow('overloaded');
    // 1 tentativa inicial + 2 retentativas
    expect(calls).toBe(3);
  });

  test('flex: erro não-retentável (400) propaga sem retentativa', async () => {
    let calls = 0;
    expect(
      withFlexRetry(async () => {
        calls += 1;
        throw httpError(400, 'invalid request');
      }, { serviceTier: 'flex', maxRetries: 3, sleep: fastSleep, random: one }),
    ).rejects.toThrow('invalid request');
    expect(calls).toBe(1);
  });

  test('classificação: timeout e fila são retentáveis; 400 não é', () => {
    expect(flexFailureReason(httpError(429, 'x'))).toBe('http_429');
    expect(flexFailureReason(httpError(503, 'x'))).toBe('http_503');
    expect(flexFailureReason(httpError(529, 'x'))).toBe('http_529');
    expect(flexFailureReason(new Error('Request timed out.'))).toBe('timeout');
    expect(flexFailureReason(new Error('queued behind capacity'))).toBe('queue');
    expect(flexFailureReason(httpError(400, 'x'))).toBeUndefined();
    expect(flexFailureReason(new Error('boom'))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// MaritacaClient: BR-SP + Flex + auditoria (fetch mockado, 100% offline)
// ---------------------------------------------------------------------------

const apiResponsePayload = {
  id: 'resp_1',
  object: 'response',
  created_at: 1_700_000_000,
  status: 'completed',
  model: 'S5-br-sp',
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pensou' }], content: [] },
    { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Olá!', annotations: [] }] },
  ],
  usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 90 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 120 },
  error: null,
} as const;

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function sseResponse(): Response {
  const encoder = new TextEncoder();
  const events = [
    { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Olá!' },
    { type: 'response.completed', response: apiResponsePayload },
  ];
  const payload = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('MaritacaClient BR-SP + Flex', () => {
  test('brSp transforma o modelo, trava store:false e grava auditoria JSONL sem segredos', async () => {
    const captured: CapturedRequest[] = [];
    const fetchMock: CustomFetch = async (url, init) => {
      captured.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return jsonResponse(apiResponsePayload);
    };
    const sessionDir = tempDir();
    const auditLogger = new BrSpAuditLogger(sessionDir, 'sess-test');
    const client = new MaritacaClient({
      apiKey: 'test-key-secreta',
      baseUrl: 'https://chat.maritaca.ai/api',
      fetch: fetchMock,
      maxRetries: 0,
      brSp: true,
      auditLogger,
    });

    const response = await client.createResponse({ model: 'S5', input: [] });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://chat.maritaca.ai/api/v1/responses');
    expect(captured[0]?.body['model']).toBe('S5-br-sp');
    expect(captured[0]?.body['store']).toBe(false);

    const file = readFileSync(join(sessionDir, 'audit-br-sp.jsonl'), 'utf8');
    const lines = file.trim().split('\n');
    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(1);
    const entry = entries[0] ?? {};
    expect(entry['operation']).toBe('responses');
    expect(entry['requestedModel']).toBe('S5');
    expect(entry['effectiveModel']).toBe('S5-br-sp');
    expect(entry['store']).toBe(false);
    expect(entry['brSpEnforced']).toBe(true);
    expect(entry['endpoint']).toBe('https://chat.maritaca.ai/api/v1/responses');
    expect(entry['status']).toBe('ok');
    expect(entry['sessionId']).toBe('sess-test');
    expect(typeof entry['costBrl']).toBe('number');
    // Nenhuma chave secreta na trilha:
    expect(file).not.toContain('test-key-secreta');
    expect(file).not.toContain('authorization');
    expect(response).toBeDefined();
  });

  test('brSp rejeita store:true com erro explícito', async () => {
    const client = new MaritacaClient({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      maxRetries: 0,
      brSp: true,
    });
    expect(client.createResponse({ model: 'S5', input: [], store: true })).rejects.toThrow('store: true');
    // e buildRequestParams também trava fora do BR-SP:
    expect(client.createResponse({ model: 'S5', input: [], store: true, brSp: false })).rejects.toThrow('store: true');
  });

  test('flex via cliente: 429 → 429 → sucesso com sleep injetado', async () => {
    const captured: CapturedRequest[] = [];
    const fetchMock: CustomFetch = async (url, init) => {
      captured.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      if (captured.length <= 2) return jsonResponse({ error: { message: 'rate limited' } }, 429);
      return jsonResponse(apiResponsePayload);
    };
    const sessionDir = tempDir();
    const auditLogger = new BrSpAuditLogger(sessionDir);
    const client = new MaritacaClient({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      fetch: fetchMock,
      maxRetries: 0, // retentativa do Flex é nossa, não do SDK
      brSp: true,
      auditLogger,
      sleep: fastSleep,
      random: one,
    });

    const response = await client.createResponse({ model: 'S5', input: [], serviceTier: 'flex' });
    expect(captured).toHaveLength(3);
    for (const request of captured) expect(request.body['service_tier']).toBe('flex');

    const entries = readFileSync(auditLogger.filePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    // 2 erros + 1 ok (requestedTier flex em todas):
    expect(entries.map((e) => e['status'])).toEqual(['error', 'error', 'ok']);
    expect(entries.every((e) => e['serviceTier'] === 'flex')).toBe(true);
    expect(response).toBeDefined();
  });

  test('flex via cliente: esgota, cai para standard e audita status fallback', async () => {
    const captured: CapturedRequest[] = [];
    const fetchMock: CustomFetch = async (url, init) => {
      captured.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      if (captured.length <= 2) return jsonResponse({ error: { message: 'queue full' } }, 429);
      return jsonResponse(apiResponsePayload);
    };
    const sessionDir = tempDir();
    const auditLogger = new BrSpAuditLogger(sessionDir);
    const client = new MaritacaClient({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      fetch: fetchMock,
      maxRetries: 0,
      brSp: true,
      auditLogger,
      flexMaxRetries: 1,
      sleep: fastSleep,
      random: one,
    });

    const response = await client.createResponse({ model: 'S5-nano', input: [], serviceTier: 'flex' });
    expect(captured).toHaveLength(3); // 2 flex (1 + 1 retry) + 1 standard
    expect(captured[0]?.body['service_tier']).toBe('flex');
    expect(captured[2]?.body['service_tier']).toBeUndefined(); // standard não envia service_tier

    const entries = readFileSync(auditLogger.filePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries[entries.length - 1]?.['status']).toBe('fallback');
    expect(entries[entries.length - 1]?.['effectiveModel']).toBe('S5-nano-br-sp');
    expect(response).toBeDefined();
  });

  test('streamResponse no Flex: retenta apenas a abertura (429 antes de qualquer chunk)', async () => {
    const captured: CapturedRequest[] = [];
    const fetchMock: CustomFetch = async (url, init) => {
      captured.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      if (captured.length === 1) return jsonResponse({ error: { message: 'rate limited' } }, 429);
      return sseResponse();
    };
    const client = new MaritacaClient({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      fetch: fetchMock,
      maxRetries: 0,
      sleep: fastSleep,
      random: one,
    });

    const result = await client.streamResponse({ model: 'S5', input: [], serviceTier: 'flex' });
    expect(captured).toHaveLength(2);
    expect(result.text).toBe('Olá!');
    expect(result.response?.status).toBe('completed');
    expect(result.response?.model).toBe('S5-br-sp'); // payload mockado já vem como -br-sp
  });
});
