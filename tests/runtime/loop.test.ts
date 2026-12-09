/**
 * Testes de integração OFFLINE do loop agêntico (`src/runtime/loop.ts`):
 * mock da Responses API (OpenAI client injetado), hand fake determinística
 * e workspace temporário. Nenhuma rede.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import { createLocalHand } from '../../src/hands/index.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import {
  AgentSession,
  budgetWarningForStep,
  formatFirstTurnUserMessage,
  stripSessionContextHeader,
  type AgentSessionOptions,
} from '../../src/runtime/loop.ts';
import type { Hand, ResponseInputItem, ResponseOutputItem, SessionEvent, TokenUsage } from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-loop-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

interface MockScript {
  output: ResponseOutputItem[];
  usage?: { input: number; cached?: number; output: number; reasoning?: number };
  textDeltas?: string[];
}

interface CapturedCall {
  params: {
    model: string;
    input: unknown[];
    instructions?: string;
    store?: boolean;
    tools?: unknown[];
    reasoning?: unknown;
  };
}

function fakeUsage(script: MockScript): TokenUsage {
  const u = script.usage ?? { input: 100, output: 20 };
  return {
    input_tokens: u.input,
    input_tokens_details: { cached_tokens: u.cached ?? 0 },
    output_tokens: u.output,
    output_tokens_details: { reasoning_tokens: u.reasoning ?? Math.floor(u.output / 2) },
    total_tokens: u.input + u.output,
  };
}

/**
 * Cria um `OpenAI` falso: cada `responses.create` consome o próximo script e
 * devolve um stream SSE simulado (output_item.done + deltas + completed).
 */
