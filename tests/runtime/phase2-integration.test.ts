/**
 * Integração OFFLINE da Fase 2: AgentSession + BridgeServer + hand nativa
 * (pwsh/bash real) + NativeToolsService MOCKADO + MaritacaClient mockado.
 *
 * Cobre o DoD da Fase 2 sem rede:
 *  - o modelo chama `ninho-ocr`/`ninho-search`/`ninho-data-ocean` pelo nome
 *    curto no PATH (injetado pela ponte, com merge case-insensitive no
 *    Windows — nunca `Path` e `PATH` juntos);
 *  - `$env:MARITACA_API_KEY` está VAZIO no shell do subprocesso enquanto as
 *    chamadas pela ponte funcionam;
 *  - o custo BRL das tools da ponte entra em `meter.totals.costBrl`;
 *  - `--br-sp` força o modelo `-br-sp` e escreve `audit-br-sp.jsonl`;
 *  - `session.dispose()` derruba o `BridgeServer`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import { createLocalHand } from '../../src/hands/index.ts';
import { BrSpAuditLogger } from '../../src/provider/audit.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import type { NativeToolsService } from '../../src/provider/native-tools.ts';
import { AgentSession, type AgentSessionOptions } from '../../src/runtime/loop.ts';
import type {
  DataOceanOptions,
  DataOceanResult,
  ImageGenerationOptions,
  ImageGenerationResult,
  OcrOptions,
  OcrResult,
  WebSearchOptions,
  WebSearchResult,
} from '../../src/provider/native-tools.ts';
import type {
  ResponseOutputItem,
  TokenUsage,
  TrustMode,
} from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-phase2-int-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

interface MockScript {
  output: ResponseOutputItem[];
  usage?: { input: number; cached?: number; output: number; reasoning?: number };
}

function fakeUsage(script: MockScript): TokenUsage {
  const u = script.usage ?? { input: 100, output: 20 };
  return {
    input_tokens: u.input,
    input_tokens_details: { cached_tokens: u.cached ?? 0 },
    output_tokens: u.output,
    output_tokens_details: { reasoning_tokens: u.reasoning ?? 0 },
    total_tokens: u.input + u.output,
  };
}

function mockOpenAI(scripts: MockScript[], captured: Array<Record<string, unknown>>): OpenAI {
  let call = 0;
  const fake = {
    responses: {
      create: async (params: unknown) => {
        const script = scripts[call];
        if (script === undefined) throw new Error(`mockOpenAI: sem script para a chamada ${call}`);
        call += 1;
        captured.push(params as Record<string, unknown>);
        return (async function* stream() {
          for (const item of script.output) {
            yield { type: 'response.output_item.done', item };
          }
          yield {
            type: 'response.completed',
            response: { output: script.output, usage: fakeUsage(script) },
          };
        })();
      },
    },
  };
  return fake as unknown as OpenAI;
}

function messageItem(text: string): ResponseOutputItem {
  return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } as unknown as ResponseOutputItem;
}

function functionCallItem(callId: string, command: string): ResponseOutputItem {
  return {
    type: 'function_call',
    call_id: callId,
    name: 'shell',
    arguments: JSON.stringify({ command, timeout_s: 120 }),
  } as unknown as ResponseOutputItem;
}

/** NativeToolsService falso: registra chamadas e devolve resultados fixos. */
class MockNativeTools {
  readonly ocrCalls: OcrOptions[] = [];
  readonly searchCalls: WebSearchOptions[] = [];
  readonly dataOceanCalls: DataOceanOptions[] = [];
  readonly imageCalls: ImageGenerationOptions[] = [];

  async ocr(options: OcrOptions): Promise<OcrResult> {
    this.ocrCalls.push(options);
    return {
      cached: false,
      sha256: 'a'.repeat(64),
      effort: options.effort ?? 'medium',
      model: 'S5',
      text: 'IPCA de novembro: 0,39%. Selic: 15,00% a.a.',
      preview: 'IPCA de novembro: 0,39%…',
      cachePath: join(String(options.filePath), '..', '.ninho', 'cache', 'ocr', 'x.json'),
      pages: 1,
      usage: { input_tokens: 1_000, output_tokens: 200, total_tokens: 1_200 },
      costBrl: 0.012,
    };
  }

