// ---------------------------------------------------------------------------
// Hooks determinísticos (`runtime/hooks.ts`) — PLAN.md §5 Fase 3, entregável 2.
//
// Pipeline de 4 estágios (`pre_tool`, `post_tool`, `pre_turn`, `on_stop`) com:
// - execução em ordem de registro, sempre determinística;
// - `pre_tool` com curto-circuito no primeiro `deny` (o motivo vira a saída da
//   tool devolvida ao modelo);
// - `on_stop` com limite de retries (`maxStopRetries`) para garantir terminação;
// - trilha de auditoria (`HookExecutionRecord[]`) e tratamento de erro
//   configurável (`fail_closed` para `pre_tool`/`on_stop`, ou `fail_open`).
// ---------------------------------------------------------------------------

import path from 'node:path';

import { clampTimeoutSeconds } from '../hands/interface.ts';
import type { Hand } from '../types.ts';

// ---------------------------------------------------------------------------
// Contextos por estágio
// ---------------------------------------------------------------------------

export type HookStage = 'pre_tool' | 'post_tool' | 'pre_turn' | 'on_stop';

export interface PreToolContext {
  stage: 'pre_tool';
  sessionId: string;
  workspaceDir: string;
  turn: number;
  step: number;
  toolName: string;
  args: Record<string, unknown>;
  /** Caminho alvo da operação (opcional; inferido de `args` se ausente). */
  targetPath?: string | undefined;
}

export interface PostToolContext {
  stage: 'post_tool';
  sessionId: string;
  workspaceDir: string;
  turn: number;
  step: number;
  toolName: string;
  args: Record<string, unknown>;
  targetPath?: string | undefined;
  /** Saída combinada da execução da tool. */
  output: string;
  /** `false` quando a tool falhou (exit code ≠ 0, erro de spawn etc.). */
  ok: boolean;
  durationMs: number;
}

export interface PreTurnContext {
  stage: 'pre_turn';
  sessionId: string;
  workspaceDir: string;
  turn: number;
  step: number;
  model: string;
  profile: string;
  /** Número de itens de entrada prestes a serem enviados à API. */
  itemCount: number;
}

export interface OnStopContext {
  stage: 'on_stop';
  sessionId: string;
  workspaceDir: string;
  turn: number;
  step: number;
  /** Texto final (message de saída) que o loop está prestes a devolver. */
  finalText: string;
  /** Tentativa de parada atual (0-based). */
  stopAttempt: number;
  /** Máximo de vezes que um `continue` é aceito antes de forçar `allow`. */
  maxStopRetries: number;
}

export type HookContext = PreToolContext | PostToolContext | PreTurnContext | OnStopContext;

// ---------------------------------------------------------------------------
// Resultados por estágio
// ---------------------------------------------------------------------------

export type PreToolOutcome =
  | { action: 'allow'; updatedArgs?: Record<string, unknown>; note?: string }
  | { action: 'deny'; reason: string };

export interface PostToolOutcome {
  /** Texto anexado ao final da saída (ex.: avisos de lint/format). */
  appendOutput?: string | undefined;
  /** Substitui a saída inteira (sobrescreve `replaceOutput` anterior). */
  replaceOutput?: string | undefined;
}

export interface PreTurnOutcome {
  /** Mensagem determinística injetada antes da chamada à API. */
  injectMessage?: string | undefined;
  /** Sinaliza ao loop para disparar a compactação (ObservationPack). */
  compact?: boolean | undefined;
}

export type OnStopOutcome = { action: 'allow' } | { action: 'continue'; feedback: string };

export type HookOutcome = PreToolOutcome | PostToolOutcome | PreTurnOutcome | OnStopOutcome;

/** Resultado agregado do estágio `pre_tool`. */
export interface PreToolStageResult {
  action: 'allow' | 'deny';
  reason?: string | undefined;
  /** Args (originais + `updatedArgs` dos hooks) para a execução da tool. */
  args: Record<string, unknown>;
  notes: string[];
}

/** Resultado agregado do estágio `post_tool`. */
export interface PostToolStageResult {
  /** Saída final (após `replaceOutput` + appends, em ordem de registro). */
  output: string;
  appended: string[];
}

