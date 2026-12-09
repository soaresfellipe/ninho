// ---------------------------------------------------------------------------
// Testes da ponte IPC local (`src/hands/bridge-server.ts`) e dos wrappers CLI
// `bin/ninho-*`. 100% offline: handlers mockados, sem rede externa.
// ---------------------------------------------------------------------------

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  BridgeServer,
  type BridgeDataOceanRequest,
  type BridgeImageRequest,
  type BridgeOcrRequest,
  type BridgeSearchRequest,
  type BridgeToolHandlers,
  type BridgeToolResult,
  type BridgeToolUsageEvent,
} from '../../src/hands/bridge-server.ts';
import { sanitizeEnv } from '../../src/runtime/policy.ts';

// ---------------------------------------------------------------------------
// Handlers mockados determinísticos
// ---------------------------------------------------------------------------

const USAGE = {
  input_tokens: 100,
  output_tokens: 50,
  total_tokens: 150,
};

function mockHandlers(captured: {
  search?: BridgeSearchRequest;
  dataOcean?: BridgeDataOceanRequest;
  ocr?: BridgeOcrRequest;
  image?: BridgeImageRequest;
}): BridgeToolHandlers {
  return {
    webSearch: async (req) => {
      captured.search = req;
      return { ok: true, operation: 'search', model: req.model ?? 'S5', summary: `busca: ${req.query}`, costBrl: 0.0165, usage: USAGE, data: { allowDomains: req.allowDomains ?? [] } };
    },
    dataOcean: async (req) => {
      captured.dataOcean = req;
      return {
        ok: true,
        operation: 'data_ocean',
        model: 'sabia-4-thinking',
        summary: `resposta: ${req.question}`,
        ...(req.out !== undefined ? { outputPath: req.out } : {}),
        costBrl: 0.42,
        usage: USAGE,
      };
    },
    ocr: async (req) => {
      captured.ocr = req;
      return { ok: true, operation: 'ocr', cacheHit: req.force !== true, outputPath: req.filePath, summary: 'texto extraído (prévia)', costBrl: 0.02 };
    },
    imageGeneration: async (req) => {
      captured.image = req;
      return {
        ok: true,
        operation: 'image',
        model: req.model ?? 'S5',
        ...(req.out !== undefined ? { outputPath: req.out } : {}),
        summary: `imagem: ${req.prompt}`,
        costBrl: 0.25,
      };
    },
  };
}

function authHeader(token: string): string {
  return `Bearer ${token}`;
}

const EXIT_CODE_USAGE = 2;

// Captura compartilhada entre handlers mockados (unitários e E2E).
let captured: Parameters<typeof mockHandlers>[0] = {};
let usageEvents: BridgeToolUsageEvent[] = [];

function resetCaptures(): void {
  captured = {};
  usageEvents = [];
}

// ---------------------------------------------------------------------------
// Unitários: servidor HTTP + autenticação + rotas
// ---------------------------------------------------------------------------