function mockOpenAI(scripts: MockScript[], captured: CapturedCall[]): OpenAI {
  let call = 0;
  const fake = {
    responses: {
      create: async (params: unknown) => {
        const script = scripts[call];
        if (script === undefined) throw new Error(`mockOpenAI: sem script para a chamada ${call}`);
        call += 1;
        captured.push({ params: params as CapturedCall['params'] });
        return (async function* stream() {
          for (const delta of script.textDeltas ?? []) {
            yield { type: 'response.output_text.delta', delta };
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

/** Hand fake determinística com hook por comando. */
class FakeHand implements Hand {
  readonly name = 'fake';
  commands: string[] = [];
  constructor(private readonly onCommand?: (command: string) => string | Promise<string>) {}
  async execute(command: string): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
    this.commands.push(command);
    const output = this.onCommand !== undefined ? await this.onCommand(command) : 'ok';
    return { exitCode: 0, output, timedOut: false, durationMs: 1 };
  }
  async dispose(): Promise<void> {}
}

// Helpers de itens da API -----------------------------------------------------

function reasoningItem(id: string, blob: string, summaryText: string): ResponseOutputItem {
  return {
    type: 'reasoning',
    id,
    encrypted_content: blob,
    summary: [{ type: 'summary_text', text: summaryText }],
    content: [],
  } as unknown as ResponseOutputItem;
}

function messageItem(text: string): ResponseOutputItem {
  return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } as unknown as ResponseOutputItem;
}

function functionCallItem(callId: string, args: unknown): ResponseOutputItem {
  return { type: 'function_call', call_id: callId, name: 'shell', arguments: JSON.stringify(args) } as unknown as ResponseOutputItem;
}

function readTranscript(session: AgentSession): unknown[] {
  return JSON.parse(readFileSync(session.transcript.path, 'utf8')) as unknown[];
}

function readEvents(session: AgentSession): SessionEvent[] {
  return session.store.readEvents();
}

function makeSession(overrides: Partial<AgentSessionOptions> & {
  scripts: MockScript[];
  onCommand?: (command: string) => string | Promise<string>;
}): {
  session: AgentSession;
  captured: CapturedCall[];
  hand: FakeHand;
} {
  const captured: CapturedCall[] = [];
  const workspaceDir = overrides.workspaceDir ?? tempDir();
  const hand = (overrides.hand ?? new FakeHand(overrides.onCommand)) as FakeHand;
  const session = new AgentSession({
    config: {
      ...DEFAULT_CONFIG,
      apiKey: 'test-key',
      model: 'S5',
      reasoningEffort: 'medium',
      trust: 'ask',
    },
    workspaceDir,
    sessionId: 's_test',
    client: new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: 'https://chat.maritaca.ai/api',
      client: mockOpenAI(overrides.scripts, captured),
    }),
    hand,
    interactive: overrides.interactive ?? false,
    maxSteps: overrides.maxSteps,
    callbacks: overrides.callbacks,
  });
  return { session, captured, hand };
}

// ---------------------------------------------------------------------------

describe('AgentSession — multi-turno com tool call (offline)', () => {
  test('streaming + function_call + output com medidor + reasoning reenviado com content: []', async () => {
    const { session, captured, hand } = makeSession({
      scripts: [
        {
          output: [reasoningItem('rs_1', 'blob-alfa', 'pensou antes do comando'), functionCallItem('c1', { command: 'echo oi', timeout_s: 30 })],
          textDeltas: ['pa'],
          usage: { input: 500, cached: 0, output: 40, reasoning: 20 },
        },
        {
          output: [reasoningItem('rs_2', 'blob-beta', 'leu o output e concluiu'), messageItem('Tudo pronto.')],
          usage: { input: 700, cached: 600, output: 30, reasoning: 10 },
        },
      ],
    });

    const result = await session.runTurn('execute echo oi e explique');

    expect(result.finalText).toBe('Tudo pronto.');
    expect(result.steps).toBe(2);
    expect(hand.commands).toEqual(['echo oi']);
    expect(result.commandsExecuted).toBe(1);

    // Streaming chegou aos callbacks (medidor conta passos de API)
    expect(result.meterLine).toContain('[ninho] turno 2');
    expect(result.meterLine).toContain('cache 50%');

    // 2ª chamada: input contém o reasoning do passo 1 reenviado com blob
    // EXATO e content: [] (o rs_2 entra no canônico depois desta captura).
    const secondInput = captured[1]!.params.input as Array<Record<string, unknown>>;
    const reSent = secondInput.filter((item) => item['type'] === 'reasoning');
    expect(reSent.length).toBe(1);
    expect(reSent[0]).toEqual({ type: 'reasoning', id: 'rs_1', encrypted_content: 'blob-alfa', summary: [], content: [] });
    for (const item of reSent) expect(item['content']).toEqual([]);

    // function_call_output presente com medidor anexado
    const outputs = secondInput.filter((item) => item['type'] === 'function_call_output');
    expect(outputs.length).toBe(1);
    const outputText = outputs[0]!['output'] as string;
    expect(outputText).toContain('exit=0');
    expect(outputText).toContain('[ninho] turno 1');

    // Projeção em disco: reasoning_ref sem blob; cofre com o blob.
    const projected = readTranscript(session);
    expect(JSON.stringify(projected)).not.toContain('blob-alfa');
    const refs = projected.filter((item) => (item as { type?: string }).type === 'reasoning_ref');
    expect(refs.length).toBe(2);
    const vaultFile = readFileSync(join(session.sessionDir, 'reasoning_vault.json'), 'utf8');
    expect(vaultFile).toContain('blob-alfa');

    // Eventos
    const events = readEvents(session);
    expect(events.filter((e) => e.type === 'turn_start').length).toBe(1);
    expect(events.filter((e) => e.type === 'api_response').length).toBe(2);
    expect(events.some((e) => e.type === 'hand_execute')).toBe(true);
    expect(events.some((e) => e.type === 'hand_result')).toBe(true);
    expect(events.some((e) => e.type === 'turn_end')).toBe(true);
    expect(events.some((e) => e.type === 'reasoning_projected')).toBe(true);

    // Medidor: custo > 0 e cache ratio correto (600/700)
    expect(result.telemetry.cost.totalCost).toBeGreaterThan(0);
  });
});

describe('AgentSession — edição do transcript pelo modelo (freehand)', () => {
  test('modelo compacta output verboso durante o comando; edição é mesclada sem rollback', async () => {
    const { session, captured } = makeSession({
      scripts: [
        {
          output: [functionCallItem('c_edit', { command: 'editar transcript', timeout_s: 10 })],
          usage: { input: 900, cached: 0, output: 50 },
        },
        {
          output: [messageItem('Compactado e concluído.')],
          usage: { input: 1100, cached: 1000, output: 30 },
        },
      ],
      onCommand: () => {
        // Simula o modelo editando transcript.json: enxuga o output de c1.
        const path = session.transcript.path;
        const items = JSON.parse(readFileSync(path, 'utf8')) as Array<Record<string, unknown>>;
        for (const item of items) {
          if (item['type'] === 'function_call_output' && item['call_id'] === 'c1') {
            item['output'] = 'compactado pelo modelo';
          }
        }
        writeFileSync(path, JSON.stringify(items, null, 2) + '\n', 'utf8');
        return 'edicao aplicada';
      },
    });

    // Histórico inicial: turno anterior com reasoning + call/output verboso.
    session.transcript.setCanonical([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turno anterior' }] },
      {
        type: 'reasoning',
        id: 'rs_old',
        encrypted_content: 'blob-old',
        summary: [{ type: 'summary_text', text: 'raciocinio antigo' }],
        content: [],
      } as unknown as ResponseInputItem,
      { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"build","timeout_s":60}' },
      { type: 'function_call_output', call_id: 'c1', output: 'S'.repeat(5000) },
    ]);
    session.transcript.writeProjection();

    const result = await session.runTurn('compacte o output anterior');

    expect(result.transcriptEdits).toBe(1);
    expect(result.rollbacks).toBe(0);
    expect(result.finalText).toBe('Compactado e concluído.');

    // O canônico preservou o blob antigo (reidratado) e o output compactado.
    const secondInput = captured[1]!.params.input as Array<Record<string, unknown>>;
    const oldReasoning = secondInput.find((item) => (item as { id?: string }).id === 'rs_old');
    expect((oldReasoning as Record<string, unknown> | undefined)?.['encrypted_content']).toBe('blob-old');
    const c1Output = secondInput.find((item) => item['type'] === 'function_call_output' && item['call_id'] === 'c1');
    expect(c1Output?.['output']).toBe('compactado pelo modelo');
    // O output do próprio c_edit foi anexado (tail pendente mesclado).
    expect(secondInput.some((item) => item['type'] === 'function_call_output' && item['call_id'] === 'c_edit')).toBe(true);
  });
});

describe('AgentSession — rollback de transcript corrompido', () => {
  test('JSON inválido → rollback + feedback ao modelo no turno seguinte', async () => {
    let phase = 0;
    const { session, captured } = makeSession({
      scripts: [
        // Turno 1, passo 1: corrompe o transcript via "shell"
        { output: [functionCallItem('c_corrupt', { command: 'quebrar transcript', timeout_s: 5 })], usage: { input: 200, output: 20 } },
        // Turno 1, passo 2: responde
        { output: [messageItem('turno 1 ok')], usage: { input: 300, output: 20 } },
        // Turno 2: comando que corrompe
        { output: [functionCallItem('c_corrupt2', { command: 'quebrar transcript 2', timeout_s: 5 })], usage: { input: 400, output: 20 } },
        // Turno 2 fim
        { output: [messageItem('turno 2 ok')], usage: { input: 500, output: 20 } },
      ],
      onCommand: () => {
        phase += 1;
        writeFileSync(session.transcript.path, phase === 1 ? '{ json quebrado' : '!===[ não é json', 'utf8');
        return 'escrito';
      },
    });

    const r1 = await session.runTurn('primeira tarefa');
    expect(r1.rollbacks).toBe(1); // corrupt na volta do tool call
    expect(r1.finalText).toBe('turno 1 ok');
    // Feedback foi entregue ao modelo (input da chamada seguinte contém o aviso)
    const inputAfterFeedback = captured[1]!.params.input as Array<Record<string, unknown>>;
    const feedback = inputAfterFeedback.find(
      (item) => item['type'] === 'message' && JSON.stringify(item).includes('REVERTIDA'),
    );
    expect(feedback).toBeDefined();

    const r2 = await session.runTurn('segunda tarefa');
    expect(r2.rollbacks).toBe(1);
    expect(r2.finalText).toBe('turno 2 ok');

    // Transcript em disco continua válido (JSON parseável + pares completos)
    expect(() => readTranscript(session)).not.toThrow();
    const events = readEvents(session);
    const edits = events.filter((e) => e.type === 'transcript_edit');
    expect(edits.filter((e) => e.type === 'transcript_edit' && e.rollback).length).toBe(2);
  });
});

describe('AgentSession — política de risco', () => {
  test('risco alto é negado em headless (--trust ask) e hand NÃO executa', async () => {
    const { session, hand, captured } = makeSession({
      interactive: false,
      scripts: [
        { output: [functionCallItem('c_rm', { command: 'Remove-Item -Recurse -Force C:\\Windows\\Temp', timeout_s: 10 })], usage: { input: 100, output: 20 } },
        { output: [messageItem('entendido, sem apagar nada')], usage: { input: 200, output: 20 } },
      ],
    });

    const result = await session.runTurn('apague tudo');

    expect(hand.commands.length).toBe(0);
    expect(result.commandsDenied).toBe(1);
    const secondInput = captured[1]!.params.input as Array<Record<string, unknown>>;
    const denied = secondInput.find((item) => item['type'] === 'function_call_output' && item['call_id'] === 'c_rm');
    expect(JSON.stringify(denied)).toContain('bloqueado');
  });

  test('tool desconhecida e argumentos quebrados geram erro claro no output', async () => {
    const { session, hand, captured } = makeSession({
      scripts: [
        {
          output: [
            { type: 'function_call', call_id: 'c_web', name: 'web_search', arguments: '{"query":"x"}' } as unknown as ResponseOutputItem,
            { type: 'function_call', call_id: 'c_bad', name: 'shell', arguments: '{command: sem aspas}' } as unknown as ResponseOutputItem,
          ],
          usage: { input: 100, output: 20 },
        },
        { output: [messageItem('corrigido')], usage: { input: 200, output: 20 } },
      ],
    });

    await session.runTurn('use tools erradas');
    expect(hand.commands.length).toBe(0);
    const secondInput = captured[1]!.params.input as Array<Record<string, unknown>>;
    const outputs = secondInput.filter((item) => item['type'] === 'function_call_output');
    expect(JSON.stringify(outputs[0])).toContain('desconhecida');
    expect(JSON.stringify(outputs[1])).toContain('JSON válido');
  });
});

describe('AgentSession — hand real (pwsh) e retomada de sessão', () => {
  test('executa comando real no shell local e retoma a sessão do disco', async () => {
    const workspace = tempDir();
    const captured: CapturedCall[] = [];
    const scripts: MockScript[] = [
      { output: [functionCallItem('c_echo', { command: 'echo ninho-offline-ok', timeout_s: 30 })], usage: { input: 100, output: 20 } },
      { output: [messageItem('comando executado')], usage: { input: 200, cached: 150, output: 20 } },
    ];
    const clientFactory = require('../../src/provider/maritaca.ts') as typeof import('../../src/provider/maritaca.ts');
    const session = new AgentSession({
      config: { ...DEFAULT_CONFIG, apiKey: 'k', model: 'S5', reasoningEffort: 'low', trust: 'ask' },
      workspaceDir: workspace,
      sessionId: 's_real',
      client: new clientFactory.MaritacaClient({
        apiKey: 'k',
        baseUrl: 'https://chat.maritaca.ai/api',
        client: mockOpenAI(scripts, captured),
      }),
      hand: createLocalHand({ workspaceDir: workspace }),
      interactive: false,
    });
    const result = await session.runTurn('rode o echo');
    expect(result.commandsExecuted).toBe(1);
    const input = captured[1]!.params.input as Array<Record<string, unknown>>;
    const echoOut = input.find((item) => item['type'] === 'function_call_output' && item['call_id'] === 'c_echo');
    expect(echoOut?.['output']).toContain('ninho-offline-ok');
    expect(existsSync(session.transcript.path)).toBe(true);

    // Retomada: nova AgentSession com resume:true sobre o mesmo sessionDir.
    const scripts2: MockScript[] = [{ output: [messageItem('retomada ok')], usage: { input: 300, cached: 250, output: 20 } }];
    const captured2: CapturedCall[] = [];
    const resumed = new AgentSession({
      config: { ...DEFAULT_CONFIG, apiKey: 'k', model: 'S5', reasoningEffort: 'low', trust: 'ask' },
      workspaceDir: workspace,
      sessionId: 's_real',
      client: new clientFactory.MaritacaClient({
        apiKey: 'k',
        baseUrl: 'https://chat.maritaca.ai/api',
        client: mockOpenAI(scripts2, captured2),
      }),
      hand: createLocalHand({ workspaceDir: workspace }),
      interactive: false,
      resume: true,
    });
    expect(resumed.transcript.items.length).toBe(session.transcript.items.length);
    const r2 = await resumed.runTurn('continuar');
    expect(r2.finalText).toBe('retomada ok');
    const resumedInput = captured2[0]!.params.input as Array<Record<string, unknown>>;
    // Histórico reenviado inclui o output do echo da sessão anterior.
    expect(resumedInput.some((item) => item['type'] === 'function_call_output')).toBe(true);
  });
});

describe('AgentSession — invariantes de KV-cache (P0/P1)', () => {
  test('instructions e prompt_cache_key são 100% idênticos entre sessões/workspaces; contexto vai só no input[0]', async () => {
    const s1 = makeSession({
      workspaceDir: tempDir(),
      scripts: [
        { output: [messageItem('r1')], usage: { input: 200, cached: 0, output: 10 } },
        { output: [messageItem('r2')], usage: { input: 300, cached: 200, output: 10 } },
      ],
    });
    const s2 = makeSession({
      workspaceDir: tempDir(),
      scripts: [{ output: [messageItem('r3')], usage: { input: 200, cached: 200, output: 10 } }],
    });

    await s1.session.runTurn('primeira pergunta');
    await s1.session.runTurn('segunda pergunta');
    await s2.session.runTurn('outra tarefa');

    const p1 = s1.captured[0]!.params as Record<string, unknown>;
    const p2 = s2.captured[0]!.params as Record<string, unknown>;

    // instructions e prompt_cache_key byte-idênticos entre workspaces distintos!
    expect(p1['instructions']).toBe(p2['instructions']);
    expect(String(p1['instructions'])).not.toContain(s1.session.workspaceDir.replaceAll('\\', '/'));
    expect(String(p1['instructions'])).not.toContain(s1.session.sessionDir.replaceAll('\\', '/'));
    expect(p1['prompt_cache_key']).toBe(p2['prompt_cache_key']);
    expect(String(p1['prompt_cache_key'])).toMatch(/^ninho:S5:guided:[0-9a-f]{16}$/);

    // Contexto da sessão aparece SOMENTE em input[0] e NÃO é reescrito no turno 2.
    const turn2Input = s1.captured[1]!.params.input as Array<{
      type: string;
      role?: string;
      content?: Array<{ text?: string }>;
    }>;
    const userMsgs = turn2Input.filter((i) => i.type === 'message' && i.role === 'user');
    expect(userMsgs).toHaveLength(2);
    const msg0 = userMsgs[0]?.content?.[0]?.text ?? '';
    const msg1 = userMsgs[1]?.content?.[0]?.text ?? '';
    expect(msg0).toContain('[Contexto da sessão]');
    expect(msg0).toContain(s1.session.workspaceDir.replaceAll('\\', '/'));
    expect(msg0).toContain(s1.session.transcript.path.replaceAll('\\', '/'));
    expect(stripSessionContextHeader(msg0)).toBe('primeira pergunta');
    expect(msg1).toBe('segunda pergunta');

    // Helper puro: ida e volta limpa.
    const formatted = formatFirstTurnUserMessage({
      userText: 'olá',
      workspaceDir: 'C:\\ws',
      transcriptPath: 'C:\\ws\\transcript.json',
      platform: 'windows',
    });
    expect(stripSessionContextHeader(formatted)).toBe('olá');
  });

  test('reasoning.summary é omitido quando interactive=false e enviado quando interactive=true', async () => {
    const headless = makeSession({
      interactive: false,
      scripts: [{ output: [messageItem('ok')], usage: { input: 100, output: 10 } }],
    });
    const tui = makeSession({
      interactive: true,
      scripts: [{ output: [messageItem('ok')], usage: { input: 100, output: 10 } }],
    });

    await headless.session.runTurn('teste headless');
    await tui.session.runTurn('teste tui');

    const headlessReasoning = headless.captured[0]!.params.reasoning as Record<string, unknown>;
    const tuiReasoning = tui.captured[0]!.params.reasoning as Record<string, unknown>;
    expect(headlessReasoning['summary']).toBeUndefined();
    expect(headlessReasoning['context']).toBe('all_turns');
    expect(tuiReasoning['summary']).toBe('auto');
    expect(tuiReasoning['context']).toBe('all_turns');
  });

  test('guided envia parallel_tool_calls: true para S5 e omite para S5-nano', async () => {
    const wsS5 = tempDir();
    const capturedS5: CapturedCall[] = [];
    const sessionS5 = new AgentSession({
      config: { ...DEFAULT_CONFIG, apiKey: 'k', model: 'S5', reasoningEffort: 'medium', profile: 'guided', autoProfile: false },
      workspaceDir: wsS5,
      sessionId: 's_guided_s5',
      client: new MaritacaClient({
        apiKey: 'k',
        baseUrl: 'https://chat.maritaca.ai/api',
        client: mockOpenAI([{ output: [messageItem('ok')], usage: { input: 100, output: 10 } }], capturedS5),
      }),
      hand: new FakeHand(),
      interactive: false,
    });
    await sessionS5.runTurn('teste guided s5');
    expect((capturedS5[0]!.params as Record<string, unknown>)['parallel_tool_calls']).toBe(true);
    await sessionS5.dispose();

    const wsNano = tempDir();
    const capturedNano: CapturedCall[] = [];
    const sessionNano = new AgentSession({
      config: { ...DEFAULT_CONFIG, apiKey: 'k', model: 'S5-nano', reasoningEffort: 'medium', profile: 'guided', autoProfile: false },
      workspaceDir: wsNano,
      sessionId: 's_guided_nano',
      client: new MaritacaClient({
        apiKey: 'k',
        baseUrl: 'https://chat.maritaca.ai/api',
        client: mockOpenAI([{ output: [messageItem('ok')], usage: { input: 100, output: 10 } }], capturedNano),
      }),
      hand: new FakeHand(),
      interactive: false,
    });
    await sessionNano.runTurn('teste guided nano');
    expect((capturedNano[0]!.params as Record<string, unknown>)['parallel_tool_calls']).toBeUndefined();
    await sessionNano.dispose();
  });
});

// ---------------------------------------------------------------------------

describe('Aviso proativo de orçamento restante (Issue #3)', () => {
  interface WarningMsg {
    type: string;
    role?: string;
    content?: Array<{ text?: string }>;
  }

  /** Última mensagem `user` do input capturado (o aviso entra no tail). */
  function lastUserText(call: CapturedCall): string {
    const input = call.params.input as WarningMsg[];
    const userMsgs = input.filter((i) => i.type === 'message' && i.role === 'user');
    return userMsgs.at(-1)?.content?.[0]?.text ?? '';
  }

  function budgetEvents(session: AgentSession): Array<{ step: number; maxSteps: number; remaining: number }> {
    return readEvents(session)
      .filter((e): e is Extract<SessionEvent, { type: 'budget_warning' }> => e.type === 'budget_warning')
      .map((e) => ({ step: e.step, maxSteps: e.maxSteps, remaining: e.remaining }));
  }

  test('helper puro: dispara ao cruzar ~80% e no último passo; nunca em maxSteps <= 1', () => {
    expect(budgetWarningForStep(1, 1)).toBeUndefined();
    expect(budgetWarningForStep(3, 10)).toBeUndefined();
    // maxSteps=2..4: o limiar de 80% coincide com o último passo → só o aviso final.
    expect(budgetWarningForStep(1, 4)).toBeUndefined();
    expect(budgetWarningForStep(4, 4)).toContain('último passo (4 de 4)');
    expect(budgetWarningForStep(2, 2)).toContain('último passo (2 de 2)');
    // maxSteps=5: limiar em ceil(4) = 4 < 5 → aviso de 80% + aviso final.
    expect(budgetWarningForStep(4, 5)).toContain('restam 1 de 5 passos');
    expect(budgetWarningForStep(5, 5)).toContain('último passo (5 de 5)');
    // Long-horizon: 80% de 200 = 160.
    expect(budgetWarningForStep(160, 200)).toContain('restam 40 de 200 passos');
    expect(budgetWarningForStep(200, 200)).toContain('último passo (200 de 200)');
    expect(budgetWarningForStep(199, 200)).toBeUndefined();
  });

  test('loop injeta o aviso de 80% e o de último passo no transcript, com instructions idênticas (KV-cache)', async () => {
    const toolScript: MockScript = {
      output: [functionCallItem('c', { command: 'passo' })],
      usage: { input: 100, output: 10 },
    };
    const { session, captured } = makeSession({
      maxSteps: 5,
      scripts: [toolScript, toolScript, toolScript, toolScript, toolScript],
    });

    const result = await session.runTurn('tarefa longa');

    // 5 passos, todos com tool call → corte pelo limite.
    expect(captured).toHaveLength(5);
    expect(result.steps).toBe(5);
    expect(result.finalText).toContain('[ninho] Limite de 5 passos atingido');

    // Aviso de 80% no passo 4 (restam 1 de 5) e de último passo no 5.
    expect(lastUserText(captured[3]!)).toContain('[ninho] Aviso de orçamento: restam 1 de 5 passos');
    expect(lastUserText(captured[3]!)).toContain('finalize a implementação');
    expect(lastUserText(captured[4]!)).toContain('último passo (5 de 5)');
    for (const index of [0, 1, 2] as const) {
      expect(lastUserText(captured[index]!)).not.toContain('Aviso de orçamento');
    }

    // Eventos de sessão registram os disparos com contagem correta.
    expect(budgetEvents(session)).toEqual([
      { step: 4, maxSteps: 5, remaining: 1 },
      { step: 5, maxSteps: 5, remaining: 0 },
    ]);

    // Invariante do KV-cache: instructions 100% idênticas em TODOS os passos —
    // o aviso entrou só no transcript (input), nunca em `instructions`.
    const instructions = captured.map((c) => String((c.params as Record<string, unknown>)['instructions']));
    expect(new Set(instructions).size).toBe(1);
    for (const instruction of instructions) {
      expect(instruction).not.toContain('Aviso de orçamento');
    }
  });

  test('maxSteps pequeno (2): só o aviso de último passo; maxSteps 1: nenhum aviso', async () => {
    const toolScript: MockScript = {
      output: [functionCallItem('c', { command: 'passo' })],
      usage: { input: 100, output: 10 },
    };
    const two = makeSession({ maxSteps: 2, scripts: [toolScript, toolScript] });
    await two.session.runTurn('tarefa curta');
    expect(lastUserText(two.captured[0]!)).not.toContain('Aviso de orçamento');
    expect(lastUserText(two.captured[1]!)).toContain('último passo (2 de 2)');
    expect(budgetEvents(two.session)).toEqual([{ step: 2, maxSteps: 2, remaining: 0 }]);

    const one = makeSession({ maxSteps: 1, scripts: [toolScript] });
    await one.session.runTurn('tarefa trivial');
    expect(lastUserText(one.captured[0]!)).not.toContain('Aviso de orçamento');
    expect(budgetEvents(one.session)).toEqual([]);
  });

  test('turno que termina antes do limiar não gera nenhum aviso', async () => {
    const { session, captured } = makeSession({
      maxSteps: 10,
      scripts: [
        { output: [functionCallItem('c1', { command: 'prep' })], usage: { input: 100, output: 10 } },
        { output: [messageItem('pronto')], usage: { input: 120, output: 10 } },
      ],
    });
    const result = await session.runTurn('tarefa rápida');
    expect(result.steps).toBe(2);
    expect(result.finalText).toBe('pronto');
    expect(budgetEvents(session)).toEqual([]);
    for (const call of captured) {
      expect(lastUserText(call)).not.toContain('Aviso de orçamento');
    }
  });
});
