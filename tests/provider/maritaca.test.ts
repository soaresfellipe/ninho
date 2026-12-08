import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPromptCacheKey,
  buildRequestParams,
  extractOutputText,
  MaritacaApiError,
  MaritacaClient,
  normalizeBaseUrl,
  normalizeTools,
  stableStringify,
} from '../../src/provider/maritaca.ts';
import type { CustomFetch } from '../../src/provider/maritaca.ts';
import type {
  ResponseOutputItem,
  ToolDefinition,
} from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-maritaca-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeBaseUrl', () => {
  test('anexa /v1 ao baseUrl da Maritaca', () => {
    expect(normalizeBaseUrl('https://chat.maritaca.ai/api')).toBe('https://chat.maritaca.ai/api/v1');
  });
  test('mantém /v1 existente', () => {
    expect(normalizeBaseUrl('https://chat.maritaca.ai/api/v1')).toBe('https://chat.maritaca.ai/api/v1');
  });
  test('normaliza barras finais sem duplicar /v1', () => {
    expect(normalizeBaseUrl('https://chat.maritaca.ai/api/')).toBe('https://chat.maritaca.ai/api/v1');
    expect(normalizeBaseUrl('https://chat.maritaca.ai/api/v1/')).toBe('https://chat.maritaca.ai/api/v1');
  });
  test('ambas as formas apontam para o mesmo endpoint /v1/responses', () => {
    // O SDK anexa '/responses' ao baseURL — ver node_modules/openai/resources/responses/responses.mjs.
    const finalUrl = (raw: string) => `${normalizeBaseUrl(raw)}/responses`;
    expect(finalUrl('https://chat.maritaca.ai/api')).toBe('https://chat.maritaca.ai/api/v1/responses');
    expect(finalUrl('https://chat.maritaca.ai/api/v1')).toBe('https://chat.maritaca.ai/api/v1/responses');
  });
  test('baseUrl vazio lança erro', () => {
    expect(() => normalizeBaseUrl('   ')).toThrow();
  });
});

describe('stableStringify / normalizeTools', () => {
  test('chaves em ordem lexicográfica, arrays preservados', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, 1] } })).toBe('{"a":{"c":[3,1],"d":2},"b":1}');
  });

  test('tools ordenadas por nome com schema canonizado', () => {
    const tools: ToolDefinition[] = [
      {
        type: 'function',
        name: 'shell',
        description: 'Executa comando',
        parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_s: { type: 'number' } } },
        strict: true,
      },
      {
        type: 'function',
        name: 'read_file',
        description: 'Lê arquivo',
        parameters: { properties: { path: { type: 'string' } }, type: 'object' },
        strict: true,
      },
    ];
    const normalized = normalizeTools(tools);
    expect(normalized?.map((tool) => tool.name)).toEqual(['read_file', 'shell']);
    // A serialização da lista é determinística entre chamadas:
    expect(stableStringify(normalizeTools(tools))).toBe(stableStringify(normalizeTools([...tools].reverse())));
  });

  test('normalizeTools(undefined) → undefined', () => {
    expect(normalizeTools(undefined)).toBeUndefined();
  });
});