describe('BridgeServer (unitários)', () => {
  let server: BridgeServer;
  let token: string;

  beforeAll(() => {
    resetCaptures();
    server = new BridgeServer({
      handlers: mockHandlers(captured),
      onToolUsage: (event) => usageEvents.push(event),
    });
    server.start();
    token = server.getEnv().NINHO_BRIDGE_TOKEN;
  });

  afterAll(async () => {
    await server.stop();
  });

  test('binda em 127.0.0.1 com porta efêmera', () => {
    const env = server.getEnv();
    expect(env.NINHO_BRIDGE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.NINHO_BRIDGE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(server.getBinDir().toLowerCase()).toContain(path.join('bin').toLowerCase());
  });

  test('getEnv/getBinDir falham antes de start()', () => {
    const lazy = new BridgeServer({ handlers: mockHandlers({}) });
    expect(() => lazy.getEnv()).toThrow();
    lazy.start();
    expect(lazy.getEnv().NINHO_BRIDGE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(lazy.url).toBe(lazy.getEnv().NINHO_BRIDGE_URL);
  });

  test('rejeita requisição sem token com 401 (incluindo /health)', async () => {
    const res = await fetch(`${server.url}/health`);
    expect(res.status).toBe(401);
  });

  test('rejeita token errado com 401', async () => {
    const res = await fetch(`${server.url}/health`, { headers: { authorization: authHeader('f'.repeat(64)) } });
    expect(res.status).toBe(401);
    const post = await fetch(`${server.url}/search`, {
      method: 'POST',
      headers: { authorization: authHeader('f'.repeat(64)) },
      body: JSON.stringify({ query: 'x' }),
    });
    expect(post.status).toBe(401);
  });

  test('rejeita header Authorization malformado (sem Bearer)', async () => {
    const res = await fetch(`${server.url}/health`, { headers: { authorization: token } });
    expect(res.status).toBe(401);
  });

  test('GET /health com token válido responde { ok: true }', async () => {
    const res = await fetch(`${server.url}/health`, { headers: { authorization: authHeader(token) } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test('POST /search chama handler com argumentos parseados e dispara onToolUsage', async () => {
    const res = await fetch(`${server.url}/search`, {
      method: 'POST',
      headers: { authorization: authHeader(token), 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'inflação IPCA 2026', allowDomains: ['gov.br', 'ibge.gov.br'], blockedDomains: ['pt.wikipedia.org'], model: 'S5-nano', out: 'C:\\tmp\\r.json' }),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as BridgeToolResult;
    expect(result.ok).toBe(true);
    expect(result.operation).toBe('search');
    expect(captured.search?.query).toBe('inflação IPCA 2026');
    expect(captured.search?.allowDomains).toEqual(['gov.br', 'ibge.gov.br']);
    expect(captured.search?.blockedDomains).toEqual(['pt.wikipedia.org']);
    expect(captured.search?.model).toBe('S5-nano');
    expect(captured.search?.out).toBe('C:\\tmp\\r.json');
    expect(usageEvents.length).toBe(1);
    expect(usageEvents[0]?.operation).toBe('search');
    expect(usageEvents[0]?.costBrl).toBeCloseTo(0.0165);
    expect(usageEvents[0]?.usage?.total_tokens).toBe(150);
  });

  test('POST /data-ocean e POST /image passam caminhos e modelo', async () => {
    const ocean = await fetch(`${server.url}/data-ocean`, {
      method: 'POST',
      headers: { authorization: authHeader(token), 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'PIB do Brasil em 2025?', out: 'C:\\tmp\\resposta.md', model: 'sabia-4-thinking' }),
    });
    expect(ocean.status).toBe(200);
    expect(captured.dataOcean?.question).toBe('PIB do Brasil em 2025?');
    expect(captured.dataOcean?.out).toBe('C:\\tmp\\resposta.md');

    const image = await fetch(`${server.url}/image`, {
      method: 'POST',
      headers: { authorization: authHeader(token), 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'um sabiá', refs: ['C:\\tmp\\a.png', 'C:\\tmp\\b.png'], out: 'C:\\tmp\\saida.png', model: 'S5' }),
    });
    expect(image.status).toBe(200);
    expect(captured.image?.refs).toEqual(['C:\\tmp\\a.png', 'C:\\tmp\\b.png']);
    expect(captured.image?.out).toBe('C:\\tmp\\saida.png');
    expect(usageEvents.length).toBe(3);
  });

  test('POST /ocr passa filePath absoluto, effort e force', async () => {
    const res = await fetch(`${server.url}/ocr`, {
      method: 'POST',
      headers: { authorization: authHeader(token), 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: 'C:\\docs\\relatorio.pdf', effort: 'advanced', force: true }),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as BridgeToolResult;
    expect(result.cacheHit).toBe(false);
    expect(captured.ocr?.filePath).toBe('C:\\docs\\relatorio.pdf');
    expect(captured.ocr?.effort).toBe('advanced');
    expect(captured.ocr?.force).toBe(true);
  });

  test('JSON malformado responde 400', async () => {
    const res = await fetch(`${server.url}/search`, {
      method: 'POST',
      headers: { authorization: authHeader(token), 'content-type': 'application/json' },
      body: '{isto não é json',
    });
    expect(res.status).toBe(400);
  });

  test('campos obrigatórios ausentes respondem 400', async () => {
    const res = await fetch(`${server.url}/search`, {
      method: 'POST',
      headers: { authorization: authHeader(token), 'content-type': 'application/json' },
      body: JSON.stringify({ allowDomains: ['gov.br'] }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('query');
  });

  test('rota desconhecida responde 404 e método errado responde 405', async () => {
    const notFound = await fetch(`${server.url}/rota-que-nao-existe`, { headers: { authorization: authHeader(token) } });
    expect(notFound.status).toBe(404);
    // `/mcp` agora é rota real: método errado (GET) responde 405.
    const wrongMethodMcp = await fetch(`${server.url}/mcp`, { headers: { authorization: authHeader(token) } });
    expect(wrongMethodMcp.status).toBe(405);
    const wrongMethod = await fetch(`${server.url}/search`, { headers: { authorization: authHeader(token) } });
    expect(wrongMethod.status).toBe(405);
  });

  test('handler que lança exceção responde 500 com ok:false', async () => {
    const boom = new BridgeServer({
      handlers: {
        ...mockHandlers({}),
        ocr: async () => {
          throw new Error('disco cheio');
        },
      },
    });
    boom.start();
    try {
      const env = boom.getEnv();
      const res = await fetch(`${env.NINHO_BRIDGE_URL}/ocr`, {
        method: 'POST',
        headers: { authorization: authHeader(env.NINHO_BRIDGE_TOKEN), 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: 'C:\\x.pdf' }),
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as BridgeToolResult;
      expect(body.ok).toBe(false);
      expect(body.error).toContain('disco cheio');
    } finally {
      await boom.stop();
    }
  });

  test('stop() encerra o servidor (conexão recusada depois)', async () => {
    const short = new BridgeServer({ handlers: mockHandlers({}) });
    short.start();
    const env = short.getEnv();
    expect((await fetch(`${env.NINHO_BRIDGE_URL}/health`, { headers: { authorization: authHeader(env.NINHO_BRIDGE_TOKEN) } })).status).toBe(200);
    await short.stop();
    await expect(fetch(`${env.NINHO_BRIDGE_URL}/health`, { headers: { authorization: authHeader(env.NINHO_BRIDGE_TOKEN) } })).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Interação com sanitizeEnv (documenta o requisito de whitelist na Fase 2)
// ---------------------------------------------------------------------------

describe('sanitizeEnv × NINHO_BRIDGE_* (contrato com a integração do loop)', () => {
  test('sanitizeEnv remove NINHO_BRIDGE_TOKEN (padrão *_TOKEN) mas mantém NINHO_BRIDGE_URL', () => {
    const clean = sanitizeEnv({
      ...process.env,
      MARITACA_API_KEY: 'chave-secreta-nunca-vazar',
      NINHO_BRIDGE_URL: 'http://127.0.0.1:9',
      NINHO_BRIDGE_TOKEN: 'abcd',
    } as NodeJS.ProcessEnv);
    expect(clean['NINHO_BRIDGE_TOKEN']).toBeUndefined();
    expect(clean['NINHO_BRIDGE_URL']).toBe('http://127.0.0.1:9');
    expect(clean['MARITACA_API_KEY']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// E2E real: pwsh → wrapper .cmd → bun bin/ninho-tool.ts → ponte HTTP
// (com MARITACA_API_KEY ausente do ambiente do subprocesso)
// ---------------------------------------------------------------------------

const SECRET = 'e2e-key-never-leak-xyz';

function e2eEnv(binDir: string, url: string, token: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === 'MARITACA_API_KEY') continue; // deve estar ausente do subprocesso
    env[key] = value;
  }
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'Path';
  env[pathKey] = `${binDir}${path.delimiter}${env[pathKey] ?? ''}`;
  env['NINHO_BRIDGE_URL'] = url;
  env['NINHO_BRIDGE_TOKEN'] = token;
  return env;
}

async function runPwsh(command: string, env: Record<string, string>, cwd: string = process.cwd()): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, output: `${stdout}${stderr}` };
}

// O E2E executa binários via pwsh (hand nativa do Windows): no POSIX a
// suíte é pulada para não depender de pwsh instalado.
describe.skipIf(process.platform !== 'win32')('E2E real (pwsh → bin/ninho-* → ponte)', () => {
  let server: BridgeServer;
  let env: Record<string, string>;
  let tmp: string;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'ninho-bridge-e2e-'));
    await writeFile(path.join(tmp, 'documento.pdf'), 'pdf-fake');
    resetCaptures();
    server = new BridgeServer({
      handlers: mockHandlers(captured),
      onToolUsage: (event) => usageEvents.push(event),
    });
    server.start();
    const bridgeEnv = server.getEnv();
    env = e2eEnv(server.getBinDir(), bridgeEnv.NINHO_BRIDGE_URL, bridgeEnv.NINHO_BRIDGE_TOKEN);
  });

  afterAll(async () => {
    await server.stop();
    await rm(tmp, { recursive: true, force: true });
  });

  test('ninho-search com query PT-BR UTF-8 ("inflação IPCA 2026") round-tripa limpo', async () => {
    const { code, output } = await runPwsh('ninho-search "inflação IPCA 2026" --json', env);
    expect(code).toBe(0);
    expect(output).toContain('inflação IPCA 2026');
    expect(output).not.toContain('Ã§'); // mojibake
    expect(captured.search?.query).toBe('inflação IPCA 2026');
    expect(output).not.toContain(SECRET);
  });

  test('ninho-data-ocean salva via handler e reporta custo em BRL', async () => {
    const { code, output } = await runPwsh('ninho-data-ocean "PIB do Brasil em 2025?" --json', env);
    expect(code).toBe(0);
    expect(output).toContain('sabia-4-thinking');
    expect(captured.dataOcean?.question).toBe('PIB do Brasil em 2025?');
  });

  test('ninho-ocr resolve caminho relativo contra o cwd do subprocesso', async () => {
    const { code: ocrCode } = await runPwsh(`ninho-ocr documento.pdf --effort advanced --json`, env, tmp);
    expect(ocrCode).toBe(0);
    const normalized = path.normalize(captured.ocr?.filePath ?? '').toLowerCase();
    expect(normalized).toContain('ninho-bridge-e2e-');
    expect(normalized.endsWith('documento.pdf')).toBe(true);
    expect(captured.ocr?.effort).toBe('advanced');
  });

  test('ninho-image resolve --ref e --out contra o cwd e passa o prompt', async () => {
    const { code, output } = await runPwsh('ninho-image "um sabiá azul" --ref ref.png --out saida.png --json', env, tmp);
    expect(code).toBe(0);
    expect(captured.image?.prompt).toBe('um sabiá azul');
    expect((captured.image?.refs ?? [])[0]?.toLowerCase().endsWith('ref.png')).toBe(true);
    expect((captured.image?.out ?? '').toLowerCase().endsWith('saida.png')).toBe(true);
    expect(output).toContain('um sabiá azul');
  });

  test('MARITACA_API_KEY está ausente do shell do subprocesso e os eventos de uso somam', async () => {
    const probe = await runPwsh('Write-Output "KEY=[$env:MARITACA_API_KEY]"', env);
    expect(probe.code).toBe(0);
    expect(probe.output).toContain('KEY=[]');
    expect(probe.output).not.toContain(SECRET);
    // search + data-ocean + ocr + image dispararam onToolUsage via ponte.
    expect(usageEvents.length).toBeGreaterThanOrEqual(4);
    const totalBrl = usageEvents.reduce((acc, event) => acc + event.costBrl, 0);
    expect(totalBrl).toBeGreaterThan(0);
  });

  test('erro de ponte (token errado) sai com código não-zero e mensagem PT', async () => {
    const badEnv = { ...env, NINHO_BRIDGE_TOKEN: 'f'.repeat(64) };
    const { code, output } = await runPwsh('ninho-search "qualquer coisa"', badEnv);
    expect(code).not.toBe(0);
    expect(output).toContain('401');
  });

  test('variáveis da ponte ausentes produzem erro claro em PT (exit 2)', async () => {
    const noEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith('NINHO_BRIDGE_')) continue;
      noEnv[key] = value;
    }
    // pwsh -Command converte comando nativo que falhou (exit 2) em exit 1
    // próprio; a mensagem em PT é o contrato visível no wrapper.
    const { code, output } = await runPwsh('ninho-search "x"', noEnv);
    expect(code).not.toBe(0);
    expect(output).toContain('NINHO_BRIDGE_URL');
    // O código de saída exato (2) é definido pelo cliente CLI (`bun` direto).
    const proc = Bun.spawn(['bun', path.join('bin', 'ninho-tool.ts'), 'search', 'x'], {
      cwd: process.cwd(),
      env: noEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(EXIT_CODE_USAGE);
  });
});