/** Resultado agregado do estágio `pre_turn`. */
export interface PreTurnStageResult {
  /** Mensagens a injetar, unidas por `\n` (ou `undefined` se nenhuma). */
  injectMessage?: string | undefined;
  compact: boolean;
}

/** Resultado agregado do estágio `on_stop`. */
export interface OnStopStageResult {
  action: 'allow' | 'continue';
  feedback?: string | undefined;
}

// ---------------------------------------------------------------------------
// Hooks e runner
// ---------------------------------------------------------------------------

export interface Hook {
  name: string;
  stage: HookStage;
  handle: (context: HookContext) => HookOutcome | Promise<HookOutcome>;
}

/** Conversão type-safe: o literal mantém o contexto tipado; o runner enxerga a união. */
export function defineHook<S extends HookStage>(
  hook: {
    name: string;
    stage: S;
    handle: (context: Extract<HookContext, { stage: S }>) => HookOutcome | Promise<HookOutcome>;
  },
): Hook {
  return hook as unknown as Hook;
}

/** Registro de auditoria de cada execução de hook. */
export interface HookExecutionRecord {
  hookName: string;
  stage: HookStage;
  durationMs: number;
  outcome: 'allow' | 'deny' | 'continue' | 'ok' | 'error';
  reason?: string | undefined;
  error?: string | undefined;
}

export type HookErrorMode = 'fail_closed' | 'fail_open';

export interface HookRunnerOptions {
  /**
   * `fail_closed` (padrão): erro em `pre_tool` vira `deny`; em `on_stop` vira
   * `continue` com feedback. `fail_open`: hook com falha é apenas registrado
   * e o pipeline segue.
   */
  onError?: HookErrorMode | undefined;
}

export const DEFAULT_MAX_STOP_RETRIES = 3;
const MAX_FEEDBACK_CHARS = 2_000;

/** Limita o `maxStopRetries` informado pelo loop ao intervalo `[0, 100]`. */
function clampStopRetries(maxStopRetries: number): number {
  if (!Number.isFinite(maxStopRetries)) return DEFAULT_MAX_STOP_RETRIES;
  return Math.min(100, Math.max(0, Math.floor(maxStopRetries)));
}

export class HookRunner {
  readonly #hooks: Hook[] = [];
  readonly #trace: HookExecutionRecord[] = [];
  readonly #onError: HookErrorMode;

  constructor(hooks: readonly Hook[] = [], options: HookRunnerOptions = {}) {
    this.#onError = options.onError ?? 'fail_closed';
    for (const hook of hooks) this.register(hook);
  }

  register(hook: Hook): void {
    this.#hooks.push(hook);
  }

  get size(): number {
    return this.#hooks.length;
  }

  /** Trilha de auditoria acumulada (cópia defensiva, ordem de execução). */
  getTrace(): readonly HookExecutionRecord[] {
    return [...this.#trace];
  }

  clearTrace(): void {
    this.#trace.length = 0;
  }

  #hooksFor(stage: HookStage): Hook[] {
    return this.#hooks.filter((hook) => hook.stage === stage);
  }

