// ---------------------------------------------------------------------------
// Fábrica de hands locais: pwsh no Windows, bash em POSIX. Sem Docker.
// ---------------------------------------------------------------------------

import type { Hand } from '../types.ts';
import { BashHand, type BashHandOptions } from './bash.ts';
import { PwshHand, type PwshHandOptions } from './pwsh.ts';

export { BashHand, type BashHandOptions } from './bash.ts';
export { PwshHand, type PwshHandOptions } from './pwsh.ts';
export * from './interface.ts';

export type LocalHandOptions = PwshHandOptions & BashHandOptions;

/** Cria a hand nativa adequada à plataforma atual. */
export function createLocalHand(options: LocalHandOptions): Hand {
  return process.platform === 'win32' ? new PwshHand(options) : new BashHand(options);
}
