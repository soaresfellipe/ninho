import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpBridge, McpBridgeError, parseMcpServersConfig } from '../../src/extensions/mcp-bridge.ts';
import type { McpServersMap } from '../../src/extensions/mcp-bridge.ts';
import { handleMockRequest, MockRpcError } from '../fixtures/mock-mcp-server.ts';

const FIXTURE = join(import.meta.dir, '..', 'fixtures', 'mock-mcp-server.ts');
const tempRoot = mkdtempSync(join(tmpdir(), 'ninho-mcp-test-'));
const pidfile = join(tempRoot, 'killtest.pid');

/**
 * Verifica rejeição sem `expect(promise).rejects`: no Bun 1.4.2, o mecanismo
 * interno de `.rejects` mata a entrega de dados dos pipes de subprocessos
 * filhos em cadência ping-pong (a resposta do servidor só chega no teardown).
 */
async function expectMcpError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(McpBridgeError);
  expect((error as Error).message).toMatch(pattern);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout aguardando condição do teste');
    await Bun.sleep(20);
  }
}

// ---------------------------------------------------------------------------
// Transporte stdio
// ---------------------------------------------------------------------------

describe('McpBridge — transporte stdio', () => {
  const servers: McpServersMap = {
    mock: { command: 'bun', args: ['run', FIXTURE] },
    framed: {
      command: 'bun',
      args: ['run', FIXTURE],
      env: { MCP_MOCK_FRAMING: 'content-length' },
    },
    killtest: {
      command: 'bun',
      args: ['run', FIXTURE],
      env: { MCP_MOCK_PIDFILE: pidfile },
    },
  };
  const bridge = new McpBridge(servers);

  afterAll(async () => {
    await bridge.dispose();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('conexão preguiçosa: nada nasce até o primeiro uso', () => {
    expect(bridge.listServers()).toEqual(['framed', 'killtest', 'mock']);
    expect(bridge.connectedServers()).toEqual([]);
  });

  test('listTools conecta só o servidor pedido e devolve resumos compactos', async () => {
    const tools = await bridge.listTools('mock');
    expect(bridge.connectedServers()).toEqual(['mock']);
    expect(tools).toHaveLength(24);
    for (const tool of tools) {
      expect(tool.server).toBe('mock');
      expect(typeof tool.name).toBe('string');
      expect(typeof tool.description).toBe('string');
      expect('inputSchema' in tool).toBeFalse();
    }
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(24);
    expect(names).toEqual([...names].sort());
  });

  test('listTools pagina as 24 tools e lê resposta com framing Content-Length', async () => {
    const framed = await bridge.listTools('framed');
    expect(framed).toHaveLength(24);
    const names = new Set(framed.map((tool) => tool.name));
    expect(names.has('add')).toBeTrue();
    expect(names.has('word_count')).toBeTrue();
    expect(bridge.connectedServers()).toEqual(['framed', 'mock']);
  });

  test('describeTool devolve o schema completo de uma tool', async () => {
    const descriptor = await bridge.describeTool('mock', 'add');
    expect(descriptor.server).toBe('mock');
    expect(descriptor.name).toBe('add');
    expect(typeof descriptor.description).toBe('string');
    expect(descriptor.inputSchema.type).toBe('object');
    const properties = descriptor.inputSchema.properties as Record<string, unknown>;
    expect(properties.a).toBeDefined();
    expect(properties.b).toBeDefined();
    expect(descriptor.inputSchema.required).toEqual(['a', 'b']);
  });

  test('describeTool falha com mensagem clara para tool/servidor desconhecidos', async () => {
    await expectMcpError(bridge.describeTool('mock', 'tool_inexistente'), /tool_inexistente/);
    await expectMcpError(bridge.describeTool('servidor_inexistente', 'echo'), /desconhecido/);
  });

  test('callTool executa tool com argumentos JSON e extrai texto', async () => {
    const echo = await bridge.callTool('mock', 'echo', { message: 'olá' });
    expect(echo.server).toBe('mock');
    expect(echo.tool).toBe('echo');
    expect(echo.isError).toBeFalse();
    expect(echo.content[0]?.type).toBe('text');
    expect(echo.text).toContain('olá');

    const sum = await bridge.callTool('mock', 'add', { a: 2, b: 3 });
    expect(sum.isError).toBeFalse();
    expect(sum.text).toContain('5');
  });

  test('callTool trata isError do tool e erros JSON-RPC', async () => {
    const failed = await bridge.callTool('mock', 'fail', {});
    expect(failed.isError).toBeTrue();
    expect(failed.text).toContain('boom');

    await expectMcpError(bridge.callTool('mock', 'fail_rpc', {}), /-32603/);
    await expectMcpError(bridge.callTool('mock', 'tool_inexistente', {}), /tool_inexistente/);
  });

  test('requisições concorrentes mantêm correlação de ids', async () => {
    const delays = [120, 60, 90, 30, 150, 45];
    const calls = delays.map((delay, i) =>
      bridge.callTool('mock', 'slow_echo', { message: `msg-${i}`, delay }).then((r) => r.text),
    );
    const results = await Promise.all(calls);
    for (const [i, result] of results.entries()) {
      expect(result).toContain(`msg-${i}`);
    }
  });

  test('dispose mata o processo do servidor sem deixar órfãos', async () => {
    await bridge.listTools('killtest');
    await waitUntil(() => existsSync(pidfile));
    const pid = Number(readFileSync(pidfile, 'utf8').trim());
    expect(Number.isFinite(pid)).toBeTrue();
    expect(isAlive(pid)).toBeTrue();

    await bridge.dispose();
    expect(bridge.connectedServers()).toEqual([]);
    await waitUntil(() => !isAlive(pid));
    await expectMcpError(bridge.callTool('mock', 'echo', {}), /descartado/);
  });
});

// ---------------------------------------------------------------------------
// Transporte HTTP
// ---------------------------------------------------------------------------

describe('McpBridge — transporte HTTP', () => {
  const sessions = new Set<string>();
  const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  async function rpcResponse(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      return { jsonrpc: '2.0', id, result: await handleMockRequest(method, params) };
    } catch (error) {
      const code = error instanceof MockRpcError ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      return { jsonrpc: '2.0', id, error: { code, message } };
    }
  }

  const httpServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== '/mcp') return new Response('not found', { status: 404 });
      const body = (await req.json()) as {
        id?: number | null;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (body.id === undefined || body.id === null) return new Response(null, { status: 202 });
      if (body.method === undefined) {
        return jsonResponse(
          { jsonrpc: '2.0', id: body.id, error: { code: -32600, message: 'requisição inválida' } },
          400,
        );
      }
      if (body.method === 'initialize') {
        const sessionId = crypto.randomUUID();
        sessions.add(sessionId);
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: await handleMockRequest('initialize', body.params ?? {}),
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'mcp-session-id': sessionId },
          },
        );
      }
      const sessionId = req.headers.get('mcp-session-id');
      if (sessionId === null || !sessions.has(sessionId)) {
        return jsonResponse(
          {
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32001, message: 'sessão MCP ausente ou inválida' },
          },
          400,
        );
      }
      if (url.searchParams.get('secure') === '1' && req.headers.get('x-ninho-test') !== 'yes') {
        return new Response('unauthorized', { status: 401 });
      }
      const message = await rpcResponse(body.id, body.method, body.params ?? {});
      if (
        body.method === 'tools/call' &&
        (body.params as { name?: string } | undefined)?.name === 'reverse'
      ) {
        return new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return jsonResponse(message);
    },
  });

  const servers: McpServersMap = {
    api: { transport: 'http', url: `http://127.0.0.1:${httpServer.port}/mcp` },
    secure: {
      transport: 'http',
      url: `http://127.0.0.1:${httpServer.port}/mcp?secure=1`,
      headers: { 'x-ninho-test': 'yes' },
    },
    'secure-broken': { transport: 'http', url: `http://127.0.0.1:${httpServer.port}/mcp?secure=1` },
  };
  const bridge = new McpBridge(servers);

  afterAll(async () => {
    await bridge.dispose();
    httpServer.stop(true);
  });

  test('handshake + Mcp-Session-Id propagado na sessão', async () => {
    const tools = await bridge.listTools('api');
    expect(tools).toHaveLength(24);
    expect(tools[0]?.server).toBe('api');
  });

  test('callTool com resposta application/json', async () => {
    const echo = await bridge.callTool('api', 'echo', { message: 'via-http' });
    expect(echo.isError).toBeFalse();
    expect(echo.text).toContain('via-http');
  });

  test('resposta text/event-stream (SSE) parseada corretamente', async () => {
    const reversed = await bridge.callTool('api', 'reverse', { text: 'ninho' });
    expect(reversed.isError).toBeFalse();
    expect(reversed.text).toBe('ohnin');
  });

  test('headers configurados são enviados ao servidor', async () => {
    const tools = await bridge.listTools('secure');
    expect(tools).toHaveLength(24);
  });

  test('servidor que exige header ausente na config falha com HTTP 401', async () => {
    await expectMcpError(bridge.listTools('secure-broken'), /401/);
  });
});

