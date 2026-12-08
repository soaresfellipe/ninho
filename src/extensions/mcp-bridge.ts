/**
 * Ponte MCP session-scoped com zero bloat de prefixo.
 *
 * Conecta a servidores MCP (stdio ou HTTP JSON-RPC 2.0) e expõe `list`,
 * `describe` e `call` sob demanda — NUNCA injeta schemas de tools MCP no
 * prefixo do prompt/tools do modelo (0 tokens extras; cache de 90% preservado).
 *
 * Transportes sem dependências externas: `Bun.spawn` (stdio, JSON delimitado
 * por newline, tolerando `Content-Length:` na saída) e `fetch` (HTTP, aceitando
 * `application/json` ou `text/event-stream` e propagando `Mcp-Session-Id`).
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { sanitizeEnv } from '../runtime/policy.ts';

const PROTOCOL_VERSION = '2025-03-26';
const CLIENT_INFO = { name: 'ninho', version: '0.1.0' } as const;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------

export interface McpStdioServerConfig {
  /** Padrão quando ausente. */
  transport?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Timeout por requisição JSON-RPC (padrão: 30s). */
  timeoutMs?: number;
}

export interface McpHttpServerConfig {
  transport: 'http';
  url: string;
  headers?: Record<string, string>;
  /** Timeout por requisição JSON-RPC (padrão: 30s). */
  timeoutMs?: number;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export type McpServersMap = Record<string, McpServerConfig>;

/** Resumo compacto — sem `inputSchema` (disclosure progressiva). */
export interface McpToolSummary {
  server: string;
  name: string;
  description: string;
}

export interface McpToolDescriptor extends McpToolSummary {
  inputSchema: Record<string, unknown>;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpToolCallResult {
  server: string;
  tool: string;
  isError: boolean;
  content: McpContentBlock[];
  /** Texto legível extraído dos blocos de conteúdo. */
  text: string;
}

export class McpBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpBridgeError';
  }
}

// ---------------------------------------------------------------------------
// Validação de configuração
// ---------------------------------------------------------------------------

export function parseMcpServersConfig(raw: unknown): McpServersMap {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpBridgeError("mcpServers deve ser um objeto { nome: config }");
  }
  const out: McpServersMap = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (name.trim().length === 0) {
      throw new McpBridgeError('nome do servidor MCP não pode ser vazio');
    }
    out[name] = parseServerConfig(name, value);
  }
  return out;
}

function parseServerConfig(name: string, value: unknown): McpServerConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new McpBridgeError(`mcpServers['${name}'] deve ser um objeto`);
  }
  const raw = value as Record<string, unknown>;
  const transport = raw.transport === undefined ? 'stdio' : raw.transport;
  if (transport !== 'stdio' && transport !== 'http') {
    throw new McpBridgeError(
      `mcpServers['${name}'].transport inválido: ${JSON.stringify(transport)} (use 'stdio' ou 'http')`,
    );
  }
  const timeoutMs = parseTimeoutMs(name, raw.timeoutMs);
  if (transport === 'http') return parseHttpConfig(name, raw, timeoutMs);
  return parseStdioConfig(name, raw, timeoutMs);
}

function parseHttpConfig(
  name: string,
  raw: Record<string, unknown>,
  timeoutMs: number | undefined,
): McpHttpServerConfig {
  if (typeof raw.url !== 'string' || raw.url.length === 0) {
    throw new McpBridgeError(`mcpServers['${name}'].url é obrigatório para transporte http`);
  }
  try {
    const parsed = new URL(raw.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocolo');
  } catch {
    throw new McpBridgeError(`mcpServers['${name}'].url inválida: '${raw.url}'`);
  }
  const config: McpHttpServerConfig = { transport: 'http', url: raw.url };
  const headers = stringRecordOrThrow(raw.headers, `mcpServers['${name}'].headers`);
  if (headers !== undefined) config.headers = headers;
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  return config;
}

function parseStdioConfig(
  name: string,
  raw: Record<string, unknown>,
  timeoutMs: number | undefined,
): McpStdioServerConfig {
  if (typeof raw.command !== 'string' || raw.command.trim().length === 0) {
    throw new McpBridgeError(`mcpServers['${name}'].command é obrigatório para transporte stdio`);
  }
  const config: McpStdioServerConfig = { command: raw.command };
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== 'string')) {
      throw new McpBridgeError(`mcpServers['${name}'].args deve ser string[]`);
    }
    config.args = raw.args as string[];
  }
  const env = stringRecordOrThrow(raw.env, `mcpServers['${name}'].env`);
  if (env !== undefined) config.env = env;
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string') {
      throw new McpBridgeError(`mcpServers['${name}'].cwd deve ser string`);
    }
    config.cwd = raw.cwd;
  }
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  return config;
}

