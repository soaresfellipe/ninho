// ---------------------------------------------------------------------------
// Cliente CLI leve da ponte IPC do Ninho (`bin/ninho-tool.ts`).
//
// Invocado pelos wrappers `ninho-search`, `ninho-data-ocean`, `ninho-ocr` e
// `ninho-image`. Lê apenas NINHO_BRIDGE_URL e NINHO_BRIDGE_TOKEN — NUNCA
// MARITACA_API_KEY, que nunca chega ao shell do agente. Ver PLAN.md §3.4.
// ---------------------------------------------------------------------------

import path from 'node:path';

import type {
  BridgeDataOceanRequest,
  BridgeImageRequest,
  BridgeMcpRequest,
  BridgeOcrRequest,
  BridgeSearchRequest,
  BridgeToolResult,
} from '../src/hands/bridge-server.ts';

// ---------------------------------------------------------------------------
// Erros e saída
// ---------------------------------------------------------------------------

const EXIT_USAGE = 2;
const EXIT_BRIDGE = 1;

function fail(message: string, code: number): never {
  console.error(`[ninho] ${message}`);
  process.exit(code);
}

function formatBrl(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '';
  return `custo: R$ ${value.toFixed(4).replace('.', ',')}`;
}

// ---------------------------------------------------------------------------
// Parser de argumentos
// ---------------------------------------------------------------------------

type Subcommand = 'search' | 'data-ocean' | 'ocr' | 'image' | 'worker' | 'verify' | 'mcp';

const HELP: Record<Subcommand, string> = {
  search: `uso: ninho-search "<query>" [--allow d1,d2] [--block d3] [--model S5|S5-nano] [--out file.json] [--json]`,
  'data-ocean': `uso: ninho-data-ocean "<pergunta>" [--out arquivo.md] [--model sabia-4-thinking] [--json]`,
  ocr: `uso: ninho-ocr <caminho> [--effort medium|advanced] [--force] [--json]`,
  image: `uso: ninho-image "<prompt>" [--ref img1.png] [--ref img2.png] [--out saida.png] [--model S5|S5-nano] [--json]`,
  worker: `uso: ninho-worker "<tarefa>" [--mode nano|flex] [--id w1] [--json]`,
  verify: `uso: ninho-verify "<pedido>" [--outputs <texto>] [--model S5] [--json]`,
  mcp: `uso: ninho-mcp list [server] [--json]
      ninho-mcp describe <server> <tool> [--json]
      ninho-mcp call <server> <tool> ['<json>'] [--json]`,
};

interface ParsedInvocation {
  subcommand: Subcommand;
  positionals: string[];
  flags: Map<string, string | boolean>;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: readonly string[]): ParsedInvocation {
  const known = new Set(['--allow', '--block', '--model', '--out', '--effort', '--ref', '--force', '--json', '--help', '-h', '--mode', '--id', '--outputs']);
  const valueFlags = new Set(['--allow', '--block', '--model', '--out', '--effort', '--ref', '--mode', '--id', '--outputs']);

  const subcommand = argv[0];
  if (subcommand === undefined) {
    console.error('uso: ninho-tool <search|data-ocean|ocr|image> [args...]');
    for (const text of Object.values(HELP)) console.error(`  ${text}`);
    process.exit(EXIT_USAGE);
  }
  if (!(subcommand in HELP)) {
    fail(`subcomando desconhecido: "${subcommand}"`, EXIT_USAGE);
  }

  const parsed: ParsedInvocation = {
    subcommand,
    positionals: [],
    flags: new Map(),
    json: false,
    help: false,
  };

  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) continue; // inalcançável; satisfaz noUncheckedIndexedAccess
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      if (!known.has(arg)) {
        fail(`flag desconhecida: "${arg}"\n${HELP[subcommand]}`, EXIT_USAGE);
      }
      if (!valueFlags.has(arg)) {
        parsed.flags.set(arg, true);
        continue;
      }
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) {
        fail(`flag "${arg}" exige um valor\n${HELP[subcommand]}`, EXIT_USAGE);
      }
      if (arg === '--ref') {
        const existing = parsed.flags.get('--ref');
        const refs = Array.isArray(existing) ? existing : [];
        refs.push(value);
        parsed.flags.set('--ref', refs);
      } else {
        parsed.flags.set(arg, value);
      }
      i++;
      continue;
    }
    parsed.positionals.push(arg);
  }
  return parsed;
}