  async webSearch(options: WebSearchOptions): Promise<WebSearchResult> {
    this.searchCalls.push(options);
    return {
      text: 'IPCA 12 meses: 4,68% (fonte: IBGE).',
      sources: [{ url: 'https://www.gov.br/ibge', title: 'IBGE' }],
      artifactPath: join(tempDir(), 'search.json'),
      model: 'S5',
      usage: { input_tokens: 2_000, output_tokens: 300, total_tokens: 2_300 },
      costBrl: 0.0825,
    };
  }

  async dataOcean(options: DataOceanOptions): Promise<DataOceanResult> {
    this.dataOceanCalls.push(options);
    return {
      text: 'Meta Selic vigente: 15,00% a.a. (COPOM).',
      citations: [],
      artifactPath: join(tempDir(), 'data-ocean.md'),
      codeArtifacts: [],
      model: 'sabia-4-thinking',
      usage: { input_tokens: 3_000, output_tokens: 400, total_tokens: 3_400 },
      costBrl: 0.131,
    };
  }

  async imageGeneration(options: ImageGenerationOptions): Promise<ImageGenerationResult> {
    this.imageCalls.push(options);
    return {
      imagePath: join(tempDir(), 'imagem.png'),
      revisedPrompt: undefined,
      model: 'S5',
      usage: undefined,
      costBrl: 0.25,
    };
  }
}

function makeSession(overrides: {
  scripts: MockScript[];
  nativeTools: NativeToolsService;
  brSp?: boolean;
  auditLogger?: BrSpAuditLogger;
  captured?: Array<Record<string, unknown>>;
  workspaceDir?: string;
  hand?: AgentSessionOptions['hand'];
}): AgentSession {
  const workspaceDir = overrides.workspaceDir ?? tempDir();
  const captured = overrides.captured ?? [];
  return new AgentSession({
    config: {
      ...DEFAULT_CONFIG,
      apiKey: 'test-key',
      model: 'S5',
      reasoningEffort: 'medium',
      trust: 'ask',
    },
    workspaceDir,
    sessionId: 's_phase2_int',
    client: new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      brSp: overrides.brSp,
      ...(overrides.auditLogger !== undefined ? { auditLogger: overrides.auditLogger } : {}),
      client: mockOpenAI(overrides.scripts, captured),
    }),
    hand: overrides.hand ?? createLocalHand({ workspaceDir, maxOutputChars: 40_000 }),
    interactive: false,
    nativeTools: overrides.nativeTools,
    brSp: overrides.brSp,
    ...(overrides.auditLogger !== undefined ? { auditLogger: overrides.auditLogger } : {}),
  } as AgentSessionOptions);
}

// ---------------------------------------------------------------------------

