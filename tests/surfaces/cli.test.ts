/**
 * Testes OFFLINE da superfície CLI: parsing de args, slash commands,
 * doctor e modo headless `run` com cliente/hand injetados. Nenhuma rede.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import path from 'node:path';
import type OpenAI from 'openai';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import { AgentSession } from '../../src/runtime/loop.ts';
import {
  applySlashCommand,
  buildDoctorReport,
  CLI_HELP,
  CliUsageError,
  parseCliArgs,
  resolveSurfaceMaxSteps,
  resolveVerifyOnStop,
  runCli,
} from '../../src/surfaces/cli.ts';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import type { Hand } from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-cli-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// -- parseCliArgs -------------------------------------------------------------

describe('parseCliArgs', () => {
  test('default: chat interativo', () => {
    expect(parseCliArgs([])).toEqual({ command: 'chat' });
  });

  test('run com prompt de múltiplas palavras', () => {
    const parsed = parseCliArgs(['run', 'conserta', 'o', 'bug']);
    expect(parsed.command).toBe('run');
    expect(parsed.prompt).toBe('conserta o bug');
  });

  test('run sem prompt → erro de uso', () => {
    expect(() => parseCliArgs(['run'])).toThrow(CliUsageError);
  });

  test('doctor', () => {
    expect(parseCliArgs(['doctor']).command).toBe('doctor');
  });

  test('acp', () => {
    expect(parseCliArgs(['acp']).command).toBe('acp');
  });

  test('todas as flags suportadas', () => {
    const parsed = parseCliArgs([
      'run', 'tarefa',
      '--model', 'S5-nano',
      '--effort', 'low',
      '--context', 'current_turn',
      '--trust', 'full',
      '--br-sp',
      '--flex',
      '--session', 's_abc',
      '--cwd', 'C:\\tmp',
      '--max-steps', '12',
      '--json',
    ]);
    expect(parsed.model).toBe('S5-nano');
    expect(parsed.effort).toBe('low');
    expect(parsed.context).toBe('current_turn');
    expect(parsed.trust).toBe('full');
    expect(parsed.brSp).toBe(true);
    expect(parsed.flex).toBe(true);
    expect(parsed.session).toBe('s_abc');
    expect(parsed.cwd).toBe('C:\\tmp');
    expect(parsed.maxSteps).toBe(12);
    expect(parsed.json).toBe(true);
  });

  test('flag sem valor / desconhecida / comando desconhecido → CliUsageError', () => {
    expect(() => parseCliArgs(['run', 'x', '--model'])).toThrow(CliUsageError);
    expect(() => parseCliArgs(['--nope'])).toThrow(CliUsageError);
    expect(() => parseCliArgs(['flying'])).toThrow(CliUsageError);
    expect(() => parseCliArgs(['--max-steps', 'zero'])).toThrow(CliUsageError);
  });

  test('--verify e --no-verify são parseados como flags booleanas', () => {
    expect(parseCliArgs(['run', 'x', '--verify']).verify).toBe(true);
    expect(parseCliArgs(['run', 'x', '--verify']).noVerify).toBeUndefined();
    expect(parseCliArgs(['run', 'x', '--no-verify']).noVerify).toBe(true);
    expect(parseCliArgs(['run', 'x', '--no-verify']).verify).toBeUndefined();
    expect(parseCliArgs(['--no-verify']).command).toBe('chat');
    expect(parseCliArgs(['--no-verify']).noVerify).toBe(true);
  });

  test('--help lança CliUsageError com o texto de ajuda', () => {
    try {
      parseCliArgs(['--help']);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(CliUsageError);
      expect((error as CliUsageError).message).toBe(CLI_HELP);
    }
  });
});

// -- resolveVerifyOnStop (Issue #4) -------------------------------------------

describe('resolveVerifyOnStop', () => {
  const runGuided = { command: 'run' as const, effectiveProfile: 'guided' as const };

  test('flags vencem tudo: --verify força true; --no-verify força false', () => {
    expect(resolveVerifyOnStop({ ...runGuided, flag: true, explicitConfig: false })).toBe(true);
    expect(resolveVerifyOnStop({ ...runGuided, flag: false, explicitConfig: true })).toBe(false);
    expect(resolveVerifyOnStop({ command: 'chat', effectiveProfile: 'guided', flag: true })).toBe(true);
  });

  test('valor explícito de config.json/env é respeitado quando não há flag', () => {
    expect(resolveVerifyOnStop({ ...runGuided, explicitConfig: false })).toBe(false);
    expect(resolveVerifyOnStop({ ...runGuided, explicitConfig: true })).toBe(true);
    expect(resolveVerifyOnStop({ command: 'chat', effectiveProfile: 'freehand', explicitConfig: true })).toBe(true);
  });

  test('default: ninho run headless com perfil guided → ligado', () => {
    expect(resolveVerifyOnStop(runGuided)).toBe(true);
  });

  test('default: chat interativo, run freehand e demais comandos → desligado', () => {
    expect(resolveVerifyOnStop({ command: 'chat', effectiveProfile: 'guided' })).toBe(false);
    expect(resolveVerifyOnStop({ command: 'run', effectiveProfile: 'freehand' })).toBe(false);
    expect(resolveVerifyOnStop({ command: 'doctor', effectiveProfile: 'guided' })).toBe(false);
    expect(resolveVerifyOnStop({ command: 'eval', effectiveProfile: 'guided' })).toBe(false);
    expect(resolveVerifyOnStop({ command: 'acp', effectiveProfile: 'guided' })).toBe(false);
  });
});

// -- slash commands -----------------------------------------------------------

function fakeOpenAI(): OpenAI {
  return {
    responses: {
      create: async () => {
        throw new Error('API não deveria ser chamada em slash commands');
      },
    },
  } as unknown as OpenAI;
}

function makeSession(workspaceDir: string): AgentSession {
  return new AgentSession({
    config: { ...DEFAULT_CONFIG, apiKey: 'k', model: 'S5', reasoningEffort: 'medium', trust: 'ask' },
    workspaceDir,
    sessionId: 's_cli',
    client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fakeOpenAI() }),
    hand: new NoopHand(),
    interactive: false,
  });
}

class NoopHand implements Hand {
  readonly name = 'noop';
  async execute(): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
    return { exitCode: 0, output: '', timedOut: false, durationMs: 0 };
  }
  async dispose(): Promise<void> {}
}

describe('applySlashCommand', () => {
  test('/effort sem arg mostra atual; com arg válido altera; inválido rejeita', () => {
    const session = makeSession(tempDir());
    const show = applySlashCommand(session, '/effort');
    expect(show.handled).toBe(true);
    expect(show.output).toContain('medium');

    const ok = applySlashCommand(session, '/effort low');
    expect(ok.output).toContain('low');
    expect(session.currentEffort).toBe('low');

    const bad = applySlashCommand(session, '/effort turbo');
    expect(bad.handled).toBe(true);
    expect(bad.output).toContain('inválido');
    expect(session.currentEffort).toBe('low');
  });

  test('/model e /context e /trust', () => {
    const session = makeSession(tempDir());
    applySlashCommand(session, '/model S5-nano');
    expect(session.currentModel).toBe('S5-nano');
    applySlashCommand(session, '/context current_turn');
    expect(session.currentContext).toBe('current_turn');
    applySlashCommand(session, '/context wrong');
    expect(session.currentContext).toBe('current_turn');
    applySlashCommand(session, '/trust full');
    expect(session.currentTrust).toBe('full');
  });

  test('/status e /exit e desconhecido; linha normal não é slash', () => {
    const session = makeSession(tempDir());
    const status = applySlashCommand(session, '/status');
    expect(status.output).toContain('model=S5');
    expect(applySlashCommand(session, '/exit').output).toBe('__EXIT__');
    expect(applySlashCommand(session, '/quit').output).toBe('__EXIT__');
    expect(applySlashCommand(session, '/zzz').output).toContain('desconhecido');
    expect(applySlashCommand(session, 'concerta o bug').handled).toBe(false);
  });
});

// -- doctor -------------------------------------------------------------------

describe('buildDoctorReport / runCli doctor', () => {
  test('relatório puro inclui checagens e NUNCA a chave', () => {
    const report = buildDoctorReport({
      bunVersion: '1.4.0',
      shellName: 'pwsh',
      shellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      globalConfigExists: false,
      projectConfigExists: true,
      apiKeyConfigured: true,
      baseUrl: 'https://chat.maritaca.ai/api',
      model: 'S5',
      effort: 'medium',
      trust: 'ask',
      profile: 'freehand',
      brSp: false,
      serviceTier: 'standard',
      flexFallback: true,
      flexMaxRetries: 4,
      bridgeBinDir: 'C:\\dev\\ninho\\bin',
      skillsDiscovered: 3,
      mcpServersConfigured: 0,
      skillsEnabled: true,
    });
    expect(report).toContain('bun: 1.4.0');
    expect(report).toContain('pwsh.exe');
    expect(report).toContain('MARITACA_API_KEY configurada: sim');
    expect(report).toContain('skills: 3 descoberta(s) | servidores MCP: 0');
    expect(report).not.toContain('sk-');
  });

  test('runCli doctor (sem chave no env) sai 0 e reporta NÃO', async () => {
    const out = tempDir();
    const chunks: string[] = [];
    const buffer = { write: (s: string) => { chunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const code = await runCli(['doctor'], {
      env: {},
      cwd: out,
      homeDir: out,
      out: buffer,
      err: buffer,
    });
    expect(code).toBe(0);
    const text = chunks.join('');
    expect(text).toContain('MARITACA_API_KEY configurada: NÃO');
  });
});

// -- headless run -------------------------------------------------------------

describe('runCli run (headless com mock injetado)', () => {
  test('executa tarefa com tool call, imprime JSON e sai 0', async () => {
    const workspace = tempDir();
    let call = 0;
    const fake = {
      responses: {
        create: async () => {
          call += 1;
          if (call === 1) {
            return (async function* () {
              yield { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' } };
              yield { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' }], usage: { input_tokens: 400, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 25 }, total_tokens: 450 } } };
            })();
          }
          return (async function* () {
            yield { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] } };
            yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] }], usage: { input_tokens: 600, input_tokens_details: { cached_tokens: 500 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 630 } } };
          })();
        },
      },
    } as unknown as OpenAI;

    class ScriptHand implements Hand {
      readonly name = 'script';
      commands: string[] = [];
      async execute(command: string): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
        this.commands.push(command);
        return { exitCode: 0, output: `executado: ${command}`, timedOut: false, durationMs: 2 };
      }
      async dispose(): Promise<void> {}
    }
    const hand = new ScriptHand();

    const outChunks: string[] = [];
    const out = { write: (s: string) => { outChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const errChunks: string[] = [];
    const err = { write: (s: string) => { errChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;

    const code = await runCli(['run', 'prepare o projeto', '--no-verify', '--json', '--session', 's_headless'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand,
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err,
      interactive: false,
    });

    expect(code).toBe(0);
    expect(hand.commands).toEqual(['prepare']);
    // Sob --json, o stdout inteiro é o bloco JSON final (parseável de uma vez);
    // todo progresso (tool call + meter line) vai ao stderr.
    const json = JSON.parse(outChunks.join('')) as { finalText: string; meterLine: string; cost: { totalCost: number }; steps: number };
    expect(json.finalText).toBe('feito');
    expect(json.steps).toBe(2);
    expect(json.cost.totalCost).toBeGreaterThan(0);
    expect(json.meterLine).toContain('[ninho] turno 2');
    const progress = errChunks.join('');
    expect(progress).toContain('[ninho] $');
    expect(progress).toContain('[ninho] turno 2');
    expect(progress).not.toContain('"finalText"');
  });

  test('erro da API → exit code 1', async () => {
    const workspace = tempDir();
    const fake = {
      responses: {
        create: async () => {
          throw new Error('boom offline');
        },
      },
    } as unknown as OpenAI;
    const errChunks: string[] = [];
    const err = { write: (s: string) => { errChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const code = await runCli(['run', 'tarefa que falha'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand: new NoopHand(),
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out: err,
      err,
      interactive: false,
    });
    expect(code).toBe(1);
    expect(errChunks.join('')).toContain('boom offline');
  });

  test('run sem flags com perfil guided liga verifyOnStop: verifier roda no stop (Issue #4)', async () => {
    const workspace = tempDir();
    const verdictJson = JSON.stringify({ passed: true, score: 9, summary: 'entrega ok', issues: [], suggestions: [] });
    let call = 0;
    const fake = {
      responses: {
        create: async () => {
          call += 1;
          if (call === 1) {
            return (async function* () {
              yield { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' } };
              yield { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' }], usage: { input_tokens: 400, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 25 }, total_tokens: 450 } } };
            })();
          }
          if (call === 2) {
            return (async function* () {
              yield { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] } };
              yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] }], usage: { input_tokens: 600, input_tokens_details: { cached_tokens: 500 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 630 } } };
            })();
          }
          // Chamada 3: o Verifier independente (createResponse não-streaming).
          return {
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: verdictJson }] }],
            usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 0 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 160 },
          };
        },
      },
    } as unknown as OpenAI;

    class ScriptHand implements Hand {
      readonly name = 'script';
      commands: string[] = [];
      async execute(command: string): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
        this.commands.push(command);
        return { exitCode: 0, output: `executado: ${command}`, timedOut: false, durationMs: 2 };
      }
      async dispose(): Promise<void> {}
    }
    const hand = new ScriptHand();
    const outChunks: string[] = [];
    const out = { write: (s: string) => { outChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const errChunks: string[] = [];
    const err = { write: (s: string) => { errChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;

    const code = await runCli(['run', 'prepare o projeto', '--json'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand,
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err,
      interactive: false,
    });

    expect(code).toBe(0);
    // Com `--json`, todo o progresso vai para o stderr (Issue #2): o stdout
    // fica exclusivamente com o envelope JSON.
    expect(errChunks.join('')).not.toContain('"finalText"');
    // O verifier coletou contexto do workspace no stop (verifier rodou).
    expect(hand.commands).toContain('prepare');
    expect(hand.commands).toContain('git diff');
    expect(hand.commands).toContain('git status -s');
    const json = JSON.parse(outChunks.join('')) as { finalText: string };
    expect(json.finalText).toBe('feito');
  });

  test('NINHO_VERIFY=false explícito no env vence o default guided de run', async () => {
    const workspace = tempDir();
    let call = 0;
    const fake = {
      responses: {
        create: async () => {
          call += 1;
          if (call === 1) {
            return (async function* () {
              yield { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' } };
              yield { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' }], usage: { input_tokens: 400, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 25 }, total_tokens: 450 } } };
            })();
          }
          return (async function* () {
            yield { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] } };
            yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] }], usage: { input_tokens: 600, input_tokens_details: { cached_tokens: 500 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 630 } } };
          })();
        },
      },
    } as unknown as OpenAI;
    const hand = new ScriptHandStub();
    const code = await runCli(['run', 'prepare o projeto'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand,
      env: { NINHO_VERIFY: 'false' },
      cwd: workspace,
      homeDir: workspace,
      out: { write: () => true } as unknown as NodeJS.WritableStream,
      err: { write: () => true } as unknown as NodeJS.WritableStream,
      interactive: false,
    });
    expect(code).toBe(0);
    // Sem verifier: nenhum git diff/status coletado no stop.
    expect(hand.commands).toEqual(['prepare']);
  });

  test('run --profile freehand não liga verifyOnStop por padrão', async () => {
    const workspace = tempDir();
    let call = 0;
    const fake = {
      responses: {
        create: async () => {
          call += 1;
          if (call === 1) {
            return (async function* () {
              yield { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' } };
              yield { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' }], usage: { input_tokens: 400, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 25 }, total_tokens: 450 } } };
            })();
          }
          return (async function* () {
            yield { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] } };
            yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] }], usage: { input_tokens: 600, input_tokens_details: { cached_tokens: 500 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 630 } } };
          })();
        },
      },
    } as unknown as OpenAI;
    const hand = new ScriptHandStub();
    const code = await runCli(['run', 'prepare o projeto', '--profile', 'freehand'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand,
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out: { write: () => true } as unknown as NodeJS.WritableStream,
      err: { write: () => true } as unknown as NodeJS.WritableStream,
      interactive: false,
    });
    expect(code).toBe(0);
    expect(hand.commands).toEqual(['prepare']);
  });
});

/** Hand de script reutilizável nos testes de verifyOnStop. */
class ScriptHandStub implements Hand {
  readonly name = 'script';
  commands: string[] = [];
  async execute(command: string): Promise<{ exitCode: number; output: string; timedOut: boolean; durationMs: number }> {
    this.commands.push(command);
    return { exitCode: 0, output: `executado: ${command}`, timedOut: false, durationMs: 2 };
  }
  async dispose(): Promise<void> {}
}

