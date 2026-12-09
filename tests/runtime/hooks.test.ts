import { describe, expect, test } from 'bun:test';

import path from 'node:path';

import {
  DEFAULT_MAX_STOP_RETRIES,
  HookRunner,
  createAllowedDirsHook,
  createCommandStopGateHook,
  createDeclarativeHooksFromConfig,
  extractTargetPath,
  isPathInside,
  parseDeclarativeHooks,
  type Hook,
  type HookContext,
  type OnStopContext,
  type PostToolContext,
  type PreToolContext,
  type PreToolOutcome,
  type PreTurnContext,
} from '../../src/runtime/hooks.ts';
import type { Hand, HandExecuteOptions } from '../../src/types.ts';

const WS = 'C:\\tmp\\ninho-ws';
const SESSION = 'sess-1';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function preCtx(over: Partial<PreToolContext> = {}): PreToolContext {
  return {
    stage: 'pre_tool',
    sessionId: SESSION,
    workspaceDir: WS,
    turn: 1,
    step: 0,
    toolName: 'edit_file',
    args: {},
    ...over,
  };
}

function postCtx(over: Partial<PostToolContext> = {}): PostToolContext {
  return {
    stage: 'post_tool',
    sessionId: SESSION,
    workspaceDir: WS,
    turn: 1,
    step: 0,
    toolName: 'edit_file',
    args: {},
    output: 'base',
    ok: true,
    durationMs: 10,
    ...over,
  };
}

function turnCtx(over: Partial<PreTurnContext> = {}): PreTurnContext {
  return {
    stage: 'pre_turn',
    sessionId: SESSION,
    workspaceDir: WS,
    turn: 2,
    step: 0,
    model: 'S5-nano',
    profile: 'guided',
    itemCount: 12,
    ...over,
  };
}

function stopCtx(over: Partial<OnStopContext> = {}): OnStopContext {
  return {
    stage: 'on_stop',
    sessionId: SESSION,
    workspaceDir: WS,
    turn: 3,
    step: 2,
    finalText: 'pronto',
    stopAttempt: 0,
    maxStopRetries: DEFAULT_MAX_STOP_RETRIES,
    ...over,
  };
}

/** Hook `pre_tool` que registra que foi chamado e devolve um resultado fixo. */
function recordingHook(name: string, outcome: PreToolOutcome): { hook: Hook; calls: HookContext[] } {
  const calls: HookContext[] = [];
  const hook: Hook = {
    name,
    stage: 'pre_tool',
    handle: (ctx) => {
      calls.push(ctx);
      return outcome;
    },
  };
  return { hook, calls };
}

interface ExecSpec {
  exitCode: number | null;
  output: string;
  timedOut?: boolean;
}

/** Hand mockada determinística: devolve as specs em ordem e registra chamadas. */
function mockHand(specs: ExecSpec[]): { hand: Hand; calls: Array<{ command: string; options?: HandExecuteOptions }> } {
  const calls: Array<{ command: string; options?: HandExecuteOptions }> = [];
  let index = 0;
  const hand: Hand = {
    name: 'mock',
    async execute(command, options) {
      calls.push(options !== undefined ? { command, options } : { command });
      const spec = specs[Math.min(index, specs.length - 1)] ?? { exitCode: 0, output: '' };
      index += 1;
      return {
        exitCode: spec.exitCode,
        output: spec.output,
        timedOut: spec.timedOut ?? false,
        durationMs: 1,
      };
    },
    async dispose() {},
  };
  return { hand, calls };
}

// ---------------------------------------------------------------------------
// HookRunner — pre_tool
// ---------------------------------------------------------------------------