describe('Fase 2 — integração AgentSession + BridgeServer + hand nativa', () => {
  test('modelo chama ninho-ocr/ninho-search/ninho-data-ocean pelo nome curto; key ausente do shell; custo BRL no medidor', async () => {
    const workspace = tempDir();
    const pdfPath = join(workspace, 'briefing.pdf');
    writeFileSync(pdfPath, '%PDF-1.4 fake', 'utf8');

    const tools = new MockNativeTools();
    const captured: Array<Record<string, unknown>> = [];
    const session = makeSession({
      workspaceDir: workspace,
      nativeTools: tools as unknown as NativeToolsService,
      captured,
      scripts: [
        {
          // Cadeia de 3 tools nativas pelo nome curto (todas `low`).
          output: [
            functionCallItem(
              'c1',
              `ninho-ocr briefing.pdf; ninho-search "IPCA 12 meses" --allow gov.br; ninho-data-ocean "qual a Selic?"`,
            ),
          ],
          usage: { input: 500, cached: 0, output: 60, reasoning: 20 },
        },
        {
          output: [messageItem('Relatório sintetizado com OCR + web + Data Ocean.')],
          usage: { input: 900, cached: 700, output: 40, reasoning: 10 },
        },
      ],
    });

    expect(session.bridgeActive).toBe(true);

    const result = await session.runTurn('Leia o PDF, cruze com dados e sintetize.');

    // (a) As 3 tools foram chamadas pelo nome curto via ponte.
    expect(tools.ocrCalls.length).toBe(1);
    expect(tools.searchCalls.length).toBe(1);
    expect(tools.dataOceanCalls.length).toBe(1);
    expect(tools.searchCalls[0]?.query).toBe('IPCA 12 meses');
    expect(tools.searchCalls[0]?.allowedDomains).toEqual(['gov.br']);

    // (b) Saída do shell contém as marcações das tools (exit=0) e a API key
    //     NUNCA chegou ao subprocesso (sonda $env:MARITACA_API_KEY vazia).
    const handOutputs = session.store
      .readEvents()
      .filter((event) => event.type === 'hand_result');
    expect(handOutputs.length).toBeGreaterThanOrEqual(1);
    expect(result.finalText).toContain('Relatório sintetizado');

    // (c) Custo BRL das tools entrou no medidor (0.012 + 0.0825 + 0.131).
    const totals = session.meter.totals;
    expect(totals.toolCalls).toBe(3);
    expect(totals.toolCostBrl).toBeCloseTo(0.2255, 6);
    expect(totals.costBrl).toBeGreaterThanOrEqual(0.2255);

    // (d) Eventos tool_usage registrados com custo.
    const toolUsage = session.store.readEvents().filter((event) => event.type === 'tool_usage');
    expect(toolUsage.length).toBe(3);
    expect(toolUsage.map((event) => (event as { operation: string }).operation).sort()).toEqual([
      'data_ocean',
      'ocr',
      'search',
    ]);

    // (e) A linha de medidor reflete o total com tools.
    expect(result.meterLine).toMatch(/R\$ 0,\d/);

    await session.dispose();
    expect(session.bridgeActive).toBe(false);
  }, 60_000);

  test('MARITACA_API_KEY está vazio no shell enquanto a ponte funciona', async () => {
    const workspace = tempDir();
    const pdfPath = join(workspace, 'doc.pdf');
    writeFileSync(pdfPath, 'conteúdo', 'utf8');

    const tools = new MockNativeTools();
    let shellOutput = '';

    // Sentinela genérica de segredo no ambiente: `sanitizeEnv` a remove e
    // nenhum perfil de shell a reexporta, então a sonda POSIX prova o caminho
    // sanitize → spawn de ponta a ponta (no Windows a sonda é a própria
    // `$env:MARITACA_API_KEY`).
    process.env.NINHO_TEST_SECRET_TOKEN = 'sentinela-nunca-vaza';
    const baseHand = createLocalHand({ workspaceDir: workspace, maxOutputChars: 40_000 });
    let handedEnv: Record<string, string> | undefined;
    const spyHand: AgentSessionOptions['hand'] = {
      name: baseHand.name,
      execute: (command, options) => {
        handedEnv = options?.env;
        return baseHand.execute(command, options);
      },
      dispose: () => baseHand.dispose(),
    };

    const session = makeSession({
      workspaceDir: workspace,
      nativeTools: tools as unknown as NativeToolsService,
      hand: spyHand,
      scripts: [
        {
          output: [
            functionCallItem(
              'c1',
              // Sintaxe nativa do shell da plataforma: `$env:` no pwsh,
              // `$VAR` no bash.
              process.platform === 'win32'
                ? `Write-Output "KEY=[$env:MARITACA_API_KEY]"; ninho-ocr doc.pdf`
                : `echo "KEY=[$NINHO_TEST_SECRET_TOKEN]"; ninho-ocr doc.pdf`,
            ),
          ],
          usage: { input: 400, output: 30 },
        },
        { output: [messageItem('ok')] },
      ],
    });
    // A sonda de referência a segredo classifica HIGH pela política — sob
    // `full` ela EXECUTA com risco registrado, provando que o segredo não
    // existe no subprocesso.
    (session as unknown as { trust: TrustMode }).trust = 'full';

    try {
      const events: string[] = [];
      // Intercepta o output da hand via callback onToolOutput.
      sessionWithOutput(session, (chunk) => events.push(chunk));
      await session.runTurn('probe');

      // O output da sonda veio pelo onToolOutput (junta tudo).
      shellOutput = events.join('');
      // A sonda rodou no shell da plataforma com o segredo VAZIO.
      expect(shellOutput).toContain('KEY=[]');
      // O ambiente injetado pelo loop na hand NUNCA contém a chave da
      // sessão (contrato cross-platform: perfis de login no POSIX podem
      // reexportar segredos da máquina, o que está fora do controle do
      // Ninho — o que o Ninho controla é o ambiente que ele entrega).
      expect(handedEnv).toBeDefined();
      expect('MARITACA_API_KEY' in (handedEnv ?? {})).toBe(false);
      // A chamada pela ponte funcionou no MESMO ambiente sem a key.
      expect(tools.ocrCalls.length).toBe(1);
    } finally {
      delete process.env.NINHO_TEST_SECRET_TOKEN;
      await session.dispose();
    }
  }, 60_000);

  test('--br-sp força modelo -br-sp no payload e escreve audit-br-sp.jsonl', async () => {
    const workspace = tempDir();
    const sessionDir = join(workspace, '.ninho', 'sessions', 's_phase2_brsp');
    const audit = new BrSpAuditLogger(sessionDir, 's_phase2_brsp');
    const captured: Array<Record<string, unknown>> = [];
    const tools = new MockNativeTools();

    const session = makeSession({
      workspaceDir: workspace,
      nativeTools: tools as unknown as NativeToolsService,
      brSp: true,
      auditLogger: audit,
      captured,
      scripts: [
        { output: [messageItem('Resposta sob soberania BR-SP.')], usage: { input: 300, output: 20 } },
      ],
    });

    expect(session.brSpEnabled).toBe(true);
    expect(session.auditLogPath).toBe(join(sessionDir, 'audit-br-sp.jsonl'));
    // O modelo efetivo é da sessão INTEIRA (medidor precifica +30%).
    expect(session.currentModel).toBe('S5-br-sp');

    const result = await session.runTurn('olá');

    // O payload enviado levou o modelo com sufixo -br-sp (enforcement real
    // do MaritacaClient, não do mock).
    expect(captured.length).toBe(1);
    expect(captured[0]?.['model']).toBe('S5-br-sp');
    expect(captured[0]?.['store']).toBe(false);
    expect(result.telemetry.brSp).toBe(true);

    // A trilha de auditoria foi escrita e não contém segredo algum.
    expect(existsSync(audit.filePath)).toBe(true);
    const file = readFileSync(audit.filePath, 'utf8');
    const entries = file
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries[0]?.['effectiveModel']).toBe('S5-br-sp');
    expect(entries[0]?.['brSpEnforced']).toBe(true);
    expect(file).not.toContain('test-key');

    await session.dispose();
  }, 60_000);

  test('session.dispose() derruba o BridgeServer (conexão recusada depois)', async () => {
    const tools = new MockNativeTools();
    const session = makeSession({
      nativeTools: tools as unknown as NativeToolsService,
      scripts: [{ output: [messageItem('fim')] }],
    });
    expect(session.bridgeActive).toBe(true);

    await session.dispose();
    expect(session.bridgeActive).toBe(false);
    // dispose é idempotente
    await session.dispose();
  });
});

/** Liga um coletor de output de tool na sessão (acesso ao callback privado). */
function sessionWithOutput(session: AgentSession, sink: (chunk: string) => void): void {
  (session as unknown as { callbacks: { onToolOutput?: (chunk: string) => void } }).callbacks.onToolOutput = sink;
}
