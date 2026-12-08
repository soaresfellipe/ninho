/**
 * Mock MCP stdio server (JSON-RPC 2.0) para testes offline do mcp-bridge.
 *
 * Uso: `bun run tests/fixtures/mock-mcp-server.ts`
 * Env opcional:
 *   MCP_MOCK_FRAMING=content-length → responde com framing Content-Length
 *   MCP_MOCK_PIDFILE=<caminho>      → grava o PID do processo no arquivo
 *
 * Quando importado (não main), apenas exporta ferramentas e handlers para
 * reuso em testes (ex.: mock HTTP).
 */
import { writeFileSync, writeSync } from 'node:fs';

export class MockRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'MockRpcError';
  }
}

const PAGE_SIZE = 10;

export interface MockTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MockToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function s(type: string, description: string): { type: string; description: string } {
  return { type, description };
}

function obj(
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}

function text(t: string): MockToolResult {
  return { content: [{ type: 'text', text: t }] };
}

function failure(t: string): MockToolResult {
  return { content: [{ type: 'text', text: t }], isError: true };
}

function str(args: Record<string, unknown>, what: string): string {
  const value = args[what];
  if (typeof value !== 'string') throw new MockRpcError(-32602, `argumento '${what}' deve ser string`);
  return value;
}

function num(args: Record<string, unknown>, what: string): number {
  const value = args[what];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MockRpcError(-32602, `argumento '${what}' deve ser número finito`);
  }
  return value;
}

export const MOCK_TOOLS: MockTool[] = [
  {
    name: 'add',
    description: 'Soma dois números.',
    inputSchema: obj({ a: s('number', 'Primeiro número'), b: s('number', 'Segundo número') }, ['a', 'b']),
  },
  {
    name: 'base64_decode',
    description: 'Decodifica texto em Base64 para UTF-8.',
    inputSchema: obj({ text: s('string', 'Conteúdo Base64') }, ['text']),
  },
  {
    name: 'base64_encode',
    description: 'Codifica texto UTF-8 em Base64.',
    inputSchema: obj({ text: s('string', 'Texto de entrada') }, ['text']),
  },
  {
    name: 'char_count',
    description: 'Conta caracteres de um texto.',
    inputSchema: obj({ text: s('string', 'Texto de entrada') }, ['text']),
  },
  {
    name: 'concat',
    description: 'Concatena partes com separador opcional.',
    inputSchema: obj(
      {
        parts: { type: 'array', items: { type: 'string' }, description: 'Partes a concatenar' },
        separator: s('string', 'Separador opcional (padrão: vazio)'),
      },
      ['parts'],
    ),
  },
  {
    name: 'divide',
    description: 'Divide dois números (erro se divisor for zero).',
    inputSchema: obj({ a: s('number', 'Dividendo'), b: s('number', 'Divisor') }, ['a', 'b']),
  },
  {
    name: 'echo',
    description: 'Ecoa os argumentos recebidos como JSON.',
    inputSchema: obj({ message: s('string', 'Mensagem a ecoar') }, []),
  },
  {
    name: 'fail',
    description: 'Sempre falha com isError: true (teste de erro de tool).',
    inputSchema: obj({}, []),
  },
  {
    name: 'fail_rpc',
    description: 'Sempre retorna erro JSON-RPC -32603 (teste de erro de protocolo).',
    inputSchema: obj({}, []),
  },
  {
    name: 'hash',
    description: 'Hash hexadecimal do texto (sha256 padrão).',
    inputSchema: obj(
      {
        text: s('string', 'Texto de entrada'),
        algorithm: s('string', 'Algoritmo: sha256 (padrão), sha512, sha1 ou md5'),
      },
      ['text'],
    ),
  },
  {
    name: 'json_format',
    description: 'Valida e formata uma string JSON.',
    inputSchema: obj(
      { json: s('string', 'String JSON'), indent: s('number', 'Indentação (padrão: 2)') },
      ['json'],
    ),
  },
  {
    name: 'min_max',
    description: 'Retorna o mínimo e o máximo de uma lista de números.',
    inputSchema: obj(
      { numbers: { type: 'array', items: { type: 'number' }, description: 'Lista de números' } },
      ['numbers'],
    ),
  },
  {
    name: 'multiply',
    description: 'Multiplica dois números.',
    inputSchema: obj({ a: s('number', 'Primeiro número'), b: s('number', 'Segundo número') }, ['a', 'b']),
  },
  {
    name: 'now',
    description: 'Data/hora atual em ISO-8601 (UTC).',
    inputSchema: obj({}, []),
  },
  {
    name: 'reverse',
    description: 'Inverte os caracteres de um texto.',
    inputSchema: obj({ text: s('string', 'Texto de entrada') }, ['text']),
  },
  {
    name: 'round',
    description: 'Arredonda um número com dígitos opcionais.',
    inputSchema: obj(
      { n: s('number', 'Número'), digits: s('number', 'Casas decimais (padrão: 0)') },
      ['n'],
    ),
  },
  {
    name: 'slugify',
    description: 'Converte texto em slug ASCII (kebab-case).',
    inputSchema: obj({ text: s('string', 'Texto de entrada') }, ['text']),
  },
  {
    name: 'sort_lines',
    description: 'Ordena as linhas de um texto (ascendente por padrão).',
    inputSchema: obj(
      { text: s('string', 'Texto multilinha'), reverse: s('boolean', 'Ordenar descendente') },
      ['text'],
    ),
  },
  {
    name: 'slow_echo',
    description: 'Ecoa argumentos após um atraso em ms (teste de concorrência).',
    inputSchema: obj(
      { message: s('string', 'Mensagem a ecoar'), delay: s('number', 'Atraso em ms (máx. 5000)') },
      ['message'],
    ),
  },
  {
    name: 'sqrt',
    description: 'Raiz quadrada (erro para negativos).',
    inputSchema: obj({ n: s('number', 'Número não-negativo') }, ['n']),
  },
  {
    name: 'title_case',
    description: 'Primeira letra de cada palavra em maiúscula.',
    inputSchema: obj({ text: s('string', 'Texto de entrada') }, ['text']),
  },
  {
    name: 'unique_lines',
    description: 'Remove linhas duplicadas preservando a ordem.',
    inputSchema: obj({ text: s('string', 'Texto multilinha') }, ['text']),
  },
  {
    name: 'uuid',
    description: 'Gera um UUID v4 aleatório.',
    inputSchema: obj({}, []),
  },
  {
    name: 'word_count',
    description: 'Conta palavras de um texto.',
    inputSchema: obj({ text: s('string', 'Texto de entrada') }, ['text']),
  },
];

