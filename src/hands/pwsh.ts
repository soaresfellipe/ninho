// ---------------------------------------------------------------------------
// Hand nativa do Windows: PowerShell 7 (pwsh) com UTF-8 forçado, captura
// combinada de stdout/stderr, timeout com kill de árvore (`taskkill /T /F`)
// e offload de saídas gigantes. Ver PLAN.md §3.5.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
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

const UTF8_PRELUDE =
  "try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {} " +
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
  '$OutputEncoding = [Console]::OutputEncoding; ' +
  "$ErrorActionPreference = 'Continue';";

export interface PwshHandOptions {
  workspaceDir: string;
  /** Diretório da sessão (`.ninho/sessions/<id>`) para offload de saídas. */
  sessionDir?: string | undefined;
  maxOutputChars?: number | undefined;
  defaultTimeoutS?: number | undefined;
}

/** Kill da árvore inteira no Windows: `taskkill /T /F /PID`, com fallback. */
async function killWindowsProcessTree(proc: ChildProcess): Promise<void> {
  const pid = proc.pid;
  if (pid === undefined) {
    try {
      proc.kill();
    } catch {
      // processo já saiu
    }
    return;
  }
  try {
    const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    // `once` rejeita em 'error' (ex.: taskkill ausente) — ignorado abaixo.
    await Promise.race([once(killer, 'exit'), new Promise((resolve) => setTimeout(resolve, 4_000))]);
    killer.removeAllListeners();
  } catch {
    // segue para o fallback direto
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // processo já saiu
    }
  }
}

export class PwshHand implements Hand {
  readonly name = 'pwsh';

  private readonly workspaceDir: string;
  private readonly sessionDir: string | undefined;
  private readonly maxOutputChars: number;
  private readonly defaultTimeoutS: number;

  constructor(options: PwshHandOptions) {
    this.workspaceDir = options.workspaceDir;
    this.sessionDir = options.sessionDir;
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.defaultTimeoutS = options.defaultTimeoutS ?? DEFAULT_TIMEOUT_S;
  }

  async execute(command: string, options?: HandExecuteOptions): Promise<HandExecuteResult> {
    const timeoutS = clampTimeoutSeconds(options?.timeoutS, this.defaultTimeoutS);
    const cwd = options?.cwd ?? this.workspaceDir;
    // Nunca expor MARITACA_API_KEY (nem outros segredos) ao shell arbitrário.
    const env = { ...sanitizeEnv(), ...(options?.env ?? {}) };
    const callId = `pwsh_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const script = `${UTF8_PRELUDE}\n${command}`;

    const run = await runCapturingProcess({
      file: 'pwsh',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      cwd,
      env,
      detached: false,
      timeoutS,
      signal: options?.signal,
      onOutput: options?.onOutput,
      killTree: killWindowsProcessTree,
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