function parseTimeoutMs(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new McpBridgeError(`mcpServers['${name}'].timeoutMs deve ser um número positivo`);
  }
  return value;
}

function stringRecordOrThrow(value: unknown, what: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new McpBridgeError(`${what} deve ser um objeto de strings`);
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') {
      throw new McpBridgeError(`${what}.${key} deve ser string`);
    }
    out[key] = entry;
  }
  return out;
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 — framing e helpers compartilhados
// ---------------------------------------------------------------------------

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown } | null;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function indexOfSeq(bytes: Uint8Array, seq: readonly number[], from: number): number {
  outer: for (let i = from; i <= bytes.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (bytes[i + j] !== seq[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Extrai mensagens JSON-RPC de um buffer bruto, aceitando JSON delimitado por
 * newline OU framing `Content-Length:` (caso o servidor o emita). Devolve as
 * mensagens parseadas e o restante incompleto do buffer.
 */
function parseJsonRpcFrames(bytes: Uint8Array): { messages: unknown[]; rest: Uint8Array } {
  const messages: unknown[] = [];
  const decoder = new TextDecoder();
  let pos = 0;
  for (;;) {
    if (pos >= bytes.length) break;
    const head = decoder.decode(bytes.subarray(pos, pos + 'content-length:'.length));
    if (head.toLowerCase().startsWith('content-length:')) {
      const crlf = indexOfSeq(bytes, [13, 10, 13, 10], pos);
      const lf = indexOfSeq(bytes, [10, 10], pos);
      let headerEnd = -1;
      let bodyStart = -1;
      if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
        headerEnd = crlf;
        bodyStart = crlf + 4;
      } else if (lf !== -1) {
        headerEnd = lf;
        bodyStart = lf + 2;
      } else {
        break; // cabeçalho incompleto
      }
      const headers = decoder.decode(bytes.subarray(pos, headerEnd));
      const match = /content-length:\s*(\d+)/i.exec(headers);
      if (match === null) {
        pos = bodyStart;
        continue;
      }
      const length = Number(match[1]);
      if (bytes.length < bodyStart + length) break; // corpo incompleto
      pushMessage(messages, decoder.decode(bytes.subarray(bodyStart, bodyStart + length)));
      pos = bodyStart + length;
    } else {
      const nl = bytes.indexOf(10, pos);
      if (nl === -1) break;
      const line = decoder.decode(bytes.subarray(pos, nl)).trim();
      pos = nl + 1;
      if (line.length > 0) pushMessage(messages, line);
    }
  }
  return { messages, rest: bytes.subarray(pos) };
}

function pushMessage(messages: unknown[], raw: string): void {
  try {
    messages.push(JSON.parse(raw) as unknown);
  } catch {
    // Linha/frame inválido: ignorado (diagnóstico fica por conta do stderr).
  }
}

function extractText(content: McpContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    const obj = asObject(block);
    if (obj === undefined) continue;
    const type = typeof obj.type === 'string' ? obj.type : 'unknown';
    if (typeof obj.text === 'string') {
      parts.push(obj.text);
      continue;
    }
    const resource = asObject(obj.resource);
    if (resource !== undefined && typeof resource.text === 'string') {
      parts.push(resource.text);
      continue;
    }
    parts.push(`[${type}]`);
  }
  return parts.join('\n');
}

function extractSseResponse(text: string, id: number): JsonRpcResponse | undefined {
  for (const block of text.split(/\n\s*\n/)) {
    for (const line of block.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice('data:'.length).trim();
      if (!payload.startsWith('{')) continue;
      try {
        const msg = JSON.parse(payload) as JsonRpcResponse;
        if (msg.id === id && (msg.result !== undefined || msg.error !== undefined)) return msg;
      } catch {
        // data não-JSON (comentário/keepalive): ignora.
      }
    }
  }
  return undefined;
}

function rpcErrorFrom(message: JsonRpcResponse, serverName: string): McpBridgeError {
  const code = typeof message.error?.code === 'number' ? message.error.code : -32700;
  const detail =
    typeof message.error?.message === 'string'
      ? message.error.message
      : JSON.stringify(message.error ?? null);
  return new McpBridgeError(`erro JSON-RPC ${code} do servidor '${serverName}': ${detail}`);
}

// ---------------------------------------------------------------------------
// Conexões
// ---------------------------------------------------------------------------

interface McpConnection {
  initialize(): Promise<void>;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  dispose(): Promise<void>;
}

async function performInitialize(conn: McpConnection): Promise<void> {
  await conn.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: CLIENT_INFO,
  });
  await conn.notify('notifications/initialized');
}