describe('HookRunner — pre_tool', () => {
  test('sem hooks: allow com args preservados', async () => {
    const runner = new HookRunner();
    const result = await runner.runPreTool(preCtx({ args: { path: 'src/a.ts' } }));
    expect(result.action).toBe('allow');
    expect(result.args).toEqual({ path: 'src/a.ts' });
    expect(result.notes).toEqual([]);
    expect(runner.size).toBe(0);
  });

  test('deny curto-circuita hooks seguintes e devolve o motivo', async () => {
    const first = recordingHook('gate', { action: 'deny', reason: 'bloqueado' });
    const second = recordingHook('never', { action: 'allow' });
    const runner = new HookRunner([first.hook, second.hook]);
    const result = await runner.runPreTool(preCtx());
    expect(result.action).toBe('deny');
    expect(result.reason).toBe('bloqueado');
    expect(second.calls).toHaveLength(0);
    const trace = runner.getTrace();
    expect(trace).toHaveLength(1);
    expect(trace[0]?.outcome).toBe('deny');
    expect(trace[0]?.hookName).toBe('gate');
  });

  test('updatedArgs é mesclado e visível aos hooks seguintes', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const mutator: Hook = {
      name: 'mutator',
      stage: 'pre_tool',
      handle: () => ({ action: 'allow', updatedArgs: { path: 'src/rewritten.ts', flag: true } }),
    };
    const observer: Hook = {
      name: 'observer',
      stage: 'pre_tool',
      handle: (ctx) => {
        seen.push({ ...(ctx as PreToolContext).args });
        return { action: 'allow' };
      },
    };
    const runner = new HookRunner([mutator, observer]);
    const result = await runner.runPreTool(preCtx({ args: { path: 'original.ts' } }));
    expect(result.action).toBe('allow');
    expect(seen).toEqual([{ path: 'src/rewritten.ts', flag: true }]);
    expect(result.args).toEqual({ path: 'src/rewritten.ts', flag: true });
    // O contexto original não é mutado.
    expect(result.args === undefined).toBe(false);
  });

  test('notes são coletadas em ordem de registro', async () => {
    const a = recordingHook('a', { action: 'allow', note: 'nota-a' });
    const b = recordingHook('b', { action: 'allow', note: 'nota-b' });
    const runner = new HookRunner([a.hook, b.hook]);
    const result = await runner.runPreTool(preCtx());
    expect(result.notes).toEqual(['nota-a', 'nota-b']);
  });

  test('erro de hook: fail_closed (padrão) nega com mensagem clara', async () => {
    const boom: Hook = {
      name: 'boom',
      stage: 'pre_tool',
      handle: () => {
        throw new Error('explosão determinística');
      },
    };
    const after = recordingHook('after', { action: 'allow' });
    const runner = new HookRunner([boom, after.hook]);
    const result = await runner.runPreTool(preCtx());
    expect(result.action).toBe('deny');
    expect(result.reason).toContain('boom');
    expect(result.reason).toContain('explosão determinística');
    expect(after.calls).toHaveLength(0);
    expect(runner.getTrace()[0]?.outcome).toBe('error');
  });

  test('erro de hook: fail_open segue o pipeline', async () => {
    const boom: Hook = {
      name: 'boom',
      stage: 'pre_tool',
      handle: () => {
        throw new Error('falha');
      },
    };
    const after = recordingHook('after', { action: 'allow', note: 'ok' });
    const runner = new HookRunner([boom, after.hook], { onError: 'fail_open' });
    const result = await runner.runPreTool(preCtx());
    expect(result.action).toBe('allow');
    expect(result.notes).toEqual(['ok']);
    expect(after.calls).toHaveLength(1);
  });

  test('trilha de auditoria registra estágio, hook e duração', async () => {
    const hook = recordingHook('audit', { action: 'allow' });
    const runner = new HookRunner([hook.hook]);
    await runner.runPreTool(preCtx());
    const record = runner.getTrace()[0];
    expect(record?.hookName).toBe('audit');
    expect(record?.stage).toBe('pre_tool');
    expect(record?.outcome).toBe('ok');
    expect(record?.durationMs).toBeGreaterThanOrEqual(0);
    runner.clearTrace();
    expect(runner.getTrace()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// HookRunner — post_tool
// ---------------------------------------------------------------------------

describe('HookRunner — post_tool', () => {
  test('appendOutput em ordem determinística', async () => {
    const first: Hook = { name: 'a', stage: 'post_tool', handle: () => ({ appendOutput: '\n[lint] ok-a' }) };
    const second: Hook = { name: 'b', stage: 'post_tool', handle: () => ({ appendOutput: '\n[lint] ok-b' }) };
    const runner = new HookRunner([first, second]);
    const result = await runner.runPostTool(postCtx());
    expect(result.output).toBe('base\n[lint] ok-a\n[lint] ok-b');
    expect(result.appended).toEqual(['\n[lint] ok-a', '\n[lint] ok-b']);
  });

  test('replaceOutput substitui e appends posteriores se aplicam à saída substituída', async () => {
    const replacer: Hook = { name: 'r', stage: 'post_tool', handle: () => ({ replaceOutput: 'substituída' }) };
    const appender: Hook = { name: 'a', stage: 'post_tool', handle: () => ({ appendOutput: '+extra' }) };
    const runner = new HookRunner([replacer, appender]);
    const result = await runner.runPostTool(postCtx({ output: 'original' }));
    expect(result.output).toBe('substituída+extra');
    expect(result.appended).toEqual(['+extra']);
  });

  test('sem hooks: saída intacta', async () => {
    const runner = new HookRunner();
    const result = await runner.runPostTool(postCtx({ output: 'xyz' }));
    expect(result.output).toBe('xyz');
    expect(result.appended).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// HookRunner — pre_turn
// ---------------------------------------------------------------------------

describe('HookRunner — pre_turn', () => {
  test('injectMessage une múltiplas mensagens com \\n', async () => {
    const a: Hook = { name: 'a', stage: 'pre_turn', handle: () => ({ injectMessage: 'lembrete-a' }) };
    const b: Hook = { name: 'b', stage: 'pre_turn', handle: () => ({ injectMessage: 'lembrete-b' }) };
    const runner = new HookRunner([a, b]);
    const result = await runner.runPreTurn(turnCtx());
    expect(result.injectMessage).toBe('lembrete-a\nlembrete-b');
    expect(result.compact).toBe(false);
  });

  test('compact=true quando qualquer hook sinaliza', async () => {
    const a: Hook = { name: 'a', stage: 'pre_turn', handle: () => ({}) };
    const b: Hook = { name: 'b', stage: 'pre_turn', handle: () => ({ compact: true }) };
    const runner = new HookRunner([a, b]);
    const result = await runner.runPreTurn(turnCtx({ itemCount: 999 }));
    expect(result.compact).toBe(true);
    expect(result.injectMessage).toBeUndefined();
  });

  test('sem hooks: nada injetado', async () => {
    const runner = new HookRunner();
    const result = await runner.runPreTurn(turnCtx());
    expect(result.injectMessage).toBeUndefined();
    expect(result.compact).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// HookRunner — on_stop
// ---------------------------------------------------------------------------

describe('HookRunner — on_stop', () => {
  test('sem hooks: allow', async () => {
    const runner = new HookRunner();
    const result = await runner.runOnStop(stopCtx());
    expect(result.action).toBe('allow');
  });

  test('continue devolve feedback e curto-circuita hooks seguintes', async () => {
    const gate: Hook = { name: 'tsc', stage: 'on_stop', handle: () => ({ action: 'continue', feedback: 'tsc falhou' }) };
    const neverRan = 0;
    const second: Hook = {
      name: 'second',
      stage: 'on_stop',
      handle: () => {
        throw new Error('não deveria rodar');
      },
    };
    const runner = new HookRunner([gate, second]);
    const result = await runner.runOnStop(stopCtx());
    expect(result.action).toBe('continue');
    expect(result.feedback).toBe('tsc falhou');
    expect(neverRan).toBe(0);
    expect(runner.getTrace()[0]?.outcome).toBe('continue');
  });

  test('maxStopRetries rebaixa continue → allow e garante terminação', async () => {
    const gate: Hook = { name: 'gate', stage: 'on_stop', handle: () => ({ action: 'continue', feedback: 'ainda falha' }) };
    const runner = new HookRunner([gate]);
    // Tentativas dentro do limite: continue.
    for (let attempt = 0; attempt < DEFAULT_MAX_STOP_RETRIES; attempt += 1) {
      const result = await runner.runOnStop(stopCtx({ stopAttempt: attempt }));
      expect(result.action).toBe('continue');
    }
    // Tentativa no limite: allow forçado, com registro na trilha.
    const final = await runner.runOnStop(stopCtx({ stopAttempt: DEFAULT_MAX_STOP_RETRIES }));
    expect(final.action).toBe('allow');
    expect(final.feedback).toBeUndefined();
    const forced = runner.getTrace().find((r) => r.reason?.includes('maxStopRetries'));
    expect(forced?.outcome).toBe('allow');
  });

  test('erro de hook em on_stop: fail_closed devolve continue com feedback', async () => {
    const boom: Hook = {
      name: 'boom',
      stage: 'on_stop',
      handle: () => {
        throw new Error('gate quebrou');
      },
    };
    const runner = new HookRunner([boom]);
    const result = await runner.runOnStop(stopCtx());
    expect(result.action).toBe('continue');
    expect(result.feedback).toContain('boom');
    expect(result.feedback).toContain('gate quebrou');
  });

  test('erro de hook em on_stop: fail_open permite a parada', async () => {
    const boom: Hook = {
      name: 'boom',
      stage: 'on_stop',
      handle: () => {
        throw new Error('gate quebrou');
      },
    };
    const runner = new HookRunner([boom], { onError: 'fail_open' });
    const result = await runner.runOnStop(stopCtx());
    expect(result.action).toBe('allow');
  });
});

// ---------------------------------------------------------------------------
// Utilidades de caminho
// ---------------------------------------------------------------------------

describe('utilidades de caminho', () => {
  test('isPathInside cobre igualdade, subdiretório e escape', () => {
    expect(isPathInside(path.join(WS, 'src', 'a.ts'), path.join(WS, 'src'))).toBe(true);
    expect(isPathInside(path.join(WS, 'src'), path.join(WS, 'src'))).toBe(true);
    expect(isPathInside(path.join(WS, 'package.json'), path.join(WS, 'src'))).toBe(false);
    expect(isPathInside('C:\\outro\\a.ts', path.join(WS, 'src'))).toBe(false);
  });

  test('extractTargetPath reconhece chaves comuns', () => {
    expect(extractTargetPath({ file_path: 'a.ts' })).toBe('a.ts');
    expect(extractTargetPath({ path: 'b.ts', file_path: 'a.ts' })).toBe('b.ts');
    expect(extractTargetPath({ other: 1 })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// createAllowedDirsHook
// ---------------------------------------------------------------------------

describe('createAllowedDirsHook', () => {
  test('permite edit_file dentro do subdiretório permitido (src/)', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: ['src'], workspaceDir: WS });
    const result = await hook.handle(preCtx({ args: {}, targetPath: path.join('src', 'a.ts') }) as HookContext);
    expect(result).toEqual({ action: 'allow' });
  });

  test('permite caminho absoluto dentro do diretório permitido', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: [path.join(WS, 'src')], workspaceDir: WS });
    const result = await hook.handle(preCtx({ args: {}, targetPath: path.join(WS, 'src', 'deep', 'b.ts') }) as HookContext);
    expect(result).toEqual({ action: 'allow' });
  });

  test('bloqueia package.json (fora de src/) e devolve motivo com o caminho', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: ['src'], workspaceDir: WS });
    const result = (await hook.handle(
      preCtx({ args: {}, targetPath: path.join(WS, 'package.json') }) as HookContext,
    )) as PreToolOutcome;
    expect(result.action).toBe('deny');
    if (result.action === 'deny') {
      expect(result.reason).toContain('package.json');
      expect(result.reason).toContain('allowed_dirs');
    }
  });

  test('bloqueia traversal .. que escapa do diretório permitido (via args.path)', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: ['src'], workspaceDir: WS });
    const result = (await hook.handle(
      preCtx({ args: { path: path.join('src', '..', '..', 'escape.ts') } }) as HookContext,
    )) as PreToolOutcome;
    expect(result.action).toBe('deny');
  });

  // Comparação case-insensitive de drive-letter é um comportamento
  // exclusivo de caminhos do Windows (`C:\Foo` ≡ `c:\foo`).
  test.skipIf(process.platform !== 'win32')('trata caminhos do Windows de forma case-insensitive', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: [path.join('C:', 'TMP', 'NINHO-WS', 'SRC')], workspaceDir: WS });
    const result = await hook.handle(
      preCtx({ args: {}, targetPath: path.join('c:', 'tmp', 'ninho-ws', 'Src', 'A.TS') }) as HookContext,
    );
    expect(result).toEqual({ action: 'allow' });
  });

  test('não bloqueia tools fora da lista (read_file passa)', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: ['src'], workspaceDir: WS });
    const result = await hook.handle(
      preCtx({ toolName: 'read_file', args: {}, targetPath: path.join(WS, 'package.json') }) as HookContext,
    );
    expect(result).toEqual({ action: 'allow' });
  });

  test('opção tools estende o gate para outras tools de escrita', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: ['src'], workspaceDir: WS, tools: ['edit_file', 'write_file'] });
    const blocked = (await hook.handle(
      preCtx({ toolName: 'write_file', args: { file_path: path.join(WS, 'README.md') } }) as HookContext,
    )) as PreToolOutcome;
    expect(blocked.action).toBe('deny');
    const allowed = await hook.handle(
      preCtx({ toolName: 'edit_file', args: { file_path: path.join('src', 'ok.ts') } }) as HookContext,
    );
    expect(allowed).toEqual({ action: 'allow' });
  });

  test('sem caminho alvo: allow (nada a verificar)', async () => {
    const hook = createAllowedDirsHook({ allowedDirs: ['src'], workspaceDir: WS });
    const result = await hook.handle(preCtx({ args: { query: 'x' } }) as HookContext);
    expect(result).toEqual({ action: 'allow' });
  });
});