  async #invoke(hook: Hook, context: HookContext): Promise<{ outcome: HookOutcome | null; record: HookExecutionRecord }> {
    const start = Date.now();
    try {
      const outcome = await hook.handle(context);
      const durationMs = Date.now() - start;
      if (hook.stage === 'pre_tool' && 'action' in outcome && outcome.action === 'deny') {
        return {
          outcome,
          record: { hookName: hook.name, stage: hook.stage, durationMs, outcome: 'deny', reason: outcome.reason },
        };
      }
      if (hook.stage === 'on_stop' && 'feedback' in outcome) {
        return {
          outcome,
          record: { hookName: hook.name, stage: hook.stage, durationMs, outcome: 'continue', reason: outcome.feedback },
        };
      }
      return { outcome, record: { hookName: hook.name, stage: hook.stage, durationMs, outcome: 'ok' } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        outcome: null,
        record: {
          hookName: hook.name,
          stage: hook.stage,
          durationMs: Date.now() - start,
          outcome: 'error',
          reason: message,
          error: message,
        },
      };
    }
  }

  /**
   * Roda os hooks `pre_tool` em ordem de registro. O primeiro `deny`
   * interrompe o pipeline; o motivo devolvido é usado como saída da tool
   * para o modelo. `updatedArgs` é mesclado e visível aos hooks seguintes.
   */
  async runPreTool(context: PreToolContext): Promise<PreToolStageResult> {
    const args: Record<string, unknown> = { ...context.args };
    const notes: string[] = [];
    for (const hook of this.#hooksFor('pre_tool')) {
      const ctx: PreToolContext = { ...context, args };
      const { outcome, record } = await this.#invoke(hook, ctx);
      this.#trace.push(record);
      if (outcome === null) {
        if (this.#onError === 'fail_closed') {
          return {
            action: 'deny',
            reason: `[ninho] hook '${hook.name}' falhou em pre_tool: ${record.error ?? 'erro desconhecido'}`,
            args,
            notes,
          };
        }
        continue;
      }
      if (!('action' in outcome)) continue; // outcome de outro estágio: ignora
      if (outcome.action === 'deny') {
        return { action: 'deny', reason: outcome.reason, args, notes };
      }
      if ('updatedArgs' in outcome && outcome.updatedArgs !== undefined) Object.assign(args, outcome.updatedArgs);
      if ('note' in outcome && outcome.note !== undefined) notes.push(outcome.note);
    }
    return { action: 'allow', args, notes };
  }

  /**
   * Roda os hooks `post_tool` em ordem: `replaceOutput` substitui a saída
   * corrente e `appendOutput` é anexado após a substituição.
   */
  async runPostTool(context: PostToolContext): Promise<PostToolStageResult> {
    let output = context.output;
    const appended: string[] = [];
    for (const hook of this.#hooksFor('post_tool')) {
      const { outcome, record } = await this.#invoke(hook, context);
      this.#trace.push(record);
      if (outcome === null || 'action' in outcome) continue; // outcome de outro estágio: ignora
      const post = outcome as PostToolOutcome;
      if (post.replaceOutput !== undefined) output = post.replaceOutput;
      if (post.appendOutput !== undefined) {
        appended.push(post.appendOutput);
        output = `${output}${post.appendOutput}`;
      }
    }
    return { output, appended };
  }

  /**
   * Roda os hooks `pre_turn` em ordem. Mensagens injetadas são unidas com
   * `\n`; `compact` é verdadeiro se qualquer hook sinalizar compactação.
   */
  async runPreTurn(context: PreTurnContext): Promise<PreTurnStageResult> {
    const messages: string[] = [];
    let compact = false;
    for (const hook of this.#hooksFor('pre_turn')) {
      const { outcome, record } = await this.#invoke(hook, context);
      this.#trace.push(record);
      if (outcome === null || 'action' in outcome) continue; // outcome de outro estágio: ignora
      const turn = outcome as PreTurnOutcome;
      if (turn.injectMessage !== undefined) messages.push(turn.injectMessage);
      if (turn.compact === true) compact = true;
    }
    return { injectMessage: messages.length > 0 ? messages.join('\n') : undefined, compact };
  }

  /**
   * Roda os hooks `on_stop` em ordem. O primeiro `continue` vence (com o
   * `feedback` injetado no loop). Quando `stopAttempt >= maxStopRetries`, um
   * `continue` é rebaixado para `allow` para garantir terminação do loop.
   */
  async runOnStop(context: OnStopContext): Promise<OnStopStageResult> {
    const maxStopRetries = clampStopRetries(context.maxStopRetries);
    for (const hook of this.#hooksFor('on_stop')) {
      const { outcome, record } = await this.#invoke(hook, context);
      this.#trace.push(record);
      if (outcome === null) {
        if (this.#onError === 'fail_closed') {
          return {
            action: 'continue',
            feedback: `[ninho] hook '${hook.name}' falhou em on_stop: ${record.error ?? 'erro desconhecido'}`,
          };
        }
        continue;
      }
      if (!('feedback' in outcome)) continue; // 'allow' (ou outcome de outro estágio)
      if (context.stopAttempt >= maxStopRetries) {
        this.#trace.push({
          hookName: hook.name,
          stage: 'on_stop',
          durationMs: 0,
          outcome: 'allow',
          reason: `maxStopRetries (${maxStopRetries}) esgotado; 'continue' rebaixado para 'allow'`,
        });
        return { action: 'allow' };
      }
      return { action: 'continue', feedback: outcome.feedback };
    }
    return { action: 'allow' };
  }
}