// -- run --json: stdout exclusivamente JSON -----------------------------------

describe('runCli run --json (stdout exclusivamente JSON)', () => {
  function buffers() {
    const outChunks: string[] = [];
    const out = { write: (s: string) => { outChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const errChunks: string[] = [];
    const err = { write: (s: string) => { errChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    return { outChunks, out, errChunks, err };
  }

  test('streaming de texto + reasoning summary + tool call + turn end: stdout 100% parseável, progresso no stderr', async () => {
    const workspace = tempDir();
    let call = 0;
    const fake = {
      responses: {
        create: async () => {
          call += 1;
          if (call === 1) {
            return (async function* () {
              yield { type: 'response.output_text.delta', delta: 'vamos ' };
              yield { type: 'response.reasoning_summary_text.delta', delta: 'planejando...' };
              yield { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' } };
              yield { type: 'response.completed', response: { output: [{ type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":"prepare","timeout_s":10}' }], usage: { input_tokens: 400, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 25 }, total_tokens: 450 } } };
            })();
          }
          return (async function* () {
            yield { type: 'response.output_text.delta', delta: 'feito' };
            yield { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] } };
            yield { type: 'response.completed', response: { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'feito' }] }], usage: { input_tokens: 600, input_tokens_details: { cached_tokens: 500 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 630 } } };
          })();
        },
      },
    } as unknown as OpenAI;

    const { outChunks, out, errChunks, err } = buffers();
    const code = await runCli(['run', 'prepare o projeto', '--json', '--session', 's_json_stream'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand: new NoopHand(),
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err,
      interactive: false,
    });

    expect(code).toBe(0);
    // O stdout INTEIRO (não só a última escrita) é um JSON válido, sem lixo
    // de streaming, banners ou códigos ANSI.
    const stdout = outChunks.join('');
    const json = JSON.parse(stdout) as { sessionId: string; finalText: string; steps: number; meterLine: string };
    expect(json.sessionId).toBe('s_json_stream');
    expect(json.finalText).toBe('feito');
    expect(json.steps).toBe(2);
    expect(json.meterLine).toContain('[ninho] turno');
    expect(stdout).not.toContain('\u001b[');
    // Todo o progresso foi para o stderr.
    const progress = errChunks.join('');
    expect(progress).toContain('vamos ');
    expect(progress).toContain('planejando...');
    expect(progress).toContain('[ninho] $');
    expect(progress).toContain('[ninho] turno');
  });

  test('exceção no meio do turno: envelope JSON com error no stdout, mensagem legível no stderr, exit 1 e sem vazar a API key', async () => {
    const workspace = tempDir();
    const fake = {
      responses: {
        create: async () => {
          throw new Error('boom no meio do turno com chave sk-test-key-123');
        },
      },
    } as unknown as OpenAI;

    const { outChunks, out, errChunks, err } = buffers();
    const code = await runCli(['run', 'tarefa que falha', '--json', '--session', 's_err_mid'], {
      client: new MaritacaClient({ apiKey: 'sk-test-key-123', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand: new NoopHand(),
      env: { MARITACA_API_KEY: 'sk-test-key-123' },
      cwd: workspace,
      homeDir: workspace,
      out,
      err,
      interactive: false,
    });

    expect(code).toBe(1);
    const json = JSON.parse(outChunks.join('')) as {
      sessionId: string | null;
      finalText: string | null;
      steps: number;
      usage: unknown;
      cost: unknown;
      meterLine: string | null;
      error: string;
    };
    expect(json.sessionId).toBe('s_err_mid');
    expect(json.finalText).toBeNull();
    expect(json.steps).toBe(0);
    expect(json.usage).toBeNull();
    expect(json.cost).toBeNull();
    expect(json.meterLine).toBeNull();
    expect(json.error).toContain('boom no meio do turno');
    expect(json.error).toContain('[REDACTED]');
    expect(json.error).not.toContain('sk-test-key-123');
    expect(outChunks.join('')).not.toContain('sk-test-key-123');
    expect(errChunks.join('')).toContain('boom no meio do turno');
    expect(errChunks.join('')).not.toContain('sk-test-key-123');
  });

  test('falha em createSession (setup) com --json: envelope parseável no stdout, exit 1', async () => {
    const workspace = tempDir();
    const { outChunks, out, errChunks, err } = buffers();
    const code = await runCli(['run', 'tarefa', '--json', '--profile', 'invalido'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fakeOpenAI() }),
      hand: new NoopHand(),
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err,
      interactive: false,
    });

    expect(code).toBe(1);
    const json = JSON.parse(outChunks.join('')) as { sessionId: string | null; finalText: string | null; error: string };
    expect(json.sessionId).toBeNull();
    expect(json.finalText).toBeNull();
    expect(json.error).toContain('--profile inválido');
    expect(errChunks.join('')).toContain('--profile inválido');
  });

  test('erro de argumentos com --json no argv: envelope parseável no stdout, exit 2', async () => {
    const workspace = tempDir();
    const { outChunks, out, errChunks, err } = buffers();
    const code = await runCli(['run', 'tarefa', '--json', '--nope'], {
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err,
      interactive: false,
    });

    expect(code).toBe(2);
    const json = JSON.parse(outChunks.join('')) as { sessionId: string | null; error: string };
    expect(json.sessionId).toBeNull();
    expect(json.error).toContain('--nope');
    expect(errChunks.join('')).toContain('--nope');
  });

  test('erro fatal no catch geral (eval --suite inválida) com --json: envelope parseável no stdout, exit 1', async () => {
    const workspace = tempDir();
    const { outChunks, out, errChunks, err } = buffers();
    const code = await runCli(['eval', '--suite', 'física', '--json', '--dry-run'], {
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err,
      interactive: false,
    });

    expect(code).toBe(1);
    const json = JSON.parse(outChunks.join('')) as { sessionId: string | null; finalText: string | null; error: string };
    expect(json.sessionId).toBeNull();
    expect(json.finalText).toBeNull();
    expect(json.error).toContain('--suite inválida');
    expect(errChunks.join('')).toContain('--suite inválida');
  });
});

// -- ninho eval ---------------------------------------------------------------

describe('parseCliArgs eval', () => {
  test('subcomando eval com todas as flags', () => {
    const parsed = parseCliArgs([
      'eval',
      '--suite', 'coding',
      '--tasks', 'coding-01,coding-02',
      '--arms', 's5-freehand,s5-nano-guided',
      '--offline-only',
      '--flex',
      '--br-sp',
      '--effort', 'low',
      '--concurrency', '2',
      '--max-steps', '8',
      '--export-batch', 'lote.jsonl',
      '--out-dir', 'C:\\tmp\\evals',
      '--keep-workspaces',
      '--dry-run',
      '--json',
    ]);
    expect(parsed.command).toBe('eval');
    expect(parsed.suite).toBe('coding');
    expect(parsed.tasks).toBe('coding-01,coding-02');
    expect(parsed.arms).toBe('s5-freehand,s5-nano-guided');
    expect(parsed.offlineOnly).toBe(true);
    expect(parsed.flex).toBe(true);
    expect(parsed.brSp).toBe(true);
    expect(parsed.effort).toBe('low');
    expect(parsed.concurrency).toBe(2);
    expect(parsed.maxSteps).toBe(8);
    expect(parsed.exportBatch).toBe('lote.jsonl');
    expect(parsed.outDir).toBe('C:\\tmp\\evals');
    expect(parsed.keepWorkspaces).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.json).toBe(true);
  });

  test('eval sem flags: defaults implícitos', () => {
    const parsed = parseCliArgs(['eval']);
    expect(parsed.command).toBe('eval');
    expect(parsed.suite).toBeUndefined(); // 'all' resolvido no runEval
    expect(parsed.concurrency).toBeUndefined();
    expect(parsed.dryRun).toBeUndefined();
  });

  test('valores inválidos → CliUsageError', () => {
    expect(() => parseCliArgs(['eval', '--concurrency', 'zero'])).toThrow(CliUsageError);
    expect(() => parseCliArgs(['eval', '--concurrency', '0'])).toThrow(CliUsageError);
    expect(() => parseCliArgs(['eval', '--suite'])).toThrow(CliUsageError);
    expect(() => parseCliArgs(['eval', '--export-batch'])).toThrow(CliUsageError);
  });

  test('ajuda documenta o subcomando eval e suas flags', () => {
    expect(CLI_HELP).toContain('ninho eval');
    expect(CLI_HELP).toContain('--offline-only');
    expect(CLI_HELP).toContain('--export-batch');
    expect(CLI_HELP).toContain('--concurrency');
    expect(CLI_HELP).toContain('--keep-workspaces');
  });
});

describe('runCli eval', () => {
  test('dry-run enumera as células e sai 0 sem chave', async () => {
    const workspace = tempDir();
    const outChunks: string[] = [];
    const out = { write: (s: string) => { outChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const code = await runCli(['eval', '--dry-run', '--suite', 'docs-br'], {
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err: out,
      interactive: false,
    });
    expect(code).toBe(0);
    const output = outChunks.join('');
    expect(output).toContain('20 célula(s)'); // 4 braços × 5 tarefas docs-br
  });

  test('export-batch grava JSONL e sai 0 sem chave', async () => {
    const workspace = tempDir();
    const outChunks: string[] = [];
    const out = { write: (s: string) => { outChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const batchPath = path.join(workspace, 'lote.jsonl');
    const code = await runCli(['eval', '--export-batch', batchPath, '--tasks', 'docs-01', '--arms', 's5-freehand,s5-nano-guided'], {
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err: out,
      interactive: false,
    });
    expect(code).toBe(0);
    expect(existsSync(batchPath)).toBe(true);
    const output = outChunks.join('');
    expect(output).toContain('2 linhas');
    expect(output).toContain('-50%');
  });

  test('eval ao vivo sem chave → exit code 1 com mensagem', async () => {
    const workspace = tempDir();
    const errChunks: string[] = [];
    const err = { write: (s: string) => { errChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const code = await runCli(['eval'], {
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out: err,
      err,
      interactive: false,
    });
    expect(code).toBe(1);
    expect(errChunks.join('')).toContain('MARITACA_API_KEY');
  });

  test('--suite inválida e --arms inválido → CliUsageError (exit 2 via erro fatal)', async () => {
    const workspace = tempDir();
    for (const argv of [
      ['eval', '--suite', 'física'],
      ['eval', '--arms', 's5-freehand,sabia-9'],
    ]) {
      const errChunks: string[] = [];
      const err = { write: (s: string) => { errChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
      const code = await runCli([...argv, '--dry-run'], {
        env: {},
        cwd: workspace,
        homeDir: workspace,
        out: err,
        err,
        interactive: false,
      });
      expect(code).toBe(1);
    }
  });
});

// -- default de maxSteps por superfície (Issue #3) ----------------------------

describe('default de maxSteps por superfície (Issue #3)', () => {
  test('resolveSurfaceMaxSteps: run headless = 200, chat/acp = 40, explícito sempre vence', () => {
    expect(resolveSurfaceMaxSteps('run', undefined)).toBe(200);
    expect(resolveSurfaceMaxSteps('chat', undefined)).toBe(40);
    expect(resolveSurfaceMaxSteps('acp', undefined)).toBe(40);
    // `--max-steps N` explícito vence em qualquer superfície.
    expect(resolveSurfaceMaxSteps('run', 7)).toBe(7);
    expect(resolveSurfaceMaxSteps('chat', 3)).toBe(3);
  });

  test('a ajuda documenta os dois defaults (40 no chat/acp, 200 no run)', () => {
    expect(CLI_HELP).toContain('--max-steps <n>');
    expect(CLI_HELP).toContain('40 no chat/acp');
    expect(CLI_HELP).toContain('200 no run headless');
  });

  test('ninho run sem --max-steps consome o default de 200 passos', async () => {
    const workspace = tempDir();
    // Script infinito de tool calls: o turno só termina no corte de passos.
    const fake = {
      responses: {
        create: async () => {
          const item = { type: 'function_call', call_id: 'c', name: 'shell', arguments: '{"command":"passo"}' };
          return (async function* () {
            yield { type: 'response.output_item.done', item };
            yield { type: 'response.completed', response: { output: [item], usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 110 } } };
          })();
        },
      },
    } as unknown as OpenAI;
    const outChunks: string[] = [];
    const out = { write: (s: string) => { outChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const code = await runCli(['run', 'tarefa long-horizon', '--json'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand: new NoopHand(),
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err: out,
      interactive: false,
    });
    expect(code).toBe(0);
    const json = JSON.parse(outChunks.at(-1)!) as { finalText: string; steps: number };
    expect(json.steps).toBe(200);
    expect(json.finalText).toContain('[ninho] Limite de 200 passos atingido');
  });

  test('ninho run respeita --max-steps explícito', async () => {
    const workspace = tempDir();
    const fake = {
      responses: {
        create: async () => {
          const item = { type: 'function_call', call_id: 'c', name: 'shell', arguments: '{"command":"passo"}' };
          return (async function* () {
            yield { type: 'response.output_item.done', item };
            yield { type: 'response.completed', response: { output: [item], usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 110 } } };
          })();
        },
      },
    } as unknown as OpenAI;
    const outChunks: string[] = [];
    const out = { write: (s: string) => { outChunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const code = await runCli(['run', 'tarefa com limite', '--json', '--max-steps', '3'], {
      client: new MaritacaClient({ apiKey: 'k', baseUrl: 'https://chat.maritaca.ai/api', client: fake }),
      hand: new NoopHand(),
      env: {},
      cwd: workspace,
      homeDir: workspace,
      out,
      err: out,
      interactive: false,
    });
    expect(code).toBe(0);
    const json = JSON.parse(outChunks.at(-1)!) as { finalText: string; steps: number };
    expect(json.steps).toBe(3);
    expect(json.finalText).toContain('[ninho] Limite de 3 passos atingido');
  });
});