describe('buildRequestParams', () => {
  const base = { model: 'S5' as const, input: [] as [] };

  test('store: false sempre presente', () => {
    expect(buildRequestParams(base)).toEqual({
      model: 'S5',
      input: [],
      store: false,
    });
  });

  test('não envia temperature para S5, S5-br-sp e S5-nano', () => {
    for (const model of ['S5', 'S5-br-sp', 'S5-nano'] as const) {
      const body = buildRequestParams({ model, input: [], temperature: 0.2 });
      expect(body).not.toHaveProperty('temperature');
    }
  });

  test('envia temperature para modelos que a respeitam', () => {
    const body = buildRequestParams({ model: 'sabia-4', input: [], temperature: 0.2 });
    expect(body['temperature']).toBe(0.2);
  });

  test('effort alto sem maxOutputTokens → omitido', () => {
    const body = buildRequestParams({ ...base, reasoning: { effort: 'xhigh' } });
    expect(body).not.toHaveProperty('max_output_tokens');
  });

  test('effort alto com maxOutputTokens < 16384 → omitido', () => {
    const body = buildRequestParams({ ...base, reasoning: { effort: 'medium' }, maxOutputTokens: 8_000 });
    expect(body).not.toHaveProperty('max_output_tokens');
  });

  test('effort alto com maxOutputTokens >= 16384 → incluído', () => {
    const body = buildRequestParams({ ...base, reasoning: { effort: 'high' }, maxOutputTokens: 16_384 });
    expect(body['max_output_tokens']).toBe(16_384);
  });

  test('effort none/low aceita maxOutputTokens qualquer', () => {
    const none = buildRequestParams({ ...base, reasoning: { effort: 'none' }, maxOutputTokens: 4_000 });
    expect(none['max_output_tokens']).toBe(4_000);
    const low = buildRequestParams({ ...base, reasoning: { effort: 'low' }, maxOutputTokens: 4_000 });
    expect(low['max_output_tokens']).toBe(4_000);
  });

  test('sem reasoning, maxOutputTokens é incluído', () => {
    const body = buildRequestParams({ ...base, maxOutputTokens: 4_000 });
    expect(body['max_output_tokens']).toBe(4_000);
  });

  test('reasoning.effort/summary/context serializados', () => {
    const body = buildRequestParams({
      ...base,
      reasoning: { effort: 'xhigh', summary: 'concise', context: 'current_turn' },
    });
    expect(body['reasoning']).toEqual({ effort: 'xhigh', summary: 'concise', context: 'current_turn' });
  });

  test('textFormat vira text.format json_schema strict', () => {
    const body = buildRequestParams({
      ...base,
      textFormat: { name: 'resposta', schema: { type: 'object' } },
    });
    expect(body['text']).toEqual({
      format: { type: 'json_schema', name: 'resposta', schema: { type: 'object' }, strict: true },
    });
  });

  test('service_tier flex enviado; standard omitido', () => {
    expect(buildRequestParams({ ...base, serviceTier: 'flex' })['service_tier']).toBe('flex');
    expect(buildRequestParams({ ...base, serviceTier: 'standard' })).not.toHaveProperty('service_tier');
  });

  test('promptCacheKey vira prompt_cache_key; buildPromptCacheKey é determinístico', () => {
    const body = buildRequestParams({ ...base, promptCacheKey: 'ninho:S5:freehand:0123456789abcdef' });
    expect(body['prompt_cache_key']).toBe('ninho:S5:freehand:0123456789abcdef');
    expect(buildRequestParams({ ...base, promptCacheKey: '' })).not.toHaveProperty('prompt_cache_key');

    const toolsA: ToolDefinition[] = [
      { type: 'function', name: 'shell', description: 'd', parameters: { b: 1, a: 2 }, strict: true },
      { type: 'function', name: 'abc', description: 'x', parameters: { z: 1, y: 2 } },
    ];
    const toolsB: ToolDefinition[] = [toolsA[1]!, toolsA[0]!];
    const k1 = buildPromptCacheKey({ model: 'S5', profile: 'guided', instructions: 'inst', tools: toolsA });
    const k2 = buildPromptCacheKey({ model: 'S5', profile: 'guided', instructions: 'inst', tools: toolsB });
    const k3 = buildPromptCacheKey({ model: 'S5-nano', profile: 'guided', instructions: 'inst', tools: toolsA });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^ninho:S5:guided:[0-9a-f]{16}$/);
    expect(k1).not.toBe(k3);
  });

  test('corpo é byte-idêntico entre chamadas (cache de prefixo)', () => {
    const options = {
      ...base,
      instructions: 'Você é o Ninho.',
      tools: [
        { type: 'function' as const, name: 'shell', description: 'd', parameters: { b: 1, a: 2 }, strict: true },
        { type: 'function' as const, name: 'abc', description: 'x', parameters: { z: 1, y: 2 } },
      ],
      reasoning: { effort: 'xhigh' as const },
    };
    expect(stableStringify(buildRequestParams(options))).toBe(stableStringify(buildRequestParams(options)));
  });
});

