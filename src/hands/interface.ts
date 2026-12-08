// ---------------------------------------------------------------------------
// Contratos e utilidades compartilhadas dos executores nativos (`hands`).
// Ver PLAN.md §3.5: timeout 1..86400s, kill de árvore de processos e offload
// reversível de saídas gigantes para disco.
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Hand, HandExecuteOptions, HandExecuteResult } from '../types.ts';

export type { Hand, HandExecuteOptions, HandExecuteResult };

export const MIN_TIMEOUT_S = 1;
export const MAX_TIMEOUT_S = 86_400;
export const DEFAULT_TIMEOUT_S = 120;
/** Padrão alinhado com `NinhoConfig.maxOutputChars`. */
export const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

/**
 * Normaliza o timeout escolhido pelo modelo para o intervalo `[1, 86400]`
 * segundos, com padrão de 120s.
 */
export function clampTimeoutSeconds(timeoutS?: number, defaultTimeoutS: number = DEFAULT_TIMEOUT_S): number {
  const base = typeof timeoutS === 'number' && Number.isFinite(timeoutS) ? timeoutS : defaultTimeoutS;
  return Math.min(MAX_TIMEOUT_S, Math.max(MIN_TIMEOUT_S, Math.round(base)));
}

export interface OffloadOutputParams {
  output: string;
  maxOutputChars: number;
  sessionDir: string;
  callId: string;
}

export interface OffloadOutputResult {
  output: string;
  truncated: boolean;
  offloadedTo?: string | undefined;
}

/**
 * Se a saída couber em `maxOutputChars`, devolve intacta. Caso contrário,
 * grava a saída bruta completa em `<sessionDir>/outputs/<callId>.log` e
 * retorna um extrato (head + tail) com nota apontando o arquivo.
 */
export async function offloadOutputIfNeeded(params: OffloadOutputParams): Promise<OffloadOutputResult> {
  const { output, maxOutputChars, sessionDir, callId } = params;
  if (output.length <= maxOutputChars) {
    return { output, truncated: false };
  }

  const outputsDir = path.join(sessionDir, 'outputs');
  await mkdir(outputsDir, { recursive: true });
  const safeCallId = callId.replace(/[^\w.-]+/g, '_');
  const offloadedTo = path.join(outputsDir, `${safeCallId}.log`);
  await writeFile(offloadedTo, output, 'utf8');

  const totalLines = output.length === 0 ? 0 : output.split(/\r?\n/).length;
  const separator = '\n\u2026 [trecho omitido] \u2026\n';
  const note = `\n[ninho] sa\u00edda completa (${output.length} caracteres, ${totalLines} linhas) salva em: ${offloadedTo}\n`;
  const budget = Math.max(200, maxOutputChars - note.length - separator.length - 2);
  const headLen = Math.floor(budget * 0.6);
  const tailLen = Math.max(0, budget - headLen);
  const head = output.slice(0, headLen);
  const tail = tailLen > 0 ? output.slice(Math.max(0, output.length - tailLen)) : '';
  return { output: `${head}${separator}${tail}${note}`, truncated: true, offloadedTo };
}

// ---------------------------------------------------------------------------
// Runner compartilhado (spawn + captura combinada + timeout/abort + kill)
// ---------------------------------------------------------------------------

export interface ShellRunSpec {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** POSIX: cria grupo de processo próprio (para kill de árvore via pgid). */
  detached: boolean;
  timeoutS: number;
  signal?: AbortSignal | undefined;
  onOutput?: ((chunk: string) => void) | undefined;
  /** Encerra o processo e toda a sua árvore (específico por plataforma). */
  killTree: (proc: ChildProcess) => Promise<void> | void;
}

export interface ShellRunOutcome {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Roda o processo capturando stdout+stderr combinados (decodificados como
 * UTF-8, com streaming opcional), enforce de timeout/abort com kill de árvore.
 * Resolve sempre (nunca rejeita), mesmo em erro de spawn.
 */
export async function runCapturingProcess(spec: ShellRunSpec): Promise<ShellRunOutcome> {
  const start = Date.now();
  if (spec.signal?.aborted) {
    return { exitCode: null, output: '', timedOut: true, durationMs: 0 };
  }

  const pieces: string[] = [];
  const push = (chunk: string): void => {
    if (chunk.length === 0) return;
    pieces.push(chunk);
    spec.onOutput?.(chunk);
  };
  const stdoutDecoder = new TextDecoder('utf-8');
  const stderrDecoder = new TextDecoder('utf-8');

  const spawnOptions: SpawnOptions = {
    cwd: spec.cwd,
    env: spec.env,
    detached: spec.detached,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  const proc = spawn(spec.file, spec.args, spawnOptions);

  let timedOut = false;
  let killed = false;
  let settled = false;

  const killTree = async (): Promise<void> => {
    if (killed) return;
    killed = true;
    await spec.killTree(proc);
  };

  const onAbort = (): void => {
    timedOut = true;
    void killTree();
  };
  spec.signal?.addEventListener('abort', onAbort, { once: true });

  proc.stdout?.on('data', (chunk: Buffer) => push(stdoutDecoder.decode(chunk, { stream: true })));
  proc.stderr?.on('data', (chunk: Buffer) => push(stderrDecoder.decode(chunk, { stream: true })));
  proc.stdout?.on('end', () => push(stdoutDecoder.decode()));
  proc.stderr?.on('end', () => push(stderrDecoder.decode()));

  const timer = setTimeout(() => {
    timedOut = true;
    void killTree();
  }, spec.timeoutS * 1000);

  const outcome = await new Promise<ShellRunOutcome>((resolve) => {
    const finish = (result: ShellRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    proc.on('error', (err: Error) => {
      push(`\n[ninho] erro ao iniciar o processo: ${err.message}\n`);
      finish({ exitCode: null, output: pieces.join(''), timedOut, durationMs: Date.now() - start });
    });
    proc.on('close', (code: number | null) => {
      push(stdoutDecoder.decode());
      push(stderrDecoder.decode());
      finish({ exitCode: code, output: pieces.join(''), timedOut, durationMs: Date.now() - start });
    });
  });
  return outcome;
}
