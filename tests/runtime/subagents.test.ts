/**
 * Testes OFFLINE dos subagentes da Fase 3 (`src/runtime/subagents.ts`):
 * worker isolado (S5-nano guided + raciocínio aberto capturado), workers em
 * paralelo, acumulação de custo no medidor do PAI, propagação `--br-sp` e
 * verifier independente com contexto limpo + veredito estruturado.
 *
 * Sem rede: MaritacaClient mockado (client injetado) + hand fake.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync as rf, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import { AgentSession } from '../../src/runtime/loop.ts';
import {
  buildVerifierMessage,
  collectVerificationContext,
  parseVerifierVerdict,
  runVerifier,
  runWorker,
  runWorkersParallel,
  type WorkerSharedOptions,
} from '../../src/runtime/subagents.ts';
import { createDeclarativeHooksFromConfig } from '../../src/runtime/hooks.ts';
import type { Hand, ResponseOutputItem, TokenUsage } from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(prefix = 'ninho-subagents-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
  reasoningDeltas?: string[];
  /** Quando presente, a chamada falha se o último input contiver este texto. */
  failIfInputContains?: string;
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
        if (script.failIfInputContains !== undefined) {
          const lastText = JSON.stringify((params as { input?: unknown[] }).input ?? []);
          if (lastText.includes(script.failIfInputContains)) {
            throw new Error('mock: falha proposital desta tarefa');
          }
        }
        return (async function* stream() {
          for (const delta of script.reasoningDeltas ?? []) {
            yield { type: 'response.reasoning_text.delta', delta };
          }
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

function functionCallItem(callId: string, name: string, args: unknown): ResponseOutputItem {
  return { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) } as unknown as ResponseOutputItem;
}

class FakeHand implements Hand {
  readonly name = 'fake';
  readonly commands: string[] = [];
  constructor(private readonly onCommand?: (command: string) => string) {}
  async execute(command: string): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
    this.commands.push(command);
    return { exitCode: 0, output: this.onCommand?.(command) ?? 'ok', timedOut: false, durationMs: 1 };
  }
  async dispose(): Promise<void> {}
}

/** Sessão pai mínima (script vazio: nenhum turno de API é rodado nela). */
function makeParentSession(workspaceDir: string, captured: Array<Record<string, unknown>>): AgentSession {
  return new AgentSession({
    config: { ...DEFAULT_CONFIG, apiKey: 'test-key', model: 'S5', reasoningEffort: 'medium', trust: 'full' },
    workspaceDir,
    sessionId: 's_parent',
    client: new MaritacaClient({ apiKey: 'test-key', baseUrl: DEFAULT_CONFIG.baseUrl, client: mockOpenAI([], captured) }),
    hand: new FakeHand(),
    interactive: false,
    disableBridge: true,
  });
}