export async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
): Promise<MockToolResult> {
  switch (name) {
    case 'echo':
      return text(`echo: ${JSON.stringify(args)}`);
    case 'slow_echo': {
      const rawDelay = typeof args.delay === 'number' ? args.delay : 50;
      const delay = Math.min(Math.max(rawDelay, 0), 5000);
      await Bun.sleep(delay);
      return text(`echo: ${JSON.stringify(args)}`);
    }
    case 'add':
      return text(String(num(args, 'a') + num(args, 'b')));
    case 'multiply':
      return text(String(num(args, 'a') * num(args, 'b')));
    case 'divide': {
      const b = num(args, 'b');
      if (b === 0) return failure('boom: divisão por zero');
      return text(String(num(args, 'a') / b));
    }
    case 'sqrt': {
      const n = num(args, 'n');
      if (n < 0) return failure('boom: raiz de número negativo');
      return text(String(Math.sqrt(n)));
    }
    case 'round': {
      const digits = typeof args.digits === 'number' ? args.digits : 0;
      return text(String(Number(num(args, 'n').toFixed(digits))));
    }
    case 'min_max': {
      const numbers = args.numbers;
      if (!Array.isArray(numbers) || numbers.length === 0) {
        throw new MockRpcError(-32602, "argumento 'numbers' deve ser array não vazio de números");
      }
      const values = numbers.map((v, i) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new MockRpcError(-32602, `numbers[${i}] deve ser número`);
        }
        return v;
      });
      return text(`min=${Math.min(...values)}; max=${Math.max(...values)}`);
    }
    case 'now':
      return text(new Date().toISOString());
    case 'uuid':
      return text(crypto.randomUUID());
    case 'hash': {
      const algorithm = typeof args.algorithm === 'string' ? args.algorithm : 'sha256';
      const supported = ['sha256', 'sha512', 'sha1', 'md5'] as const;
      const selected = (supported as readonly string[]).includes(algorithm)
        ? (algorithm as (typeof supported)[number])
        : 'sha256';
      return text(new Bun.CryptoHasher(selected).update(str(args, 'text')).digest('hex'));
    }
    case 'base64_encode':
      return text(Buffer.from(str(args, 'text'), 'utf8').toString('base64'));
    case 'base64_decode':
      return text(Buffer.from(str(args, 'text'), 'base64').toString('utf8'));
    case 'json_format': {
      const indent = typeof args.indent === 'number' ? args.indent : 2;
      try {
        return text(JSON.stringify(JSON.parse(str(args, 'json')), null, indent));
      } catch (error) {
        return failure(`boom: JSON inválido (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    case 'slugify':
      return text(
        str(args, 'text')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, ''),
      );
    case 'char_count':
      return text(String(str(args, 'text').length));
    case 'word_count':
      return text(String(str(args, 'text').split(/\s+/).filter((w) => w.length > 0).length));
    case 'title_case':
      return text(
        str(args, 'text').replace(/\S+/g, (word) => word.charAt(0).toUpperCase() + word.slice(1)),
      );
    case 'sort_lines': {
      const lines = str(args, 'text').split('\n');
      lines.sort();
      if (args.reverse === true) lines.reverse();
      return text(lines.join('\n'));
    }
    case 'unique_lines':
      return text([...new Set(str(args, 'text').split('\n'))].join('\n'));
    case 'reverse':
      return text([...str(args, 'text')].reverse().join(''));
    case 'concat': {
      const parts = args.parts;
      if (!Array.isArray(parts) || parts.some((p) => typeof p !== 'string')) {
        throw new MockRpcError(-32602, "argumento 'parts' deve ser string[]");
      }
      const separator = typeof args.separator === 'string' ? args.separator : '';
      return text((parts as string[]).join(separator));
    }
    case 'fail':
      return failure('boom: falha proposital do mock');
    case 'fail_rpc':
      throw new MockRpcError(-32603, 'erro RPC proposital do mock');
    default:
      throw new MockRpcError(-32602, `Unknown tool: ${name}`);
  }
}

/** Dispatcher de métodos JSON-RPC (reusado pelo mock HTTP nos testes). */
export async function handleMockRequest(
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ninho-mock', version: '1.0.0' },
      };
    case 'ping':
      return {};
    case 'tools/list': {
      const sorted = [...MOCK_TOOLS].sort((a, b) => a.name.localeCompare(b.name));
      const parsed = typeof params.cursor === 'string' ? Number(params.cursor) : 0;
      const start = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      const page = sorted.slice(start, start + PAGE_SIZE);
      const result: { tools: MockTool[]; nextCursor?: string } = { tools: page };
      if (start + PAGE_SIZE < sorted.length) result.nextCursor = String(start + PAGE_SIZE);
      return result;
    }
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        typeof params.arguments === 'object' && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};
      return await handleToolCall(name, args);
    }
    default:
      throw new MockRpcError(-32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Modo servidor stdio
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const pidfile = process.env.MCP_MOCK_PIDFILE;
  if (pidfile !== undefined && pidfile.length > 0) {
    try {
      writeFileSync(pidfile, String(process.pid));
    } catch {
      // Sem pidfile: teste cobre o kill por outro caminho.
    }
  }

  const framed = process.env.MCP_MOCK_FRAMING === 'content-length';

  function sendMessage(msg: unknown): void {
    const json = JSON.stringify(msg);
    const payload = framed
      ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`
      : `${json}\n`;
    // writeSync(1) contorna o buffer interno do process.stdout do Bun, que
    // retém writes para pipes em cadências ping-pong rápidas.
    const bytes = Buffer.from(payload, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(1, bytes, offset, bytes.length - offset);
    }
  }

  async function dispatch(line: string): Promise<void> {
    let parsed: { id?: number | string | null; method?: string; params?: Record<string, unknown> };
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // linha inválida: silenciosa
    }
    if (parsed.id === undefined || parsed.id === null) return; // notificação
    if (typeof parsed.method !== 'string') return;
    const id = parsed.id;
    try {
      const result = await handleMockRequest(parsed.method, parsed.params ?? {});
      sendMessage({ jsonrpc: '2.0', id, result });
    } catch (error) {
      const code = error instanceof MockRpcError ? error.code : -32603;
      const message = error instanceof Error ? error.message : String(error);
      sendMessage({ jsonrpc: '2.0', id, error: { code, message } });
    }
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.length > 0) void dispatch(line);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
