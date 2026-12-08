/**
 * Integração OFFLINE da Fase 3: `AgentSession` em modo `guided` (auto-seleção
 * para S5-nano) executando search_files → read_file → edit_file → shell, com
 * compactação ObservationPack automática, e pipeline de hooks declarativos
 * (pre_tool allowed_dirs, post_tool append, on_stop command gate com retry).
 *
 * Sem rede: MaritacaClient mockado (client injetado) + hand fake.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';
import { DEFAULT_CONFIG, loadConfig } from '../../src/config.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import { AgentSession, type AgentSessionOptions } from '../../src/runtime/loop.ts';
import { compactTranscriptItems, loadObservationPack } from '../../src/runtime/compaction.ts';
import type { Hand, ResponseInputItem, ResponseOutputItem, TokenUsage } from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-phase3-int-'));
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

function guidedCall(callId: string, name: string, args: Record<string, unknown>): ResponseOutputItem {
  return { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) } as unknown as ResponseOutputItem;
}

class FakeHand implements Hand {
  readonly name = 'fake';
  readonly commands: string[] = [];
  private gateCalls = 0;
  constructor(
    private readonly onCommand?: (command: string) => { output: string; exitCode: number },
    private readonly gateFailsFirstTimes = 0,
  ) {}
  async execute(command: string): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
    this.commands.push(command);
    // Gate de on_stop configurado para falhar nas N primeiras execuções.
    if (command.includes('bun test')) {
      this.gateCalls += 1;
      if (this.gateCalls <= this.gateFailsFirstTimes) {
        return { exitCode: 1, output: 'FALHA PROPOSITAL DO GATE (tentativa ' + String(this.gateCalls) + ')', timedOut: false, durationMs: 1 };
      }
      return { exitCode: 0, output: 'todos os testes passaram', timedOut: false, durationMs: 1 };
    }
    const result = this.onCommand?.(command);
    return {
      exitCode: result?.exitCode ?? 0,
      output: result?.output ?? 'ok',
      timedOut: false,
      durationMs: 1,
    };
  }
  async dispose(): Promise<void> {}
}

function makeSession(overrides: {
  scripts: MockScript[];
  captured?: Array<Record<string, unknown>>;
  hand?: Hand;
  workspaceDir?: string;
  config?: Partial<AgentSessionOptions['config']>;
}): AgentSession {
  const workspaceDir = overrides.workspaceDir ?? tempDir();
  const captured = overrides.captured ?? [];
  return new AgentSession({
    config: {
      ...DEFAULT_CONFIG,
      apiKey: 'test-key',
      model: 'S5-nano',
      reasoningEffort: 'low',
      trust: 'full',
      ...overrides.config,
    },
    workspaceDir,
    sessionId: 's_phase3',
    client: new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAI(overrides.scripts, captured),
    }),
    hand: overrides.hand ?? new FakeHand(),
    interactive: false,
    disableBridge: true,
  });
}

// ---------------------------------------------------------------------------

describe('Fase 3 — AgentSession guided (auto) + compactação + hooks', () => {
  test('perfil guided auto-selecionado para S5-nano; cadeia search→read→edit→shell roda; edit persiste no disco', async () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, 'dados'), { recursive: true });
    writeFileSync(join(workspace, 'dados', 'nota.txt'), 'preco: 10\nmoeda: BRL\n', 'utf8');

    const captured: Array<Record<string, unknown>> = [];
    const session = makeSession({
      workspaceDir: workspace,
      captured,
      hand: new FakeHand((command) => ({ output: `rodei: ${command}`, exitCode: 0 })),
      scripts: [
        {
          output: [guidedCall('c1', 'search_files', { pattern: 'preco', path: '.', glob: null, max_results: null })],
          usage: { input: 400, cached: 0, output: 50, reasoning: 30 },
        },
        {
          output: [guidedCall('c2', 'read_file', { path: 'dados/nota.txt', offset: null, limit: null })],
          usage: { input: 700, cached: 500, output: 40, reasoning: 20 },
        },
        {
          output: [guidedCall('c3', 'edit_file', { path: 'dados/nota.txt', old_str: 'preco: 10', new_str: 'preco: 20', change_all: false })],
          usage: { input: 900, cached: 700, output: 35, reasoning: 15 },
        },
        {
          output: [guidedCall('c4', 'read_file', { path: 'dados/nota.txt', offset: null, limit: null })],
          usage: { input: 1_100, cached: 900, output: 30, reasoning: 10 },
        },
        {
          output: [guidedCall('c5', 'shell', { command: 'echo conferido', timeout_s: 30 })],
          usage: { input: 1_300, cached: 1_100, output: 25, reasoning: 10 },
        },
        { output: [messageItem('preço atualizado para 20 e conferido no shell.')], usage: { input: 1_500, cached: 1_300, output: 20 } },
      ],
    });

    // Auto: S5-nano + effort low → guided.
    expect(session.currentProfile).toBe('guided');
    expect(session.profileMode).toBe('auto');

    const result = await session.runTurn('atualize o preço para 20');
    expect(result.finalText).toContain('preço atualizado');
    expect(result.toolsExecuted).toBe(4); // search + read + edit + read
    expect(result.commandsExecuted).toBe(1); // shell

    // Tools strict:true no payload (ordenadas: edit_file, read_file, search_files, shell).
    const tools = captured[0]?.['tools'] as Array<{ name: string; strict?: boolean }>;
    expect(tools.map((t) => t.name)).toEqual(['edit_file', 'read_file', 'search_files', 'shell']);
    expect(tools.every((t) => t.strict === true)).toBe(true);
    // Instruções guided (prompt estruturado, não o freehand).
    const instructions = String(captured[0]?.['instructions'] ?? '');
    expect(instructions).toContain('search_files');
    expect(instructions).toContain('ObservationPack');
    expect(String(captured[0]?.['model'])).toBe('S5-nano');

    // A edição REALMENTE persistiu no disco.
    expect(readFileSync(join(workspace, 'dados', 'nota.txt'), 'utf8')).toBe('preco: 20\nmoeda: BRL\n');

    // Output do shell passou pela hand + medidor anexado.
    const transcript = session.transcript.items as Array<{ type: string; output?: string; call_id?: string }>;
    const shellOutput = transcript.find((item) => item.type === 'function_call_output' && item.call_id === 'c5');
    expect(shellOutput?.output).toContain('exit=0');
    expect(shellOutput?.output).toContain('conferido');
    expect(shellOutput?.output).toContain('[ninho]');

    await session.dispose();
  });

  test('compactação automática (ObservationPack) preserva prefixo em contexto baixo e dispara em lote em orçamento alto', async () => {
    const workspace = tempDir();
    // ~30k chars para ultrapassar o piso de lote (24k) quando o contexto atingir o limiar alto.
    const bigContent = Array.from({ length: 400 }, (_, i) => `linha ${String(i + 1)}: conteudo verboso ${'x'.repeat(60)}`).join('\n');
    writeFileSync(join(workspace, 'grande.txt'), bigContent, 'utf8');

    const stepCall = (id: string, inputTokens: number): MockScript => ({
      output: [guidedCall(id, 'shell', { command: `echo passo ${id}`, timeout_s: 10 })],
      usage: { input: inputTokens, cached: Math.floor(inputTokens * 0.9), output: 20 },
    });

    // (A) Sessão normal com contexto baixo (~2k tokens): NÃO compacta, preservando KV-cache.
    const capturedLow: Array<Record<string, unknown>> = [];
    const lowSession = makeSession({
      workspaceDir: workspace,
      captured: capturedLow,
      scripts: [
        { output: [guidedCall('c1', 'read_file', { path: 'grande.txt', offset: null, limit: null })], usage: { input: 400, output: 50 } },
        stepCall('c2', 1_000),
        stepCall('c3', 1_200),
        stepCall('c4', 1_400),
        stepCall('c5', 1_600),
        stepCall('c6', 1_800),
        { output: [messageItem('lido sem destruir cache.')], usage: { input: 2_000, cached: 1_900, output: 20 } },
      ],
    });
    const lowResult = await lowSession.runTurn('leia grande.txt em tarefa normal');
    expect(lowResult.compactedOutputs).toBe(0);
    await lowSession.dispose();

    // (B) Sessão longa atingindo orçamento alto (>= 120k tokens): compacta em lote único e read_file recupera.
    const capturedHigh: Array<Record<string, unknown>> = [];
    const session = makeSession({
      workspaceDir: workspace,
      captured: capturedHigh,
      scripts: [
        {
          output: [guidedCall('c1', 'read_file', { path: 'grande.txt', offset: null, limit: null })],
          usage: { input: 40_000, output: 50 },
        },
        stepCall('c2', 60_000),
        stepCall('c3', 80_000),
        stepCall('c4', 100_000),
        stepCall('c5', 130_000), // ultrapassa limiar de 120k → dispara compactação antes do próximo passo
        stepCall('c6', 45_000),
        { output: [messageItem('lido, comprimido e recuperado.')], usage: { input: 46_000, output: 20 } },
      ],
    });

    const result = await session.runTurn('leia grande.txt e processe');
    expect(result.compactedOutputs).toBeGreaterThanOrEqual(1);

    // O ponteiro está no transcript; o pack está em disco com o output original.
    const outputs = (session.transcript.items as unknown as Array<{ type: string; output?: string }>)
      .filter((item) => item.type === 'function_call_output')
      .map((item) => item.output ?? '');
    const packPointer = outputs.find((output) => output.startsWith('[ObservationPack obs-'));
    expect(packPointer).toBeTruthy();
    expect(packPointer).toContain('use read_file para recuperar');

    const packId = /\[ObservationPack\s+(obs-[A-Za-z0-9-]+)/.exec(packPointer ?? '')?.[1] ?? '';
    const pack = loadObservationPack(session.sessionDir, packId);
    expect(pack.output).toContain('linha 1: conteudo verboso');
    expect(pack.originalChars).toBeGreaterThanOrEqual(24_000);

    // Evento de compactação no log (lote único).
    const events = session.store.readEvents();
    expect(events.filter((e) => e.type === 'compaction')).toHaveLength(1);

    // read_file sobre o caminho do pack devolve o JSON com o original (recuperação).
    const pointerPath = /salvo em (\S+)/.exec(packPointer ?? '')?.[1] ?? '';
    expect(pointerPath.length).toBeGreaterThan(0);
    expect(existsSync(pointerPath.replaceAll('/', '\\'))).toBe(true);

    await session.dispose();
  });

  test('compactTranscriptItems preserva reasoning e pares call_id (invariante)', () => {
    const sessionDir = tempDir();
    const bigOutput = 'y'.repeat(2_000);
    const items: ResponseInputItem[] = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'tarefa' }] },
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'BLOB', summary: [], content: [] } as unknown as ResponseInputItem,
      { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: bigOutput },
    ];
    const result = compactTranscriptItems({ items, sessionDir, keepRecentOutputs: 0 });
    expect(result.compactedCount).toBe(1);
    const types = result.items.map((item) => item.type as string);
    expect(types).toEqual(['message', 'reasoning', 'function_call', 'function_call_output']);
    const reasoning = result.items[1] as unknown as { encrypted_content?: string };
    expect(reasoning.encrypted_content).toBe('BLOB');
    const outputItem = result.items[3] as { call_id: string; output: string };
    expect(outputItem.call_id).toBe('c1');
    expect(outputItem.output).toContain('[ObservationPack');
  });

  test('hooks declarativos: allowed_dirs bloqueia edit fora de src/, post_tool anexa gate, on_stop reprovou na 1ª tentativa e passou na 2ª', async () => {
    const workspace = tempDir();
    mkdirSync(join(workspace, 'src'), { recursive: true });

    const hand = new FakeHand((command) => ({ output: command, exitCode: 0 }), 1); // gate 'bun test' falha na 1ª execução
    const captured: Array<Record<string, unknown>> = [];
    const session = makeSession({
      workspaceDir: workspace,
      captured,
      hand,
      scripts: [
        {
          // Tenta editar FORA de src/ (negado) e DENTRO (permitido).
          output: [
            guidedCall('c1', 'edit_file', { path: 'fora.txt', old_str: '', new_str: 'conteudo fora', change_all: false }),
            guidedCall('c2', 'edit_file', { path: 'src/app.ts', old_str: '', new_str: 'export const app = 1;\n', change_all: false }),
          ],
          usage: { input: 400, output: 60 },
        },
        { output: [messageItem('pronto')], usage: { input: 900, output: 10 } },
        { output: [messageItem('pronto agora, testes verdes.')], usage: { input: 1_200, output: 10 } },
      ],
      config: {
        hooks: [
          { type: 'allowed_dirs', allowedDirs: ['src'] },
          {
            type: 'command_gate',
            stage: 'post_tool',
            command: 'echo LINT-OK',
            matchTools: ['edit_file'],
          },
          {
            type: 'command_gate',
            stage: 'on_stop',
            command: 'bun test',
            timeoutS: 10,
            failMessage: '[ninho] gate de testes falhou',
          },
        ],
        maxStopRetries: 3,
      },
    });
    expect(session.hooksCount).toBe(3);

    const result = await session.runTurn('crie app.ts dentro de src e depois valide');
    expect(result.stopRetries).toBe(1);

    // (1) pre_tool allowed_dirs: edição fora de src/ negada com motivo.
    const outputs = (session.transcript.items as Array<{ type: string; call_id?: string; output?: string }>)
      .filter((item) => item.type === 'function_call_output');
    const denied = outputs.find((item) => item.output?.includes('bloqueado por hook pre_tool'));
    expect(denied?.output).toContain('fora dos diretórios permitidos');

    // (2) post_tool: gate anexou a saída do comando à edição permitida.
    const appended = outputs.find((item) => item.output?.includes('LINT-OK'));
    expect(appended).toBeTruthy();

    // (3) on_stop: 1ª tentativa reprovada (feedback injetado), 2ª aprovada.
    expect(result.finalText).toBe('pronto agora, testes verdes.');
    expect(hand.commands.filter((command) => command.includes('bun test'))).toHaveLength(2);
    const feedbackInTranscript = (session.transcript.items as unknown as Array<{ type: string; content?: Array<{ text?: string }> }>)
      .filter((item) => item.type === 'message' && item.content?.[0]?.text?.includes('gate de testes falhou'));
    expect(feedbackInTranscript.length).toBe(1);

    // Trilha de auditoria de hooks registra o 'continue' e o 'allow'.
    const trace = session.getHookTrace();
    expect(trace.some((record) => record.stage === 'on_stop' && record.outcome === 'continue')).toBe(true);
    expect(trace.some((record) => record.stage === 'on_stop' && record.outcome === 'ok')).toBe(true);

    await session.dispose();
  });

  test('config: autoProfile=true por padrão; --profile explícito desliga auto', () => {
    const home = tempDir();
    const cwd = tempDir();
    const defaulted = loadConfig({ cwd, homeDir: home, env: {} });
    expect(defaulted.autoProfile).toBe(true);
    expect(defaulted.profile).toBe('freehand');

    const explicit = loadConfig({ cwd, homeDir: home, env: {}, overrides: { profile: 'guided' } });
    expect(explicit.profile).toBe('guided');
    expect(explicit.autoProfile).toBe(false);

    const auto = loadConfig({ cwd, homeDir: home, env: {}, overrides: { profile: 'guided', autoProfile: true } });
    expect(auto.autoProfile).toBe(true);

    const envProfile = loadConfig({ cwd, homeDir: home, env: { NINHO_PROFILE: 'freehand' } });
    expect(envProfile.profile).toBe('freehand');
    expect(envProfile.autoProfile).toBe(false);
  });
});
void readdirSync;