// ---------------------------------------------------------------------------
// Utilidades de caminho (Windows: comparação case-insensitive + `..` seguro)
// ---------------------------------------------------------------------------

/** Normaliza para comparação: resolve e minúsculas no Windows. */
function normalizeForCompare(candidate: string): string {
  const resolved = path.resolve(candidate);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** `true` se `target` é igual ou está dentro de `dir` (seguro contra `..`). */
export function isPathInside(target: string, dir: string): boolean {
  const rel = path.relative(normalizeForCompare(dir), normalizeForCompare(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolve `target` relativo contra `workspaceDir` (absoluto passam direto). */
export function resolveWorkspacePath(target: string, workspaceDir: string): string {
  return path.isAbsolute(target) ? path.resolve(target) : path.resolve(workspaceDir, target);
}

/** Chaves de args comuns que carregam o caminho alvo de uma tool. */
const TARGET_ARG_KEYS = ['path', 'file_path', 'filePath', 'file', 'target'] as const;

/** Extrai o caminho alvo dos args da tool (primeira chave conhecida com string). */
export function extractTargetPath(args: Record<string, unknown>): string | undefined {
  for (const key of TARGET_ARG_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Hook factory: allowed_dirs (bloqueia escrita fora dos diretórios permitidos)
// ---------------------------------------------------------------------------

const DEFAULT_WRITE_TOOLS = ['edit_file'] as const;

export interface AllowedDirsHookOptions {
  name?: string | undefined;
  allowedDirs: readonly string[];
  workspaceDir: string;
  /** Tools sujeitas ao gate (padrão: `edit_file`). */
  tools?: readonly string[] | undefined;
}

/**
 * Hook `pre_tool` que bloqueia tools de escrita com `targetPath` fora de
 * `allowedDirs`. Caminhos relativos são resolvidos contra o workspace;
 * comparação case-insensitive no Windows e `..` neutralizado via
 * `path.resolve` + `path.relative`.
 */
export function createAllowedDirsHook(options: AllowedDirsHookOptions): Hook {
  const tools = new Set((options.tools ?? DEFAULT_WRITE_TOOLS).map((tool) => tool.toLowerCase()));
  const allowedDirs = options.allowedDirs.map((dir) => resolveWorkspacePath(dir, options.workspaceDir));
  return defineHook({
    name: options.name ?? 'allowed_dirs',
    stage: 'pre_tool',
    handle(ctx) {
      const context = ctx as PreToolContext;
      if (!tools.has(context.toolName.toLowerCase())) return { action: 'allow' };
      const rawTarget = context.targetPath ?? extractTargetPath(context.args);
      if (rawTarget === undefined) return { action: 'allow' };
      const target = resolveWorkspacePath(rawTarget, context.workspaceDir);
      const allowed = allowedDirs.find((dir) => isPathInside(target, dir));
      if (allowed !== undefined) return { action: 'allow' };
      return {
        action: 'deny',
        reason:
          `[ninho] bloqueado por allowed_dirs: '${rawTarget}' resolve para '${target}', ` +
          `fora dos diretórios permitidos (${allowedDirs.join(', ')}).`,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Hook factory: command gate (verificação determinística via Hand)
// ---------------------------------------------------------------------------

/** Reduz a saída de um comando a um extrato seguro para feedback. */
function excerpt(text: string, maxChars: number = MAX_FEEDBACK_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}\n… [saída truncada]`;
}

export interface CommandGateHookOptions {
  name?: string | undefined;
  /** Comando determinístico de verificação (ex.: `bunx tsc --noEmit`). */
  command: string;
  hand: Hand;
  timeoutS?: number | undefined;
  cwd?: string | undefined;
  failMessage?: string | undefined;
}

/** Roda o comando de gate via `hand.execute` e devolve o resultado bruto. */
export async function runGateCommand(
  hand: Hand,
  command: string,
  timeoutS?: number | undefined,
  cwd?: string | undefined,
): Promise<{ ok: boolean; exitCode: number | null; timedOut: boolean; output: string }> {
  const result = await hand.execute(command, {
    timeoutS: clampTimeoutSeconds(timeoutS),
    ...(cwd !== undefined ? { cwd } : {}),
  });
  const ok = !result.timedOut && result.exitCode === 0;
  return { ok, exitCode: result.exitCode, timedOut: result.timedOut, output: result.output };
}

/**
 * Hook `on_stop`: roda um comando de verificação antes do loop encerrar.
 * Exit 0 → `allow`; exit ≠ 0 (ou timeout) → `continue` com feedback contendo
 * exit code e extrato da saída, forçando o agente a corrigir a falha.
 */
export function createCommandStopGateHook(options: CommandGateHookOptions): Hook {
  const name = options.name ?? 'command_gate';
  return defineHook({
    name,
    stage: 'on_stop',
    handle: async () => {
      const gate = await runGateCommand(options.hand, options.command, options.timeoutS, options.cwd);
      if (gate.ok) return { action: 'allow' };
      const detail = gate.timedOut ? `timeout` : `exit code ${gate.exitCode}`;
      const header =
        options.failMessage ?? `[ninho] gate '${name}' falhou (${detail}): ${options.command}`;
      return {
        action: 'continue',
        feedback: `${header}\n[exit ${gate.exitCode}${gate.timedOut ? ', timeout' : ''}]\n${excerpt(gate.output)}`,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Hooks declarativos (para `.ninho/config.json`)
// ---------------------------------------------------------------------------

export interface AllowedDirsDeclarativeConfig {
  type: 'allowed_dirs';
  name?: string | undefined;
  allowedDirs: string[];
  tools?: string[] | undefined;
}

export interface CommandGateDeclarativeConfig {
  type: 'command_gate';
  name?: string | undefined;
  stage: 'on_stop' | 'pre_tool' | 'post_tool';
  command: string;
  timeoutS?: number | undefined;
  /** Só aplica o gate a estas tools (pre_tool/post_tool). */
  matchTools?: string[] | undefined;
  failMessage?: string | undefined;
}

export type DeclarativeHookConfig = AllowedDirsDeclarativeConfig | CommandGateDeclarativeConfig;

export interface DeclarativeHookError {
  index: number;
  message: string;
}

const GATE_STAGES: readonly string[] = ['on_stop', 'pre_tool', 'post_tool'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Valida configs declarativas sem lançar: devolve as válidas e os erros por
 * índice (mensagens claras para o usuário do `config.json`).
 */
export function parseDeclarativeHooks(configHooks: readonly unknown[]): {
  hooks: DeclarativeHookConfig[];
  errors: DeclarativeHookError[];
} {
  const hooks: DeclarativeHookConfig[] = [];
  const errors: DeclarativeHookError[] = [];
  configHooks.forEach((entry, index) => {
    if (!isRecord(entry)) {
      errors.push({ index, message: `hook[${index}]: esperado objeto, recebido ${typeof entry}` });
      return;
    }
    const type = entry['type'];
    if (type === 'allowed_dirs') {
      const allowedDirs = entry['allowedDirs'];
      if (!isStringArray(allowedDirs) || allowedDirs.length === 0) {
        errors.push({ index, message: `hook[${index}] (allowed_dirs): 'allowedDirs' deve ser array de strings não vazio` });
        return;
      }
      const tools = entry['tools'];
      if (tools !== undefined && !isStringArray(tools)) {
        errors.push({ index, message: `hook[${index}] (allowed_dirs): 'tools' deve ser array de strings` });
        return;
      }
      const name = entry['name'];
      if (name !== undefined && typeof name !== 'string') {
        errors.push({ index, message: `hook[${index}] (allowed_dirs): 'name' deve ser string` });
        return;
      }
      hooks.push({
        type: 'allowed_dirs',
        ...(typeof name === 'string' ? { name } : {}),
        allowedDirs,
        ...(tools !== undefined ? { tools } : {}),
      });
      return;
    }
    if (type === 'command_gate') {
      const command = entry['command'];
      if (typeof command !== 'string' || command.trim().length === 0) {
        errors.push({ index, message: `hook[${index}] (command_gate): 'command' deve ser string não vazia` });
        return;
      }
      const stage = entry['stage'];
      if (typeof stage !== 'string' || !GATE_STAGES.includes(stage)) {
        errors.push({
          index,
          message: `hook[${index}] (command_gate): 'stage' deve ser um de ${GATE_STAGES.join(', ')}`,
        });
        return;
      }
      const timeoutS = entry['timeoutS'];
      if (timeoutS !== undefined && (typeof timeoutS !== 'number' || !Number.isFinite(timeoutS))) {
        errors.push({ index, message: `hook[${index}] (command_gate): 'timeoutS' deve ser número finito` });
        return;
      }
      const matchTools = entry['matchTools'];
      if (matchTools !== undefined && !isStringArray(matchTools)) {
        errors.push({ index, message: `hook[${index}] (command_gate): 'matchTools' deve ser array de strings` });
        return;
      }
      const failMessage = entry['failMessage'];
      if (failMessage !== undefined && typeof failMessage !== 'string') {
        errors.push({ index, message: `hook[${index}] (command_gate): 'failMessage' deve ser string` });
        return;
      }
      hooks.push({
        type: 'command_gate',
        stage: stage as CommandGateDeclarativeConfig['stage'],
        command,
        ...(typeof entry['name'] === 'string' ? { name: entry['name'] as string } : {}),
        ...(timeoutS !== undefined ? { timeoutS } : {}),
        ...(matchTools !== undefined ? { matchTools } : {}),
        ...(failMessage !== undefined ? { failMessage } : {}),
      });
      return;
    }
    errors.push({ index, message: `hook[${index}]: 'type' desconhecido '${String(type)}' (esperado 'allowed_dirs' ou 'command_gate')` });
  });
  return { hooks, errors };
}

export interface DeclarativeHooksOptions {
  workspaceDir: string;
  hand: Hand;
}

/**
 * Constrói hooks programáticos a partir de configs declarativas. Lança com
 * mensagem agregada se qualquer config for inválida (config de segurança não
 * pode ser silenciosamente ignorada).
 */
export function createDeclarativeHooksFromConfig(
  configHooks: readonly unknown[],
  options: DeclarativeHooksOptions,
): Hook[] {
  const { hooks, errors } = parseDeclarativeHooks(configHooks);
  if (errors.length > 0) {
    throw new Error(`config de hooks inválida:\n${errors.map((err) => `- ${err.message}`).join('\n')}`);
  }
  return hooks.map((config): Hook => {
    if (config.type === 'allowed_dirs') {
      return createAllowedDirsHook({
        ...(config.name !== undefined ? { name: config.name } : {}),
        allowedDirs: config.allowedDirs,
        workspaceDir: options.workspaceDir,
        ...(config.tools !== undefined ? { tools: config.tools } : {}),
      });
    }
    if (config.stage === 'on_stop') {
      return createCommandStopGateHook({
        ...(config.name !== undefined ? { name: config.name } : {}),
        command: config.command,
        hand: options.hand,
        ...(config.timeoutS !== undefined ? { timeoutS: config.timeoutS } : {}),
        ...(config.failMessage !== undefined ? { failMessage: config.failMessage } : {}),
      });
    }
    const gateName = config.name ?? `command_gate(${config.command})`;
    return defineHook({
      name: gateName,
      stage: config.stage,
      handle: async (raw) => {
        const context = raw as PreToolContext | PostToolContext;
        if (config.matchTools !== undefined && !config.matchTools.includes(context.toolName)) {
          return config.stage === 'pre_tool' ? { action: 'allow' } : {};
        }
        const gate = await runGateCommand(options.hand, config.command, config.timeoutS, options.workspaceDir);
        if (config.stage === 'pre_tool') {
          if (gate.ok) return { action: 'allow' };
          const detail = gate.timedOut ? 'timeout' : `exit code ${gate.exitCode}`;
          const header = config.failMessage ?? `[ninho] gate '${gateName}' bloqueou a tool (${detail}): ${config.command}`;
          return {
            action: 'deny',
            reason: `${header}\n[exit ${gate.exitCode}${gate.timedOut ? ', timeout' : ''}]\n${excerpt(gate.output)}`,
          };
        }
        // post_tool: anexa a saída do comando quando não vazia.
        const trimmed = gate.output.trim();
        return trimmed.length > 0 ? { appendOutput: `\n${trimmed}` } : {};
      },
    });
  });
}
