// ---------------------------------------------------------------------------
// Ponte IPC local para os superpoderes nativos da Maritaca (`web_search`,
// `data_ocean`, OCR cacheado, `image_generation`) sem expor MARITACA_API_KEY
// ao shell do agente. Ver PLAN.md §3.4 e §5 Fase 2.
//
// - Servidor HTTP Bun restrito a 127.0.0.1, porta efêmera (0).
// - Token efêmero por sessão (32 bytes aleatórios), comparado em tempo
//   constante; TODAS as rotas (incluindo /health) exigem Bearer.
// - Contratos desacoplados: este módulo não importa nada de src/provider/ ou
//   src/runtime/, então `loop.ts` pode conectar um serviço de tools nativas
//   sem dependência circular.
// - Nunca aceita nem retorna MARITACA_API_KEY.
// ---------------------------------------------------------------------------

import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

import type { TokenUsage } from '../types.ts';

// ---------------------------------------------------------------------------
// Contratos da ponte (wire format)
// ---------------------------------------------------------------------------

export type BridgeOperation = 'search' | 'data_ocean' | 'ocr' | 'image' | 'worker' | 'verify' | 'mcp';

export interface BridgeSearchRequest {
  query: string;
  allowDomains?: string[];
  blockedDomains?: string[];
  model?: string;
  /** Caminho absoluto onde o handler deve salvar o artefato estruturado. */
  out?: string;
}

export interface BridgeDataOceanRequest {
  question: string;
  model?: string;
  /** Caminho absoluto para a resposta em Markdown (opcional). */
  out?: string;
}

export interface BridgeOcrRequest {
  /** Caminho absoluto do arquivo (resolvido pelo cliente CLI contra o cwd). */
  filePath: string;
  effort?: 'medium' | 'advanced';
  /** Ignora o cache SHA-256 e força nova extração. */
  force?: boolean;
}

export interface BridgeImageRequest {
  prompt: string;
  /** Caminhos absolutos das imagens de referência. */
  refs?: string[];
  /** Caminho absoluto de saída da imagem gerada. */
  out?: string;
  model?: string;
}

/** Requisição da rota `POST /worker` (subagente isolado). */
export interface BridgeWorkerRequest {
  task: string;
  workerId?: string;
  mode?: 'nano' | 'flex';
}

/** Requisição da rota `POST /verify` (verifier independente). */
export interface BridgeVerifyRequest {
  request: string;
  /** Omitido → o handler coleta `git diff`/`git status -s` do workspace. */
  diff?: string;
  outputs?: string;
  workspaceSummary?: string;
  model?: string;
}

/** Requisição da rota `POST /mcp` (zero-bloat: sob demanda, sem schema no prefixo). */
export interface BridgeMcpRequest {
  action: 'list' | 'describe' | 'call';
  /** Obrigatório em `describe`/`call`; em `list`, lista todos quando ausente. */
  server?: string;
  /** Obrigatório em `describe`/`call`. */
  tool?: string;
  /** Argumentos JSON da tool (apenas `call`). */
  args?: Record<string, unknown>;
}

/** Resultado estruturado devolvido por qualquer handler da ponte. */
export interface BridgeToolResult {
  ok: boolean;
  operation: BridgeOperation;
  model?: string;
  /** Resumo legível (humano/agente) do resultado. */
  summary?: string;
  /** Artefato salvo em disco pelo handler (quando aplicável). */
  outputPath?: string;
  /** Cache SHA-256 (OCR): true quando servido do cache local. */
  cacheHit?: boolean;
  /** Custo incremental da operação, em BRL. */
  costBrl?: number;
  /** Usage bruto da API (para o SessionMeter da sessão). */
  usage?: TokenUsage;
  /** Mensagem de erro quando `ok: false`. */
  error?: string;
  /** Payload adicional opaco (ex.: resultados de busca, citações). */
  data?: unknown;
}

/** Evento de uso encaminhado ao loop para alimentar SessionMeter/SessionStore. */
export interface BridgeToolUsageEvent {
  operation: BridgeOperation;
  model?: string;
  usage?: TokenUsage;
  costBrl: number;
}