function sharedOptions(parentSessionDir: string, workspaceDir: string, client: MaritacaClient, hand?: Hand): WorkerSharedOptions {
  return {
    parentSessionDir,
    workspaceDir,
    apiKey: 'test-key',
    baseUrl: DEFAULT_CONFIG.baseUrl,
    trustMode: 'full',
    interactive: false,
    client,
    ...(hand !== undefined ? { hand } : {}),
  };
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

describe('Fase 3 — worker subagente (isolamento + reasoning aberto)', () => {
  test('worker roda em sessão própria sob <parent>/subagents/<id>; transcript do pai intocado; reasoningTrace capturado', async () => {
    const workspace = tempDir();
    const parent = makeParentSession(workspace, []);
    const transcriptPath = parent.transcript.path;
    // Força a projeção inicial em disco para comparar byte a byte depois.
    parent.transcript.writeProjection();
    const transcriptBefore = rf(transcriptPath, 'utf8');

    const captured: Array<Record<string, unknown>> = [];
    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAI(
        [
          {
            reasoningDeltas: ['analisando a tarefa ', 'passo a passo'],
            output: [functionCallItem('c1', 'shell', { command: 'echoWorkerStep', timeout_s: 10 })],
            usage: { input: 300, cached: 50, output: 40, reasoning: 25 },
          },
          { output: [messageItem('subtarefa concluída')], usage: { input: 500, cached: 300, output: 15 } },
        ],
        captured,
      ),
    });

    const result = await runWorker({
      ...sharedOptions(parent.sessionDir, workspace, client, new FakeHand()),
      task: 'explore o módulo X',
      workerId: 'w-explorer',
      mode: 'nano',
    });

    expect(result.workerId).toBe('w-explorer');
    expect(result.mode).toBe('nano');
    expect(result.model).toBe('S5-nano');
    expect(result.profile).toBe('guided');
    expect(result.text).toBe('subtarefa concluída');
    expect(result.reasoningTrace).toContain('analisando a tarefa passo a passo');
    expect(result.steps).toBe(2);
    expect(result.costBrl).toBeGreaterThan(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    // Sessão filha materializada em <parentSessionDir>/subagents/w-explorer.
    const childDir = join(parent.sessionDir, 'subagents', 'w-explorer');
    expect(existsSync(join(childDir, 'events.jsonl'))).toBe(true);
    expect(existsSync(join(childDir, 'transcript.json'))).toBe(true);
    expect(result.sessionDir).toBe(childDir);

    // Zero sangramento: transcript do pai byte-idêntico.
    expect(rf(transcriptPath, 'utf8')).toBe(transcriptBefore);

    // Chamadas à API usaram modelo guided correto.
    expect(captured[0]?.['model']).toBe('S5-nano');
    const tools = captured[0]?.['tools'] as Array<{ name: string }>;
    expect(tools.map((t) => t.name).sort()).toEqual(['edit_file', 'read_file', 'search_files', 'shell']);

    await parent.dispose();
  });

  test('modo flex usa S5 + service_tier flex; BR-SP troca a variante -br-sp', async () => {
    const workspace = tempDir();
    const captured: Array<Record<string, unknown>> = [];
    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAI(
        [{ output: [messageItem('ok flex')], usage: { input: 100, output: 10 } }],
        captured,
      ),
    });

    const result = await runWorker({
      ...sharedOptions(tempDir(), workspace, client, new FakeHand()),
      task: 'tarefa',
      mode: 'flex',
    });
    expect(result.model).toBe('S5');
    expect(result.profile).toBe('freehand');
    expect(captured[0]?.['service_tier']).toBe('flex');

    const capturedBr: Array<Record<string, unknown>> = [];
    const clientBr = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAI([{ output: [messageItem('ok nano br')], usage: { input: 100, output: 10 } }], capturedBr),
    });
    const resultBr = await runWorker({
      ...sharedOptions(tempDir(), workspace, clientBr, new FakeHand()),
      task: 'tarefa',
      mode: 'nano',
      brSp: true,
    });
    expect(resultBr.model).toBe('S5-nano-br-sp');
    expect(capturedBr[0]?.['model']).toBe('S5-nano-br-sp');
  });

  test('runWorkersParallel executa em paralelo, isola falhas e soma custos', async () => {
    const workspace = tempDir();
    const captured: Array<Record<string, unknown>> = [];
    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAI(
        [
          { output: [messageItem('resultado A')], usage: { input: 100, output: 10 } },
          { failIfInputContains: 'FALHAR', output: [] },
          { output: [messageItem('resultado C')], usage: { input: 200, output: 20 } },
        ],
        captured,
      ),
    });

    const outcome = await runWorkersParallel(
      [
        { task: 'tarefa A', workerId: 'wa' },
        { task: 'tarefa FALHAR', workerId: 'wf' },
        { task: 'tarefa C', mode: 'flex' },
      ],
      { ...sharedOptions(tempDir(), workspace, client, new FakeHand()) },
    );

    expect(outcome.results).toHaveLength(3);
    const okA = outcome.results.find((r) => r.workerId === 'wa');
    const failF = outcome.results.find((r) => r.workerId === 'wf');
    expect(okA?.ok).toBe(true);
    if (okA?.ok) expect(okA.result.text).toBe('resultado A');
    expect(failF?.ok).toBe(false);
    if (!failF?.ok) expect(failF?.error).toContain('falha proposital');
    // Falha de um worker não derruba os demais (C conclui).
    const okResults = outcome.results.filter((r) => r.ok);
    expect(okResults).toHaveLength(2);
    expect(outcome.totalCostBrl).toBeGreaterThan(0);

    // Diretórios distintos por worker.
    for (const item of outcome.results) {
      if (item.ok) expect(existsSync(join(item.result.sessionDir, 'events.jsonl'))).toBe(true);
    }
  });

  test('session.spawnWorker acumula custo no medidor do PAI e registra eventos', async () => {
    const workspace = tempDir();
    const captured: Array<Record<string, unknown>> = [];
    const parent = makeParentSession(workspace, []);
    const before = parent.meter.totals;

    const workerClient = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAI([{ output: [messageItem('feito pelo worker')], usage: { input: 1_000, output: 100 } }], captured),
    });

    const result = await parent.spawnWorker({
      task: 'subtarefa',
      workerId: 'w_cost',
      client: workerClient,
      hand: new FakeHand(),
    });

    const after = parent.meter.totals;
    expect(result.text).toBe('feito pelo worker');
    expect(after.costBrl).toBeGreaterThan(before.costBrl);
    expect(after.toolCalls).toBe(before.toolCalls + 1);
    expect(after.toolCostBrl).toBeGreaterThan(before.toolCostBrl);

    const events = parent.store.readEvents();
    expect(events.some((e) => e.type === 'subagent' && e.role === 'worker' && e.id === 'w_cost')).toBe(true);
    expect(events.some((e) => e.type === 'tool_usage' && e.operation === 'worker')).toBe(true);

    await parent.dispose();
  });
});