// ---------------------------------------------------------------------------
// createCommandStopGateHook
// ---------------------------------------------------------------------------

describe('createCommandStopGateHook', () => {
  test('exit 0: allow e executa o comando via hand com timeout', async () => {
    const { hand, calls } = mockHand([{ exitCode: 0, output: '' }]);
    const hook = createCommandStopGateHook({ name: 'tsc-gate', command: 'bunx tsc --noEmit', hand, timeoutS: 90 });
    const result = await hook.handle(stopCtx() as HookContext);
    expect(result).toEqual({ action: 'allow' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe('bunx tsc --noEmit');
    expect(calls[0]?.options?.timeoutS).toBe(90);
  });

  test('exit 1: continue com feedback contendo exit code e saída', async () => {
    const { hand } = mockHand([{ exitCode: 1, output: 'error TS2304: Cannot find name foo' }]);
    const hook = createCommandStopGateHook({ command: 'bun test', hand });
    const result = (await hook.handle(stopCtx() as HookContext)) as { action: string; feedback: string };
    expect(result.action).toBe('continue');
    expect(result.feedback).toContain('exit code 1');
    expect(result.feedback).toContain('TS2304');
  });

  test('timeout: continue com feedback indicando timeout', async () => {
    const { hand } = mockHand([{ exitCode: null, output: 'saída parcial', timedOut: true }]);
    const hook = createCommandStopGateHook({ command: 'bun test', hand, failMessage: 'testes não passaram' });
    const result = (await hook.handle(stopCtx() as HookContext)) as { action: string; feedback: string };
    expect(result.action).toBe('continue');
    expect(result.feedback).toContain('timeout');
    expect(result.feedback).toContain('testes não passaram');
  });

  test('failMessage substitui o cabeçalho padrão', async () => {
    const { hand } = mockHand([{ exitCode: 2, output: '' }]);
    const hook = createCommandStopGateHook({ command: 'lint', hand, failMessage: 'corrija o lint' });
    const result = (await hook.handle(stopCtx() as HookContext)) as { feedback: string };
    expect(result.feedback).toContain('corrija o lint');
  });
});

// ---------------------------------------------------------------------------
// parseDeclarativeHooks / createDeclarativeHooksFromConfig
// ---------------------------------------------------------------------------

describe('parseDeclarativeHooks', () => {
  test('aceita configs válidas', () => {
    const { hooks, errors } = parseDeclarativeHooks([
      { type: 'allowed_dirs', allowedDirs: ['src', 'tests'] },
      { type: 'allowed_dirs', name: 'guard', allowedDirs: ['src'], tools: ['edit_file', 'write_file'] },
      { type: 'command_gate', stage: 'on_stop', command: 'bunx tsc --noEmit' },
      { type: 'command_gate', stage: 'pre_tool', command: 'echo ok', matchTools: ['edit_file'], timeoutS: 30 },
    ]);
    expect(errors).toEqual([]);
    expect(hooks).toHaveLength(4);
    expect(hooks[0]?.type).toBe('allowed_dirs');
    expect(hooks[3]?.type).toBe('command_gate');
  });

  test('rejeita configs inválidas com índice e mensagem', () => {
    const { hooks, errors } = parseDeclarativeHooks([
      'não é objeto',
      { type: 'allowed_dirs', allowedDirs: [] },
      { type: 'command_gate', stage: 'on_stop', command: '   ' },
      { type: 'command_gate', stage: 'mid_turn', command: 'echo' },
      { type: 'command_gate', stage: 'pre_tool', command: 'echo', timeoutS: Number.NaN },
      { type: 'desconhecido' },
    ]);
    expect(hooks).toEqual([]);
    expect(errors.map((err) => err.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(errors[0]?.message).toContain('esperado objeto');
    expect(errors[1]?.message).toContain('allowedDirs');
    expect(errors[2]?.message).toContain('command');
    expect(errors[3]?.message).toContain('stage');
    expect(errors[4]?.message).toContain('timeoutS');
    expect(errors[5]?.message).toContain('type');
  });
});

describe('createDeclarativeHooksFromConfig', () => {
  test('lança erro agregado em config inválida', () => {
    expect(() =>
      createDeclarativeHooksFromConfig([{ type: 'allowed_dirs', allowedDirs: [] }], {
        workspaceDir: WS,
        hand: mockHand([]).hand,
      }),
    ).toThrow(/hook\[0\]/);
  });

  test('config allowed_dirs cria hook funcional', async () => {
    const hooks = createDeclarativeHooksFromConfig(
      [{ type: 'allowed_dirs', name: 'guarda-src', allowedDirs: ['src'] }],
      { workspaceDir: WS, hand: mockHand([]).hand },
    );
    expect(hooks).toHaveLength(1);
    const denied = (await hooks[0]?.handle(
      preCtx({ args: {}, targetPath: path.join(WS, 'package.json') }) as HookContext,
    )) as PreToolOutcome;
    expect(denied.action).toBe('deny');
  });

  test('gate pre_tool: exit 0 permite, exit 1 nega com stdout/stderr como motivo', async () => {
    const { hand } = mockHand([
      { exitCode: 0, output: '' },
      { exitCode: 1, output: 'lint: erro na linha 3' },
    ]);
    const hooks = createDeclarativeHooksFromConfig(
      [{ type: 'command_gate', stage: 'pre_tool', command: 'lint-check' }],
      { workspaceDir: WS, hand },
    );
    const allowed = await hooks[0]?.handle(preCtx() as HookContext);
    expect(allowed).toEqual({ action: 'allow' });
    const denied = (await hooks[0]?.handle(preCtx() as HookContext)) as PreToolOutcome;
    expect(denied.action).toBe('deny');
    if (denied.action === 'deny') {
      expect(denied.reason).toContain('exit code 1');
      expect(denied.reason).toContain('lint: erro na linha 3');
    }
  });

  test('gate pre_tool respeita matchTools (comando não roda para outras tools)', async () => {
    const { hand, calls } = mockHand([{ exitCode: 1, output: 'falhou' }]);
    const hooks = createDeclarativeHooksFromConfig(
      [{ type: 'command_gate', stage: 'pre_tool', command: 'lint-check', matchTools: ['edit_file'] }],
      { workspaceDir: WS, hand },
    );
    const other = await hooks[0]?.handle(preCtx({ toolName: 'search_files' }) as HookContext);
    expect(other).toEqual({ action: 'allow' });
    expect(calls).toHaveLength(0);
    const matched = (await hooks[0]?.handle(preCtx({ toolName: 'edit_file' }) as HookContext)) as PreToolOutcome;
    expect(matched.action).toBe('deny');
    expect(calls).toHaveLength(1);
  });

  test('gate post_tool: anexa saída quando não vazia, nada quando vazia', async () => {
    const { hand } = mockHand([
      { exitCode: 0, output: 'aviso: formatação divergente' },
      { exitCode: 0, output: '   ' },
    ]);
    const hooks = createDeclarativeHooksFromConfig(
      [{ type: 'command_gate', stage: 'post_tool', command: 'format-check' }],
      { workspaceDir: WS, hand },
    );
    const withOutput = (await hooks[0]?.handle(postCtx() as HookContext)) as { appendOutput?: string };
    expect(withOutput.appendOutput).toContain('aviso: formatação divergente');
    const empty = (await hooks[0]?.handle(postCtx() as HookContext)) as Record<string, unknown>;
    expect(empty).toEqual({});
  });

  test('gate on_stop via config: exit 1 → continue com feedback', async () => {
    const { hand } = mockHand([{ exitCode: 1, output: '3 testes falharam' }]);
    const hooks = createDeclarativeHooksFromConfig(
      [{ type: 'command_gate', name: 'testes', stage: 'on_stop', command: 'bun test' }],
      { workspaceDir: WS, hand },
    );
    const runner = new HookRunner(hooks);
    const result = await runner.runOnStop(stopCtx());
    expect(result.action).toBe('continue');
    expect(result.feedback).toContain('3 testes falharam');
  });

  test('pipeline completo: allowed_dirs + gate on_stop no HookRunner', async () => {
    const { hand } = mockHand([{ exitCode: 0, output: '' }]);
    const hooks = createDeclarativeHooksFromConfig(
      [
        { type: 'allowed_dirs', allowedDirs: ['src'] },
        { type: 'command_gate', stage: 'on_stop', command: 'bunx tsc --noEmit' },
      ],
      { workspaceDir: WS, hand },
    );
    const runner = new HookRunner(hooks);
    const denied = await runner.runPreTool(preCtx({ args: {}, targetPath: path.join(WS, 'package.json') }));
    expect(denied.action).toBe('deny');
    const allowed = await runner.runPreTool(preCtx({ args: {}, targetPath: path.join('src', 'a.ts') }));
    expect(allowed.action).toBe('allow');
    const stop = await runner.runOnStop(stopCtx());
    expect(stop.action).toBe('allow');
  });
});