function requireFlagValue(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function requirePositional(positionals: readonly string[], index: number, what: string): string {
  const value = positionals[index];
  if (value === undefined) fail(`faltou ${what}`, EXIT_USAGE);
  return value;
}

function splitDomains(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const domains = raw.split(',').map((d) => d.trim()).filter((d) => d.length > 0);
  return domains.length > 0 ? domains : undefined;
}

// ---------------------------------------------------------------------------
// Montagem da requisição por subcomando
// ---------------------------------------------------------------------------

function buildSearch(parsed: ParsedInvocation): { endpoint: string; body: BridgeSearchRequest } {
  const query = requirePositional(parsed.positionals, 0, 'a query entre aspas');
  const body: BridgeSearchRequest = { query };
  const allow = splitDomains(requireFlagValue(parsed.flags, '--allow'));
  const block = splitDomains(requireFlagValue(parsed.flags, '--block'));
  if (allow !== undefined) body.allowDomains = allow;
  if (block !== undefined) body.blockedDomains = block;
  const model = requireFlagValue(parsed.flags, '--model');
  if (model !== undefined) body.model = model;
  const out = requireFlagValue(parsed.flags, '--out');
  if (out !== undefined) body.out = path.resolve(process.cwd(), out);
  return { endpoint: '/search', body };
}

function buildDataOcean(parsed: ParsedInvocation): { endpoint: string; body: BridgeDataOceanRequest } {
  const question = requirePositional(parsed.positionals, 0, 'a pergunta entre aspas');
  const body: BridgeDataOceanRequest = { question };
  const model = requireFlagValue(parsed.flags, '--model');
  if (model !== undefined) body.model = model;
  const out = requireFlagValue(parsed.flags, '--out');
  if (out !== undefined) body.out = path.resolve(process.cwd(), out);
  return { endpoint: '/data-ocean', body };
}

function buildOcr(parsed: ParsedInvocation): { endpoint: string; body: BridgeOcrRequest } {
  const rawPath = requirePositional(parsed.positionals, 0, 'o caminho do arquivo');
  const body: BridgeOcrRequest = { filePath: path.resolve(process.cwd(), rawPath) };
  const effort = requireFlagValue(parsed.flags, '--effort');
  if (effort !== undefined) {
    if (effort !== 'medium' && effort !== 'advanced') {
      fail(`--effort deve ser "medium" ou "advanced" (recebido: "${effort}")`, EXIT_USAGE);
    }
    body.effort = effort;
  }
  if (parsed.flags.get('--force') === true) body.force = true;
  return { endpoint: '/ocr', body };
}

function buildImage(parsed: ParsedInvocation): { endpoint: string; body: BridgeImageRequest } {
  const prompt = requirePositional(parsed.positionals, 0, 'o prompt entre aspas');
  const body: BridgeImageRequest = { prompt };
  const refs = parsed.flags.get('--ref');
  if (Array.isArray(refs)) body.refs = refs.map((ref) => path.resolve(process.cwd(), ref));
  const out = requireFlagValue(parsed.flags, '--out');
  if (out !== undefined) body.out = path.resolve(process.cwd(), out);
  const model = requireFlagValue(parsed.flags, '--model');
  if (model !== undefined) body.model = model;
  return { endpoint: '/image', body };
}

function buildWorker(parsed: ParsedInvocation): { endpoint: string; body: BridgeWorkerRequest } {
  const task = requirePositional(parsed.positionals, 0, 'a tarefa entre aspas');
  const body: BridgeWorkerRequest = { task };
  const mode = requireFlagValue(parsed.flags, '--mode');
  if (mode !== undefined) {
    if (mode !== 'nano' && mode !== 'flex') {
      fail(`--mode deve ser "nano" ou "flex" (recebido: "${mode}")`, EXIT_USAGE);
    }
    body.mode = mode;
  }
  const id = requireFlagValue(parsed.flags, '--id');
  if (id !== undefined) body.workerId = id;
  return { endpoint: '/worker', body };
}

function buildVerify(parsed: ParsedInvocation): { endpoint: string; body: BridgeVerifyRequest } {
  const request = requirePositional(parsed.positionals, 0, 'o pedido original entre aspas');
  const body: BridgeVerifyRequest = { request };
  const outputs = requireFlagValue(parsed.flags, '--outputs');
  if (outputs !== undefined) body.outputs = outputs;
  const model = requireFlagValue(parsed.flags, '--model');
  if (model !== undefined) body.model = model;
  return { endpoint: '/verify', body };
}

/**
 * Parse dos argumentos JSON da tool. Tenta o texto puro; se falhar e houver
 * aspas escapadas (`\"`), tenta de novo sem o escape — no Windows, a camada
 * `pwsh -Command` + wrapper `.cmd` preserva `{\"chave\":...}` mas REMOVE as
 * aspas simples de `'{"chave":...}'`. A recuperação cobre os dois mundos.
 */
function parseToolArgs(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const attempt = (text: string): unknown | undefined => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  };
  let parsed = attempt(raw);
  if (parsed === undefined && raw.includes('\\"')) {
    parsed = attempt(raw.replaceAll('\\"', '"'));
  }
  if (parsed === undefined) {
    return {
      ok: false,
      error:
        `argumentos da tool não são JSON válido: '${raw.slice(0, 120)}'. ` +
        `No Windows/PowerShell escape as aspas: '{\\"chave\\":\\"valor\\"}'`,
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `argumentos da tool devem ser um objeto JSON (recebido: ${raw.slice(0, 80)})` };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

function buildMcp(parsed: ParsedInvocation): { endpoint: string; body: BridgeMcpRequest } {
  const action = parsed.positionals[0];
  if (action !== 'list' && action !== 'describe' && action !== 'call') {
    fail(
      `ação inválida: "${action ?? '(ausente)'}". Uso:\n${HELP.mcp}`,
      EXIT_USAGE,
    );
  }
  const body: BridgeMcpRequest = { action };
  if (action === 'list') {
    const server = parsed.positionals[1];
    if (server !== undefined) body.server = server;
    return { endpoint: '/mcp', body };
  }
  const server = requirePositional(parsed.positionals, 1, `o nome do servidor MCP (ninho-mcp ${action} <server> <tool>)`);
  const tool = requirePositional(parsed.positionals, 2, `o nome da tool (ninho-mcp ${action} <server> <tool>)`);
  body.server = server;
  body.tool = tool;
  if (action === 'call') {
    const rawArgs = parsed.positionals[3];
    if (rawArgs !== undefined) {
      const result = parseToolArgs(rawArgs);
      if (!result.ok) fail(result.error, EXIT_USAGE);
      body.args = result.args;
    }
  }
  return { endpoint: '/mcp', body };
}

// ---------------------------------------------------------------------------
// Saída humana
// ---------------------------------------------------------------------------

const LABELS: Record<BridgeToolResult['operation'], string> = {
  search: 'busca web',
  data_ocean: 'data ocean',
  ocr: 'ocr',
  image: 'geração de imagem',
  worker: 'worker (subagente)',
  verify: 'verifier independente',
  mcp: 'mcp',
};

function printHuman(result: BridgeToolResult, subcommand: Subcommand): void {
  const label = LABELS[result.operation] ?? subcommand;
  console.log(`[ninho-${label}] ${result.ok ? 'concluído' : 'falhou'}`);
  if (result.model !== undefined) console.log(`modelo: ${result.model}`);
  if (result.cacheHit !== undefined) console.log(`cache: ${result.cacheHit ? 'HIT' : 'MISS'}`);
  if (result.outputPath !== undefined) console.log(`salvo em: ${result.outputPath}`);
  if (result.summary !== undefined) console.log(result.summary);
  const brl = formatBrl(result.costBrl);
  if (brl !== '') console.log(brl);
  if (!result.ok && result.error !== undefined) console.error(`erro: ${result.error}`);
}

/** Saída humana do `ninho-mcp` (list/describe/call). */
function printMcpHuman(result: BridgeToolResult): void {
  if (!result.ok) {
    console.error(`[ninho-mcp] falhou: ${result.error ?? 'erro desconhecido'}`);
    return;
  }
  const data = (result.data ?? {}) as {
    action?: string;
    tools?: Array<{ server: string; name: string; description: string }>;
    descriptor?: { server: string; name: string; description: string; inputSchema: unknown };
    call?: { server: string; tool: string; isError: boolean; text: string };
  };
  if (data.tools !== undefined) {
    console.log(`[ninho-mcp] ${data.tools.length} tool(s) disponível(is):`);
    for (const tool of data.tools) {
      const description = tool.description.length > 0 ? ` — ${tool.description}` : '';
      console.log(`  ${tool.server}:${tool.name}${description}`);
    }
    return;
  }
  if (data.descriptor !== undefined) {
    const d = data.descriptor;
    console.log(`[ninho-mcp] ${d.server}:${d.name}`);
    if (d.description.length > 0) console.log(d.description);
    console.log(JSON.stringify(d.inputSchema, null, 2));
    return;
  }
  if (data.call !== undefined) {
    console.log(`[ninho-mcp] ${data.call.server}:${data.call.tool} ${data.call.isError ? '(isError)' : 'ok'}`);
    console.log(data.call.text);
    return;
  }
  if (result.summary !== undefined) console.log(result.summary);
}

// ---------------------------------------------------------------------------
// Chamada à ponte
// ---------------------------------------------------------------------------

async function callBridge(endpoint: string, body: unknown): Promise<BridgeToolResult> {
  const url = process.env['NINHO_BRIDGE_URL'];
  const token = process.env['NINHO_BRIDGE_TOKEN'];
  if (url === undefined || url === '' || token === undefined || token === '') {
    fail(
      'variáveis de ambiente da ponte ausentes: defina NINHO_BRIDGE_URL e NINHO_BRIDGE_TOKEN (injetadas pela sessão do Ninho). MARITACA_API_KEY nunca é usada por este comando.',
      EXIT_USAGE,
    );
  }

  let response: Response;
  try {
    response = await fetch(new URL(endpoint, url), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`falha ao conectar à ponte IPC em ${url}: ${message}`, EXIT_BRIDGE);
  }

  const text = await response.text();
  if (response.status !== 200) {
    fail(`a ponte IPC respondeu HTTP ${String(response.status)}: ${text}`, EXIT_BRIDGE);
  }
  let result: unknown;
  try {
    result = JSON.parse(text) as unknown;
  } catch {
    fail(`resposta da ponte IPC não é JSON válido: ${text.slice(0, 200)}`, EXIT_BRIDGE);
  }
  if (typeof result !== 'object' || result === null || !('ok' in result)) {
    fail(`resposta inesperada da ponte IPC: ${text.slice(0, 200)}`, EXIT_BRIDGE);
  }
  return result as BridgeToolResult;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(HELP[parsed.subcommand]);
    process.exit(0);
  }

  if (parsed.subcommand === 'mcp') {
    const built = buildMcp(parsed);
    const result = await callBridge(built.endpoint, built.body);
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printMcpHuman(result);
    }
    process.exit(result.ok ? 0 : EXIT_BRIDGE);
  }

  const built =
    parsed.subcommand === 'search'
      ? buildSearch(parsed)
      : parsed.subcommand === 'data-ocean'
        ? buildDataOcean(parsed)
        : parsed.subcommand === 'ocr'
          ? buildOcr(parsed)
          : parsed.subcommand === 'worker'
            ? buildWorker(parsed)
            : parsed.subcommand === 'verify'
              ? buildVerify(parsed)
              : buildImage(parsed);

  const result = await callBridge(built.endpoint, built.body);

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(result, parsed.subcommand);
  }
  process.exit(result.ok ? 0 : EXIT_BRIDGE);
}

await main();
