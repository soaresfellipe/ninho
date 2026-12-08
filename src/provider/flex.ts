/**
 * Ninho — Flex Tier: retry com backoff exponencial + jitter e fallback
 * configurável para o tier `standard` (PLAN.md §2.2 item 6).
 *
 * `sleep` e `random` são injetáveis para testes unitários determinísticos
 * e rápidos (sem `setTimeout` real).
 */

import type { ServiceTier } from '../types.ts';

const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRIES = 4;

/** Evento emitido a cada tentativa adiada. */
export interface FlexRetryInfo {
  /** Número da tentativa que falhou (1-based). */
  attempt: number;
  delayMs: number;
  status?: number;
  reason: string;
}

/** Evento emitido quando o Flex esgota e cai para `standard`. */
export interface FlexFallbackInfo {
  reason: string;
  /** Tentativas feitas no tier `flex` (todas falharam). */
  attempts: number;
}

export interface FlexRetryOptions {
  /** Tier inicial. `standard` executa uma única vez, sem overhead de Flex. */
  serviceTier: ServiceTier;
  baseDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  /** Retentativas adicionais após a primeira falha (total = maxRetries + 1). */
  maxRetries?: number | undefined;
  /** Ao esgotar o Flex, cai uma única vez para `standard` (padrão true). */
  fallbackToStandard?: boolean | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
  onRetry?: ((info: FlexRetryInfo) => void) | undefined;
  onFallback?: ((info: FlexFallbackInfo) => void) | undefined;
}

export interface FlexRetryResult<T> {
  result: T;
  effectiveTier: ServiceTier;
  /** Total de chamadas de `fn` (inclui a tentativa de fallback, se houve). */
  attempts: number;
  fellBackToStandard: boolean;
}

/** Extrai o status HTTP de um erro (SDK `openai` expõe `.status`). */
function errorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

/**
 * Classifica um erro como retentável no Flex (`429`, `503`, `529`, timeout ou
 * saturação de fila). Retorna o motivo (`http_429`, `timeout`, `queue`) ou
 * `undefined` quando o erro NÃO é retentável (ex.: 400 de validação).
 */
export function flexFailureReason(error: unknown): string | undefined {
  const status = errorStatus(error);
  if (status === 429 || status === 503 || status === 529) return `http_${status}`;
  const message = error instanceof Error ? error.message : String(error);
  if (/timed? ?out|timeout/i.test(message)) return 'timeout';
  if (/queue|overloaded|capacity|saturation/i.test(message)) return 'queue';
  return undefined;
}

/** true quando o erro é do tipo que o Flex deve retentar. */
export function isFlexRetryableError(error: unknown): boolean {
  return flexFailureReason(error) !== undefined;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Executa `fn` com política Flex:
 * - `serviceTier === 'standard'`: uma única chamada direta.
 * - `serviceTier === 'flex'`: retenta `429`/`503`/`529`/timeout/fila com
 *   backoff exponencial + jitter (`min(maxDelayMs, baseDelayMs·2^(n-1))` ×
 *   fator `0.5 + 0.5·random()`); ao esgotar, cai UMA vez para `standard` se
 *   `fallbackToStandard` (padrão). Erros não retentáveis propagam na hora.
 */
export async function withFlexRetry<T>(
  fn: (tier: ServiceTier, attempt: number) => Promise<T>,
  options: FlexRetryOptions,
): Promise<FlexRetryResult<T>> {
  const tier = options.serviceTier;
  if (tier !== 'flex') {
    return { result: await fn(tier, 1), effectiveTier: tier, attempts: 1, fellBackToStandard: false };
  }

  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const fallbackToStandard = options.fallbackToStandard ?? true;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const result = await fn('flex', attempt);
      return { result, effectiveTier: 'flex', attempts: attempt, fellBackToStandard: false };
    } catch (error) {
      const reason = flexFailureReason(error);
      if (reason === undefined) throw error;
      lastError = error;
      if (attempt > maxRetries) break;
      const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.round(exponential * (0.5 + 0.5 * random()));
      const status = errorStatus(error);
      options.onRetry?.({
        attempt,
        delayMs,
        ...(status !== undefined ? { status } : {}),
        reason,
      });
      await sleep(delayMs);
    }
  }

  if (fallbackToStandard) {
    const reason = flexFailureReason(lastError) ?? 'unknown';
    options.onFallback?.({ reason, attempts: maxRetries + 1 });
    const result = await fn('standard', 1);
    return { result, effectiveTier: 'standard', attempts: maxRetries + 2, fellBackToStandard: true };
  }
  throw lastError;
}