/**
 * Spawn do servidor stdio via `node:child_process`.
 *
 * Não usamos `Bun.spawn` aqui: no Bun 1.4.x (Windows), pipes de subprocesso
 * sofrem duas falhas sob `bun test` — o FileSink do stdin retém writes
 * interativos, e o ReadableStream do stdout para de entregar dados no meio de
 * um diálogo ping-pong (o `read()` só resolve no teardown). Os eventos `data`
 * de `node:child_process` (mesma base usada por `src/hands/pwsh.ts`) são
 * confiáveis e continuam sem dependências externas.
 */
type StdioProcess = ChildProcess;

function spawnStdioProcess(
  cmd: string[],
  env: Record<string, string>,
  cwd: string | undefined,
): StdioProcess {
  return nodeSpawn(cmd[0]!, cmd.slice(1), {
    ...(cwd !== undefined ? { cwd } : {}),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

class StdioConnection implements McpConnection {
  private proc: StdioProcess | null = null;
  private hasExited = false;
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private stderrTail = '';

  constructor(
    private readonly name: string,
    private readonly config: McpStdioServerConfig,
  ) {}

  private get timeoutMs(): number {
    return this.config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async initialize(): Promise<void> {
    await performInitialize(this);
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.ensureProcess();
    const numericId = this.nextId++;
    const key = String(numericId);
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const timer = setTimeout(() => {
      if (this.pending.delete(key)) {
        reject(
          new McpBridgeError(
            `timeout de ${this.timeoutMs}ms em '${method}' no servidor stdio '${this.name}'`,
          ),
        );
      }
    }, this.timeoutMs);
    this.pending.set(key, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    try {
      this.writeLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: numericId,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      );
    } catch (error) {
      this.pending.delete(key);
      clearTimeout(timer);
      reject(
        error instanceof Error
          ? error
          : new McpBridgeError(`falha ao escrever no stdin do servidor '${this.name}'`),
      );
    }
    return promise;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    this.ensureProcess();
    this.writeLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    );
  }

  async dispose(): Promise<void> {
    this.rejectAll(new McpBridgeError(`servidor '${this.name}' foi descartado`));
    const proc = this.proc;
    this.proc = null;
    if (proc === null) return;
    try {
      // Windows: encerra a árvore inteira (não só o processo raiz).
      if (process.platform === 'win32' && proc.pid !== undefined) {
        Bun.spawnSync(['taskkill', '/T', '/F', '/PID', String(proc.pid)], {
          stdout: 'ignore',
          stderr: 'ignore',
        });
      }
      try {
        proc.stdin?.end();
      } catch {
        // stdin já fechado.
      }
      try {
        proc.kill();
      } catch {
        // Processo já terminou.
      }
      if (proc.exitCode === null) {
        await Promise.race([once(proc, 'exit'), Bun.sleep(2000)]);
      }
    } catch {
      // dispose nunca deve propagar.
    }
  }

  private ensureProcess(): void {
    if (this.proc !== null) {
      if (this.hasExited) {
        throw new McpBridgeError(
          `servidor stdio '${this.name}' encerrou inesperadamente. stderr: ${this.stderrTail.trim() || '(vazio)'}`,
        );
      }
      return;
    }
    const env = { ...sanitizeEnv(), ...(this.config.env ?? {}) };
    let proc: StdioProcess;
    try {
      proc = spawnStdioProcess([this.config.command, ...(this.config.args ?? [])], env, this.config.cwd);
    } catch (error) {
      throw new McpBridgeError(
        `falha ao iniciar servidor MCP '${this.name}' (${this.config.command}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.hasExited = false;
    this.proc = proc;
    this.attachStreams(proc);
  }

  private writeLine(line: string): void {
    const proc = this.proc;
    if (proc === null || this.hasExited) {
      throw new McpBridgeError(`servidor stdio '${this.name}' não está mais rodando`);
    }
    try {
      proc.stdin?.write(`${line}\n`);
    } catch (error) {
      throw new McpBridgeError(
        `falha ao escrever no stdin do servidor '${this.name}': ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private attachStreams(proc: StdioProcess): void {
    let bytes: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    proc.stdout?.on('data', (chunk: Buffer) => {
      bytes = concatBytes(bytes, new Uint8Array(chunk));
      const { messages, rest } = parseJsonRpcFrames(bytes);
      bytes = new Uint8Array(rest);
      for (const message of messages) this.dispatch(message);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4000);
    });
    // Erros de stream/spawn não podem derrubar o processo do Ninho.
    proc.stdout?.on('error', () => {});
    proc.stderr?.on('error', () => {});
    proc.on('error', (error) => {
      this.hasExited = true;
      if (this.pending.size > 0) {
        this.rejectAll(
          new McpBridgeError(
            `servidor MCP '${this.name}' falhou (${error.message}). stderr: ${
              this.stderrTail.trim() || '(vazio)'
            }`,
          ),
        );
      }
    });
    proc.on('exit', (code) => {
      this.hasExited = true;
      if (this.pending.size > 0) {
        this.rejectAll(
          new McpBridgeError(
            `servidor MCP '${this.name}' encerrou inesperadamente (código ${code ?? -1}). stderr: ${
              this.stderrTail.trim() || '(vazio)'
            }`,
          ),
        );
      }
    });
  }

  private dispatch(message: unknown): void {
    const obj = asObject(message);
    if (obj === undefined) return;
    const id = obj.id;
    if (id === undefined || id === null) return; // notificação: nada a fazer
    const key = String(id);
    const pending = this.pending.get(key);
    if (pending === undefined) return;
    this.pending.delete(key);
    if (obj.error !== undefined && obj.error !== null) {
      pending.reject(rpcErrorFrom(message as JsonRpcResponse, this.name));
      return;
    }
    pending.resolve(obj.result ?? null);
  }

  private rejectAll(error: McpBridgeError): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

class HttpConnection implements McpConnection {
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(
    private readonly name: string,
    private readonly config: McpHttpServerConfig,
  ) {}

  private get timeoutMs(): number {
    return this.config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async initialize(): Promise<void> {
    await performInitialize(this);
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.config.headers,
    };
    if (this.sessionId !== null) headers['mcp-session-id'] = this.sessionId;
    let res: Response;
    try {
      res = await fetch(this.config.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new McpBridgeError(
          `timeout de ${this.timeoutMs}ms em '${method}' no servidor HTTP '${this.name}'`,
        );
      }
      if (error instanceof McpBridgeError) throw error;
      throw new McpBridgeError(
        `falha de rede no servidor HTTP '${this.name}': ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const sessionHeader = res.headers.get('mcp-session-id');
    if (sessionHeader !== null) this.sessionId = sessionHeader;
    if (!res.ok) {
      throw new McpBridgeError(`HTTP ${res.status} ${res.statusText} no servidor '${this.name}'`);
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      const text = await res.text();
      const message = extractSseResponse(text, id);
      if (message === undefined) {
        throw new McpBridgeError(
          `resposta SSE sem resultado para id ${id} no servidor '${this.name}'`,
        );
      }
      return this.handleResponse(message);
    }
    if (contentType.includes('application/json')) {
      const message = (await res.json()) as JsonRpcResponse;
      return this.handleResponse(message);
    }
    throw new McpBridgeError(
      `content-type inesperado '${contentType || '(nenhum)'}' do servidor '${this.name}'`,
    );
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.config.headers,
    };
    if (this.sessionId !== null) headers['mcp-session-id'] = this.sessionId;
    try {
      await fetch(this.config.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Notificações são best-effort; falhas não bloqueiam o fluxo.
    }
  }

  async dispose(): Promise<void> {
    this.sessionId = null;
  }

  private handleResponse(message: JsonRpcResponse): unknown {
    if (message.error !== undefined && message.error !== null) {
      throw rpcErrorFrom(message, this.name);
    }
    return message.result ?? null;
  }
}

async function createConnection(name: string, config: McpServerConfig): Promise<McpConnection> {
  const conn =
    config.transport === 'http'
      ? new HttpConnection(name, config)
      : new StdioConnection(name, config);
  try {
    await conn.initialize();
  } catch (error) {
    try {
      await conn.dispose();
    } catch {
      // Melhor esforço no cleanup pós-falha de handshake.
    }
    throw error;
  }
  return conn;
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

interface ServerTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MAX_TOOL_PAGES = 1000;

async function listServerTools(conn: McpConnection, serverName: string): Promise<ServerTool[]> {
  const tools: ServerTool[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    if (++pages > MAX_TOOL_PAGES) {
      throw new McpBridgeError(`paginação de tools/list não converge no servidor '${serverName}'`);
    }
    const params: Record<string, unknown> = cursor !== undefined ? { cursor } : {};
    const raw = await conn.request('tools/list', params);
    const obj = asObject(raw);
    const list = Array.isArray(obj?.tools) ? obj.tools : [];
    for (const item of list) {
      const tool = asObject(item);
      if (tool === undefined || typeof tool.name !== 'string') continue;
      tools.push({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: asObject(tool.inputSchema) ?? {},
      });
    }
    cursor = typeof obj?.nextCursor === 'string' ? obj.nextCursor : undefined;
  } while (cursor !== undefined);
  return tools;
}

/**
 * Cliente MCP session-scoped. Conexões são preguiçosas (nada nasce até o
 * primeiro uso) e nenhuma schema de tool entra no prefixo do modelo — o
 * agente consulta via `ninho-mcp list|describe|call`.
 */
export class McpBridge {
  private readonly servers: McpServersMap;
  private readonly connections = new Map<string, Promise<McpConnection>>();
  private disposed = false;

  constructor(servers: McpServersMap) {
    this.servers = servers;
  }

  /** Nomes de servidores configurados, em ordem alfabética. */
  listServers(): string[] {
    return Object.keys(this.servers).sort();
  }

  /** Servidores com conexão estabelecida (diagnóstico/testes). */
  connectedServers(): string[] {
    return [...this.connections.keys()].sort();
  }

  async listTools(serverName?: string): Promise<McpToolSummary[]> {
    const names = serverName !== undefined ? [serverName] : this.listServers();
    const all: McpToolSummary[] = [];
    for (const name of names) {
      const conn = await this.getConnection(name);
      const tools = await listServerTools(conn, name);
      for (const tool of tools) {
        all.push({ server: name, name: tool.name, description: tool.description });
      }
    }
    return all;
  }

  async describeTool(serverName: string, toolName: string): Promise<McpToolDescriptor> {
    const conn = await this.getConnection(serverName);
    const tools = await listServerTools(conn, serverName);
    const found = tools.find((tool) => tool.name === toolName);
    if (found === undefined) {
      throw new McpBridgeError(
        `tool '${toolName}' não encontrada no servidor '${serverName}' (disponíveis: ${
          tools.map((tool) => tool.name).join(', ') || 'nenhuma'
        })`,
      );
    }
    return {
      server: serverName,
      name: found.name,
      description: found.description,
      inputSchema: found.inputSchema,
    };
  }

  async callTool(
    serverName: string,
    toolName: string,
    args?: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const conn = await this.getConnection(serverName);
    const raw = await conn.request('tools/call', {
      name: toolName,
      arguments: args ?? {},
    });
    const result = asObject(raw);
    const content = Array.isArray(result?.content) ? (result.content as McpContentBlock[]) : [];
    return {
      server: serverName,
      tool: toolName,
      isError: result?.isError === true,
      content,
      text: extractText(content),
    };
  }

  /** Encerra todas as conexões sem deixar processos órfãos. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(
      pending.map(async (promise) => {
        const conn = await promise;
        await conn.dispose();
      }),
    );
  }

  private async getConnection(serverName: string): Promise<McpConnection> {
    if (this.disposed) {
      throw new McpBridgeError('bridge MCP já foi descartado (dispose)');
    }
    const config = this.servers[serverName];
    if (config === undefined) {
      throw new McpBridgeError(
        `servidor MCP desconhecido: '${serverName}' (disponíveis: ${
          this.listServers().join(', ') || 'nenhum'
        })`,
      );
    }
    let promise = this.connections.get(serverName);
    if (promise === undefined) {
      promise = createConnection(serverName, config);
      this.connections.set(serverName, promise);
    }
    try {
      return await promise;
    } catch (error) {
      if (this.connections.get(serverName) === promise) this.connections.delete(serverName);
      throw error;
    }
  }
}
