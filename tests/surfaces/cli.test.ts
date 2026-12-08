/**
 * Testes OFFLINE da superfície CLI: parsing de args, slash commands,
 * doctor e modo headless `run` com cliente/hand injetados. Nenhuma rede.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type OpenAI from 'openai';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import { AgentSession } from '../../src/runtime/loop.ts';
import {
  applySlashCommand,
  buildDoctorReport,
  CLI_HELP,
  CliUsageError,
  parseCliArgs,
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

    const code = await runCli(['run', 'prepare o projeto', '--json', '--session', 's_headless'], {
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
    expect(errChunks.join('')).toBe('');
    expect(hand.commands).toEqual(['prepare']);
    // O JSON final é a última escrita (streaming + meter line precedem).
    const json = JSON.parse(outChunks.at(-1)!) as { finalText: string; meterLine: string; cost: { totalCost: number }; steps: number };
    expect(json.finalText).toBe('feito');
    expect(json.steps).toBe(2);
    expect(json.cost.totalCost).toBeGreaterThan(0);
    expect(json.meterLine).toContain('[ninho] turno 2');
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
});