/** Handlers conectáveis (implementados por `NativeToolsService` no loop). */
export interface BridgeToolHandlers {
  webSearch(req: BridgeSearchRequest): Promise<BridgeToolResult>;
  dataOcean(req: BridgeDataOceanRequest): Promise<BridgeToolResult>;
  ocr(req: BridgeOcrRequest): Promise<BridgeToolResult>;
  imageGeneration(req: BridgeImageRequest): Promise<BridgeToolResult>;
  /** Opcional: subagente worker (registrado pelo loop quando habilitado). */
  worker?(req: BridgeWorkerRequest): Promise<BridgeToolResult>;
  /** Opcional: verifier independente (registrado pelo loop quando habilitado). */
  verify?(req: BridgeVerifyRequest): Promise<BridgeToolResult>;
  /** Opcional: bridge MCP (registrado pelo loop quando há servidores). */
  mcp?(req: BridgeMcpRequest): Promise<BridgeToolResult>;
}

export interface BridgeServerOptions {
  handlers: BridgeToolHandlers;
  /** Callback opcional de uso/custo (tokens + BRL) por chamada de tool. */
  onToolUsage?: ((event: BridgeToolUsageEvent) => void) | undefined;
}

// ---------------------------------------------------------------------------
// Servidor
// ---------------------------------------------------------------------------

export class BridgeServer {
  private readonly handlers: BridgeToolHandlers;
  private readonly onToolUsage: ((event: BridgeToolUsageEvent) => void) | undefined;
  private token: string | undefined;
  private server: ReturnType<typeof Bun.serve> | undefined;

  constructor(options: BridgeServerOptions) {
    this.handlers = options.handlers;
    this.onToolUsage = options.onToolUsage;
  }