describe('extractOutputText', () => {
  test('output[0] sendo reasoning não quebra a extração', () => {
    const output: ResponseOutputItem[] = [
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pensou' }], content: [] },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Resposta final.' }],
      },
      { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' },
    ];
    expect(extractOutputText(output)).toBe('Resposta final.');
  });

  test('múltiplas mensagens e partes são concatenadas', () => {
    const output: ResponseOutputItem[] = [
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'parte 1 ' },
          { type: 'output_text', text: 'parte 2' },
        ],
      },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'msg 2' }] },
    ];
    expect(extractOutputText(output)).toBe('parte 1 parte 2\nmsg 2');
  });

  test('sem mensagens → string vazia', () => {
    expect(extractOutputText([{ type: 'reasoning', id: 'r', summary: [], content: [] }])).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Cliente com fetch mockado (100% offline)
// ---------------------------------------------------------------------------

interface CapturedRequest {
  url: string;
  body: string;
  headers: Headers;
}

const apiResponsePayload = {
  id: 'resp_1',
  object: 'response',
  created_at: 1_700_000_000,
  status: 'completed',
  model: 'S5',
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pensou' }], content: [] },
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Olá!', annotations: [] }],
    },
  ],
  usage: {
    input_tokens: 100,
    input_tokens_details: { cached_tokens: 90 },
    output_tokens: 20,
    output_tokens_details: { reasoning_tokens: 10 },
    total_tokens: 120,
  },
  error: null,
  incomplete_details: null,
  instructions: null,
  metadata: {},
  temperature: null,
  tool_choice: 'auto',
  tools: [],
  parallel_tool_calls: true,
} as const;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(events: readonly unknown[]): Response {
  const encoder = new TextEncoder();
  const payload = events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('MaritacaClient (fetch mockado)', () => {
  test('createResponse bate em <base>/v1/responses com store:false e sem temperature', async () => {
    const captured: CapturedRequest[] = [];
    const fetchMock: CustomFetch = async (url, init) => {
      captured.push({
        url: String(url),
        body: typeof init?.body === 'string' ? init.body : '',
        headers: new Headers(init?.headers),
      });
      return jsonResponse(apiResponsePayload);
    };

    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: 'https://chat.maritaca.ai/api',
      fetch: fetchMock,
      maxRetries: 0,
    });

    const response = await client.createResponse({
      model: 'S5',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'oi' }] }],
      temperature: 0.2,
      reasoning: { effort: 'xhigh' },
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://chat.maritaca.ai/api/v1/responses');
    expect(captured[0]?.headers.get('authorization')).toBe('Bearer test-key');
    const body = JSON.parse(captured[0]?.body ?? '{}') as Record<string, unknown>;
    expect(body['store']).toBe(false);
    expect(body['model']).toBe('S5');
    expect(body).not.toHaveProperty('temperature');
    expect((body['reasoning'] as Record<string, unknown>)['effort']).toBe('xhigh');

    // output[0] é reasoning — o texto vem do item message.
    expect(extractOutputText(response.output as ResponseOutputItem[])).toBe('Olá!');
  });

  test('baseUrl já com /v1 também resolve para /v1/responses', async () => {
    const captured: CapturedRequest[] = [];
    const fetchMock: CustomFetch = async (url, init) => {
      captured.push({ url: String(url), body: String(init?.body ?? ''), headers: new Headers() });
      return jsonResponse(apiResponsePayload);
    };
    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: 'https://chat.maritaca.ai/api/v1/',
      fetch: fetchMock,
      maxRetries: 0,
    });
    await client.createResponse({ model: 'S5', input: [] });
    expect(captured[0]?.url).toBe('https://chat.maritaca.ai/api/v1/responses');
  });

  test('streamResponse parseia SSE (summary/text deltas, item done, completed)', async () => {
    const sseEvents = [
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'pensou' }], content: [] },
      },
      {
        type: 'response.reasoning_summary_text.delta',
        item_id: 'rs_1',
        output_index: 0,
        summary_index: 0,
        delta: 'pens',
      },
      {
        type: 'response.reasoning_summary_text.delta',
        item_id: 'rs_1',
        output_index: 0,
        summary_index: 0,
        delta: 'ou',
      },
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', output_index: 0, content_index: 0, delta: 'texto-aberto' },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Ol' },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'á!' },
      {
        type: 'response.output_item.done',
        output_index: 1,
        item: {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Olá!', annotations: [] }],
        },
      },
      { type: 'response.completed', response: apiResponsePayload },
    ];

    const captured: CapturedRequest[] = [];
    const textDeltas: string[] = [];
    const summaryDeltas: string[] = [];
    const reasoningTextDeltas: string[] = [];
    const doneItems: string[] = [];

    const fetchMock: CustomFetch = async (url, init) => {
      captured.push({ url: String(url), body: String(init?.body ?? ''), headers: new Headers() });
      return sseResponse(sseEvents);
    };

    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: 'https://chat.maritaca.ai/api',
      fetch: fetchMock,
      maxRetries: 0,
    });

    const result = await client.streamResponse(
      { model: 'S5', input: [] },
      {
        onTextDelta: (delta) => textDeltas.push(delta),
        onReasoningSummaryDelta: (delta) => summaryDeltas.push(delta),
        onReasoningTextDelta: (delta) => reasoningTextDeltas.push(delta),
        onOutputItemDone: (item) => doneItems.push(String((item as { id?: string }).id)),
      },
    );

    expect(captured[0]?.url).toBe('https://chat.maritaca.ai/api/v1/responses');
    const body = JSON.parse(captured[0]?.body ?? '{}') as Record<string, unknown>;
    expect(body['stream']).toBe(true);
    expect(body['store']).toBe(false);

    expect(textDeltas).toEqual(['Ol', 'á!']);
    expect(summaryDeltas).toEqual(['pens', 'ou']);
    expect(reasoningTextDeltas).toEqual(['texto-aberto']);
    expect(doneItems).toEqual(['rs_1', 'msg_1']);
    expect(result.text).toBe('Olá!');
    expect(result.reasoningSummaryText).toBe('pensou');
    expect(result.output).toHaveLength(2);
    // O primeiro item do output é reasoning — nunca assuma mensagem.
    expect(result.output[0]?.type).toBe('reasoning');
    expect(result.response?.id).toBe('resp_1');
  });

  test('response.failed → onFailed chamado e MaritacaApiError lançada', async () => {
    const failEvents = [
      {
        type: 'response.failed',
        response: {
          ...apiResponsePayload,
          status: 'failed',
          error: { code: 'invalid_encrypted_content', message: 'blob inválido' },
        },
      },
    ];
    const failures: Array<{ code: string; message: string }> = [];
    const fetchMock: CustomFetch = async () => sseResponse(failEvents);

    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: 'https://chat.maritaca.ai/api',
      fetch: fetchMock,
      maxRetries: 0,
    });

    let thrown: unknown;
    try {
      await client.streamResponse({ model: 'S5', input: [] }, { onFailed: (error) => failures.push(error) });
    } catch (error) {
      thrown = error;
    }

    expect(failures).toEqual([{ code: 'invalid_encrypted_content', message: 'blob inválido' }]);
    expect(thrown).toBeInstanceOf(MaritacaApiError);
    expect((thrown as MaritacaApiError).code).toBe('invalid_encrypted_content');
  });

  test('usa o diretório de sessão apenas como string — smoke de construção', () => {
    const client = new MaritacaClient({ apiKey: 'k', baseUrl: 'https://x.example/api' });
    expect(client.resolvedBaseUrl).toBe('https://x.example/api/v1');
    void tempDir; // mantém helper referenciado
  });
});