// ---------------------------------------------------------------------------
// parseMcpServersConfig
// ---------------------------------------------------------------------------

describe('parseMcpServersConfig', () => {
  test('undefined e null devolvem mapa vazio', () => {
    expect(parseMcpServersConfig(undefined)).toEqual({});
    expect(parseMcpServersConfig(null)).toEqual({});
  });

  test('stdio válido com defaults', () => {
    const cfg = parseMcpServersConfig({
      docs: { command: 'uvx', args: ['mcp-server-docs'], env: { X: '1' } },
    });
    const docs = cfg.docs;
    expect(docs && 'command' in docs ? docs.command : undefined).toBe('uvx');
    expect(cfg).toEqual({
      docs: { command: 'uvx', args: ['mcp-server-docs'], env: { X: '1' } },
    });
  });

  test('http válido com headers e timeout', () => {
    const cfg = parseMcpServersConfig({
      remoto: { transport: 'http', url: 'https://mcp.example.com/rpc', headers: { Authorization: 'Bearer x' }, timeoutMs: 5000 },
    });
    expect(cfg.remoto).toEqual({
      transport: 'http',
      url: 'https://mcp.example.com/rpc',
      headers: { Authorization: 'Bearer x' },
      timeoutMs: 5000,
    });
  });

  test('transporte ausente é aceito (default stdio)', () => {
    const cfg = parseMcpServersConfig({ s: { command: 'srv' } });
    expect(cfg.s).toBeDefined();
  });

  test('rejeita configs inválidas com McpBridgeError', () => {
    expect(() => parseMcpServersConfig(42)).toThrow(McpBridgeError);
    expect(() => parseMcpServersConfig([1, 2])).toThrow(McpBridgeError);
    expect(() => parseMcpServersConfig({ '': { command: 'x' } })).toThrow(McpBridgeError);
    expect(() => parseMcpServersConfig({ s: 'não-objeto' })).toThrow(McpBridgeError);
    expect(() => parseMcpServersConfig({ s: { transport: 'stdio' } })).toThrow(/command/);
    expect(() => parseMcpServersConfig({ s: { transport: 'http' } })).toThrow(/url/);
    expect(() => parseMcpServersConfig({ s: { transport: 'carrier-pigeon', command: 'x' } })).toThrow(
      McpBridgeError,
    );
    expect(() => parseMcpServersConfig({ s: { command: 'x', args: 'não-array' } })).toThrow(
      McpBridgeError,
    );
    expect(() => parseMcpServersConfig({ s: { command: 'x', env: { A: 1 } } })).toThrow(
      McpBridgeError,
    );
    expect(() => parseMcpServersConfig({ s: { command: 'x', timeoutMs: -5 } })).toThrow(
      McpBridgeError,
    );
    expect(() => parseMcpServersConfig({ s: { transport: 'http', url: 'ftp://x' } })).toThrow(
      McpBridgeError,
    );
  });
});