// ---------------------------------------------------------------------------
// Verifier
// ---------------------------------------------------------------------------

/** Mock NÃO-streaming para `createResponse` (verifier usa `stream: false`). */
function mockOpenAINonStreaming(
  responseBody: { output: ResponseOutputItem[] },
  captured: Array<Record<string, unknown>>,
  usage = { input_tokens: 800, output_tokens: 120, total_tokens: 920 },
): OpenAI {
  const fake = {
    responses: {
      create: async (params: unknown) => {
        captured.push(params as Record<string, unknown>);
        return { output: responseBody.output, usage };
      },
    },
  };
  return fake as unknown as OpenAI;
}

function verifierOutputMessage(jsonText: string): ResponseOutputItem {
  return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: jsonText }] } as unknown as ResponseOutputItem;
}

describe('Fase 3 — verifier independente (contexto limpo + veredito estruturado)', () => {
  test('runVerifier envia apenas pedido+diff+outputs, usa json_schema strict e parseia o veredito', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const verdictJson = JSON.stringify({
      passed: true,
      score: 9,
      summary: 'Entrega atende ao pedido; diff correto e testes verdes.',
      issues: [],
      suggestions: ['extrair função utilitária'],
    });
    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAINonStreaming({ output: [verifierOutputMessage(verdictJson)] }, captured),
    });

    const verdict = await runVerifierHelper(client, {
      request: 'corrigir o bug da função soma',
      diff: 'diff --git a/soma.ts b/soma.ts\n+ return a + b',
      outputs: 'bug corrigido e testes passando',
    });

    expect(verdict.passed).toBe(true);
    expect(verdict.score).toBe(9);
    expect(verdict.summary).toContain('Entrega atende');
    expect(verdict.issues).toEqual([]);
    expect(verdict.suggestions).toEqual(['extrair função utilitária']);
    expect(verdict.model).toBe('S5');
    expect(verdict.usage?.input_tokens).toBe(800);
    expect(verdict.costBrl).toBeGreaterThan(0);

    // Saída estruturada: text.format json_schema strict + store:false.
    const params = captured[0] ?? {};
    expect(params['store']).toBe(false);
    const text = params['text'] as { format?: { type?: string; strict?: boolean; name?: string } };
    expect(text.format?.type).toBe('json_schema');
    expect(text.format?.strict).toBe(true);
    expect(text.format?.name).toBe('verifier_verdict');

    // Contexto limpo: o input contém pedido/diff/outputs e NUNCA raciocínio.
    const inputText = JSON.stringify(params['input']);
    expect(inputText).toContain('corrigir o bug da função soma');
    expect(inputText).toContain('git diff');
    expect(inputText).not.toContain('reasoning');
    expect(inputText).not.toContain('encrypted_content');
  });

  test('veredito com issues: severidades válidas preservadas, file opcional, score limitado a 0..10', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const verdictJson = JSON.stringify({
      passed: false,
      score: 42,
      summary: 'Bug crítico permanece.',
      issues: [
        { severity: 'critical', file: 'src/soma.ts', detail: 'ainda subtrai em vez de somar' },
        { severity: 'invalida', file: 'x', detail: 'ignorado' },
        { severity: 'minor', detail: 'estilo' },
      ],
      suggestions: [],
    });
    const client = new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAINonStreaming({ output: [verifierOutputMessage(verdictJson)] }, captured),
    });

    const verdict = await runVerifierHelper(client, { request: 'pedido', diff: 'diff' });
    expect(verdict.passed).toBe(false);
    expect(verdict.score).toBe(10); // clamp 0..10
    expect(verdict.issues).toHaveLength(2); // severity inválida descartada
    expect(verdict.issues[0]?.severity).toBe('critical');
    expect(verdict.issues[0]?.file).toBe('src/soma.ts');
    expect(verdict.issues[1]?.severity).toBe('minor');
    expect(verdict.issues[1]?.file).toBeUndefined();
  });

  test('parseVerifierVerdict rejeita JSON inválido e buildVerifierMessage monta contexto mínimo', () => {
    expect(() => parseVerifierVerdict('não é json', 'S5', undefined, 0, 1)).toThrow(/JSON inválido/);
    expect(() => parseVerifierVerdict('{"passed": true}', 'S5', undefined, 0, 1)).toThrow(/incompleto/);

    const message = buildVerifierMessage({
      request: 'pedido original',
      diff: 'diff conteudo',
      status: 'M arquivo.ts',
      outputs: 'saida do agente',
      workspaceSummary: 'resumo',
    });
    expect(message).toContain('PEDIDO ORIGINAL');
    expect(message).toContain('pedido original');
    expect(message).toContain('diff conteudo');
    expect(message).toContain('GIT STATUS');
    expect(message).toContain('SAÍDA PRODUZIDA');
    expect(message).toContain('RESUMO DO WORKSPACE');
    // Sem diff/outputs, apenas o pedido:
    expect(buildVerifierMessage({ request: 'so pedido' })).not.toContain('DIFF');
  });

  test('collectVerificationContext coleta git diff/status via hand; falhas de git são toleradas', async () => {
    const hand = new FakeHand((command) =>
      command.startsWith('git diff') ? 'DIFF-AQUI' : command.includes('status') ? 'M a.ts' : '',
    );
    const context = await collectVerificationContext('C:\\qualquer', hand);
    expect(context.diff).toBe('DIFF-AQUI');
    expect(context.status).toBe('M a.ts');
    expect(hand.commands).toContain('git diff');
    expect(hand.commands).toContain('git status -s');

    // Sem hand: vazio (não lança).
    const empty = await collectVerificationContext('C:\\qualquer');
    expect(empty.diff).toBe('');
    expect(empty.status).toBe('');
  });

  test('hooks declarativos continuam construindo com a factory (sanidade de integração)', () => {
    const hooks = createDeclarativeHooksFromConfig(
      [{ type: 'allowed_dirs', allowedDirs: ['src'] }],
      { workspaceDir: tempDir(), hand: new FakeHand() },
    );
    expect(hooks).toHaveLength(1);
  });
});

/** runVerifier com client injetado (helper de teste). */
async function runVerifierHelper(
  client: MaritacaClient,
  options: { request: string; diff?: string; outputs?: string },
) {
  return runVerifier({
    ...options,
    apiKey: 'test-key',
    baseUrl: DEFAULT_CONFIG.baseUrl,
    client,
  });
}
