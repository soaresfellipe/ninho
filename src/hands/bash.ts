// ---------------------------------------------------------------------------
// Hand nativa POSIX: bash com login shell, UTF-8 forçado (LC_ALL/LANG), grupo
// de processos próprio e kill de árvore via `kill(-pgid, SIGKILL)` em
// timeout/abort. Ver PLAN.md §3.5.
// ---------------------------------------------------------------------------

import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { sanitizeEnv } from '../runtime/policy.ts';
import type { Hand, HandExecuteOptions, HandExecuteResult } from '../types.ts';
import {
  clampTimeoutSeconds,
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_TIMEOUT_S,
  offloadOutputIfNeeded,
  runCapturingProcess,
} from './interface.ts';

export interface BashHandOptions {
  workspaceDir: string;
  /** Diretório da sessão (`.ninho/sessions/<id>`) para offload de saídas. */
  sessionDir?: string | undefined;
  maxOutputChars?: number | undefined;
  defaultTimeoutS?: number | undefined;
}

/** Kill do grupo de processos inteiro (árvore) no POSIX. */
function killPosixProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (pid !== undefined) {
    try {
      // `detached: true` faz o pgid do grupo = pid do bash.
      process.kill(-pid, 'SIGKILL');
    } catch {
      // grupo já encerrado
    }
  }
  try {
    proc.kill('SIGKILL');
  } catch {
    // processo já saiu
  }
}

export class BashHand implements Hand {
  readonly name = 'bash';

  private readonly workspaceDir: string;
  private readonly sessionDir: string | undefined;
  private readonly maxOutputChars: number;
  private readonly defaultTimeoutS: number;

  constructor(options: BashHandOptions) {
    this.workspaceDir = options.workspaceDir;
    this.sessionDir = options.sessionDir;
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.defaultTimeoutS = options.defaultTimeoutS ?? DEFAULT_TIMEOUT_S;
  }

  async execute(command: string, options?: HandExecuteOptions): Promise<HandExecuteResult> {
    const timeoutS = clampTimeoutSeconds(options?.timeoutS, this.defaultTimeoutS);
    const cwd = options?.cwd ?? this.workspaceDir;
    // Nunca expor MARITACA_API_KEY (nem outros segredos) ao shell arbitrário.
    const env: Record<string, string> = {
      ...sanitizeEnv(),
      LC_ALL: 'C.UTF-8',
      LANG: 'C.UTF-8',
      ...(options?.env ?? {}),
    };
    const callId = `bash_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;

    const run = await runCapturingProcess({
      file: 'bash',
      args: ['-lc', command],
      cwd,
      env,
      detached: true,
      timeoutS,
      signal: options?.signal,
      onOutput: options?.onOutput,
      killTree: killPosixProcessTree,
    });

    const base: HandExecuteResult = {
      exitCode: run.exitCode,
      output: run.output,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
    };
    if (this.sessionDir === undefined) return base;

    const offloaded = await offloadOutputIfNeeded({
      output: run.output,
      maxOutputChars: this.maxOutputChars,
      sessionDir: this.sessionDir,
      callId,
    });
    return {
      exitCode: run.exitCode,
      output: offloaded.output,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      ...(offloaded.offloadedTo !== undefined ? { offloadedTo: offloaded.offloadedTo } : {}),
    };
  }

  async dispose(): Promise<void> {
    // Nenhum recurso persistente: cada comando é um processo isolado.
  }
}