  /** Sobe o servidor em 127.0.0.1 com porta efêmera e gera o token da sessão. */
  start(): void {
    if (this.server !== undefined) return;
    this.token = randomBytes(32).toString('hex');
    const self = this;
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request: Request): Promise<Response> {
        return self.handle(request);
      },
    });
  }

  /** URL base da ponte (`http://127.0.0.1:<porta>`). Requer `start()`. */
  get url(): string {
    this.assertStarted();
    return `http://127.0.0.1:${String(this.server!.port)}`;
  }

  /** Variáveis de ambiente a injetar no subprocesso (nunca a API key). */
  getEnv(): { NINHO_BRIDGE_URL: string; NINHO_BRIDGE_TOKEN: string } {
    this.assertStarted();
    return { NINHO_BRIDGE_URL: this.url, NINHO_BRIDGE_TOKEN: this.token! };
  }

  /** Diretório absoluto dos wrappers `bin/ninho-*`. */
  getBinDir(): string {
    return path.resolve(import.meta.dir, '..', '..', 'bin');
  }

  /** Encerra o servidor (e conexões ativas) de forma graciosa. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.token = undefined;
    if (server !== undefined) {
      server.stop(true);
    }
  }

  private assertStarted(): void {
    if (this.server === undefined || this.token === undefined) {
      throw new Error('BridgeServer não iniciado: chame start() antes de usar getEnv()/url.');
    }
  }

  private async handle(request: Request): Promise<Response> {
    const unauthorized = json(401, { ok: false, error: 'token ausente ou inválido' });
    const auth = request.headers.get('authorization');
    if (!isAuthorized(auth, this.token)) return unauthorized;

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return json(400, { ok: false, error: 'URL malformada' });
    }

    switch (`${request.method} ${url.pathname}`) {
      case 'GET /health':
        return json(200, { ok: true });
      case 'POST /search':
        return this.run('search', request, (body) => this.validateSearch(body));
      case 'POST /data-ocean':
        return this.run('data_ocean', request, (body) => this.validateDataOcean(body));
      case 'POST /ocr':
        return this.run('ocr', request, (body) => this.validateOcr(body));
      case 'POST /image':
        return this.run('image', request, (body) => this.validateImage(body));
      case 'POST /worker':
        return this.run('worker', request, (body) => this.validateWorker(body));
      case 'POST /verify':
        return this.run('verify', request, (body) => this.validateVerify(body));
      case 'POST /mcp':
        return this.run('mcp', request, (body) => this.validateMcp(body));
      default:
        if (url.pathname === '/health' || url.pathname === '/search' || url.pathname === '/data-ocean' || url.pathname === '/ocr' || url.pathname === '/image' || url.pathname === '/worker' || url.pathname === '/verify' || url.pathname === '/mcp') {
          return json(405, { ok: false, error: `método ${request.method} não suportado para ${url.pathname}` });
        }
        return json(404, { ok: false, error: `rota desconhecida: ${url.pathname}` });
    }
  }

  private async run(
    operation: BridgeOperation,
    request: Request,
    validate: (body: unknown) => { error: string } | { req: unknown },
  ): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { ok: false, error: 'corpo inválido: JSON malformado' });
    }
    const validated = validate(body);
    if ('error' in validated) {
      return json(400, { ok: false, error: validated.error });
    }

    try {
      const result = await this.dispatch(operation, validated.req);
      this.emitUsage(result);
      return json(200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return json(500, { ok: false, operation, error: `falha no handler: ${message}` });
    }
  }

  private async dispatch(operation: BridgeOperation, req: unknown): Promise<BridgeToolResult> {
    switch (operation) {
      case 'search':
        return this.handlers.webSearch(req as BridgeSearchRequest);
      case 'data_ocean':
        return this.handlers.dataOcean(req as BridgeDataOceanRequest);
      case 'ocr':
        return this.handlers.ocr(req as BridgeOcrRequest);
      case 'image':
        return this.handlers.imageGeneration(req as BridgeImageRequest);
      case 'worker': {
        if (this.handlers.worker === undefined) {
          return { ok: false, operation, error: 'handler worker não registrado nesta sessão' };
        }
        return this.handlers.worker(req as BridgeWorkerRequest);
      }
      case 'verify': {
        if (this.handlers.verify === undefined) {
          return { ok: false, operation, error: 'handler verify não registrado nesta sessão' };
        }
        return this.handlers.verify(req as BridgeVerifyRequest);
      }
      case 'mcp': {
        if (this.handlers.mcp === undefined) {
          return { ok: false, operation, error: 'handler mcp não registrado nesta sessão' };
        }
        return this.handlers.mcp(req as BridgeMcpRequest);
      }
    }
  }

  private emitUsage(result: BridgeToolResult): void {
    if (!result.ok) return;
    if (result.usage === undefined && result.costBrl === undefined) return;
    if (this.onToolUsage === undefined) return;
    const event: BridgeToolUsageEvent = {
      operation: result.operation,
      costBrl: result.costBrl ?? 0,
      ...(result.model !== undefined ? { model: result.model } : {}),
      ...(result.usage !== undefined ? { usage: result.usage } : {}),
    };
    try {
      this.onToolUsage(event);
    } catch (error) {
      // Falha no medidor da sessão não pode derrubar a chamada da tool.
      console.error('[bridge-server] onToolUsage falhou:', error);
    }
  }

  // -- validação de corpo (leve: validação profunda fica nos handlers) ------

  private asObject(body: unknown): Record<string, unknown> | undefined {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
    return body as Record<string, unknown>;
  }

  private validateSearch(body: unknown): { error: string } | { req: BridgeSearchRequest } {
    const obj = this.asObject(body);
    if (obj === undefined || typeof obj['query'] !== 'string' || obj['query'].length === 0) {
      return { error: 'campo obrigatório ausente: query (string)' };
    }
    const req: BridgeSearchRequest = { query: obj['query'] };
    const domains = domainsOrError(obj);
    if ('error' in domains) return domains;
    if (domains.allow !== undefined) req.allowDomains = domains.allow;
    if (domains.block !== undefined) req.blockedDomains = domains.block;
    if (typeof obj['model'] === 'string') req.model = obj['model'];
    if (typeof obj['out'] === 'string') req.out = obj['out'];
    return { req };
  }

  private validateDataOcean(body: unknown): { error: string } | { req: BridgeDataOceanRequest } {
    const obj = this.asObject(body);
    if (obj === undefined || typeof obj['question'] !== 'string' || obj['question'].length === 0) {
      return { error: 'campo obrigatório ausente: question (string)' };
    }
    const req: BridgeDataOceanRequest = { question: obj['question'] };
    if (typeof obj['model'] === 'string') req.model = obj['model'];
    if (typeof obj['out'] === 'string') req.out = obj['out'];
    return { req };
  }

  private validateOcr(body: unknown): { error: string } | { req: BridgeOcrRequest } {
    const obj = this.asObject(body);
    if (obj === undefined || typeof obj['filePath'] !== 'string' || obj['filePath'].length === 0) {
      return { error: 'campo obrigatório ausente: filePath (string absoluta)' };
    }
    const req: BridgeOcrRequest = { filePath: obj['filePath'] };
    if (obj['effort'] === 'medium' || obj['effort'] === 'advanced') req.effort = obj['effort'];
    if (obj['force'] === true) req.force = true;
    return { req };
  }

  private validateImage(body: unknown): { error: string } | { req: BridgeImageRequest } {
    const obj = this.asObject(body);
    if (obj === undefined || typeof obj['prompt'] !== 'string' || obj['prompt'].length === 0) {
      return { error: 'campo obrigatório ausente: prompt (string)' };
    }
    const req: BridgeImageRequest = { prompt: obj['prompt'] };
    if (Array.isArray(obj['refs'])) {
      const refs = obj['refs'].filter((ref): ref is string => typeof ref === 'string');
      if (refs.length > 0) req.refs = refs;
    }
    if (typeof obj['out'] === 'string') req.out = obj['out'];
    if (typeof obj['model'] === 'string') req.model = obj['model'];
    return { req };
  }

  private validateWorker(body: unknown): { error: string } | { req: BridgeWorkerRequest } {
    const obj = this.asObject(body);
    if (obj === undefined || typeof obj['task'] !== 'string' || obj['task'].trim().length === 0) {
      return { error: 'campo obrigatório ausente: task (string)' };
    }
    const req: BridgeWorkerRequest = { task: obj['task'] };
    if (typeof obj['workerId'] === 'string' && obj['workerId'].length > 0) req.workerId = obj['workerId'];
    if (obj['mode'] === 'nano' || obj['mode'] === 'flex') req.mode = obj['mode'];
    return { req };
  }

  private validateVerify(body: unknown): { error: string } | { req: BridgeVerifyRequest } {
    const obj = this.asObject(body);
    if (obj === undefined || typeof obj['request'] !== 'string' || obj['request'].trim().length === 0) {
      return { error: 'campo obrigatório ausente: request (string)' };
    }
    const req: BridgeVerifyRequest = { request: obj['request'] };
    if (typeof obj['diff'] === 'string') req.diff = obj['diff'];
    if (typeof obj['outputs'] === 'string') req.outputs = obj['outputs'];
    if (typeof obj['workspaceSummary'] === 'string') req.workspaceSummary = obj['workspaceSummary'];
    if (typeof obj['model'] === 'string' && obj['model'].length > 0) req.model = obj['model'];
    return { req };
  }

  private validateMcp(body: unknown): { error: string } | { req: BridgeMcpRequest } {
    const obj = this.asObject(body);
    if (obj === undefined) {
      return { error: 'corpo deve ser um objeto { action, server?, tool?, args? }' };
    }
    const action = obj['action'];
    if (action !== 'list' && action !== 'describe' && action !== 'call') {
      return { error: `campo 'action' deve ser 'list' | 'describe' | 'call' (recebido: ${JSON.stringify(action)})` };
    }
    const req: BridgeMcpRequest = { action };
    if (obj['server'] !== undefined) {
      if (typeof obj['server'] !== 'string' || obj['server'].length === 0) {
        return { error: "campo 'server' deve ser string não vazia" };
      }
      req.server = obj['server'];
    }
    if (obj['tool'] !== undefined) {
      if (typeof obj['tool'] !== 'string' || obj['tool'].length === 0) {
        return { error: "campo 'tool' deve ser string não vazia" };
      }
      req.tool = obj['tool'];
    }
    if (action === 'describe' || action === 'call') {
      if (req.server === undefined) return { error: `action '${action}' exige 'server'` };
      if (req.tool === undefined) return { error: `action '${action}' exige 'tool'` };
    }
    if (obj['args'] !== undefined) {
      if (typeof obj['args'] !== 'object' || obj['args'] === null || Array.isArray(obj['args'])) {
        return { error: "campo 'args' deve ser um objeto JSON" };
      }
      req.args = obj['args'] as Record<string, unknown>;
    }
    return { req };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isAuthorized(header: string | null, token: string | undefined): boolean {
  if (token === undefined || header === null) return false;
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const received = Buffer.from(header, 'utf8');
  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}

function domainsOrError(
  obj: Record<string, unknown>,
): { error: string } | { allow?: string[]; block?: string[] } {
  let allow: string[] | undefined;
  let block: string[] | undefined;
  const parse = (key: 'allowDomains' | 'blockedDomains'): string[] | undefined | { error: string } => {
    const value = obj[key];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((d) => typeof d !== 'string')) {
      return { error: `campo inválido: ${key} deve ser array de strings` };
    }
    return value as string[];
  };
  const parsedAllow = parse('allowDomains');
  if (parsedAllow !== undefined && 'error' in parsedAllow) return parsedAllow;
  const parsedBlock = parse('blockedDomains');
  if (parsedBlock !== undefined && 'error' in parsedBlock) return parsedBlock;
  allow = parsedAllow;
  block = parsedBlock;
  return { ...(allow !== undefined ? { allow } : {}), ...(block !== undefined ? { block } : {}) };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
