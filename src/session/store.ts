/**
 * Ninho — event log append-only em JSONL (`.ninho/sessions/<id>/events.jsonl`).
 *
 * Fonte de verdade à prova de crash: cada evento é uma linha JSON única
 * appended com `fs.appendFileSync`. O leitor é tolerante: uma linha final
 * truncada (crash no meio da escrita) é descartada com aviso, sem perder os
 * eventos anteriores.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionEvent } from '../types.ts';

const EVENTS_FILENAME = 'events.jsonl';

/** Evento sem timestamp obrigatório (preenchido automaticamente). */
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type SessionEventInput = DistributiveOmit<SessionEvent, 'at'> & { at?: string };

export interface ReadWarning {
  line: string;
  lineNumber: number;
  error: unknown;
}

export class SessionStore {
  private readonly filePath: string;

  constructor(sessionDir: string) {
    mkdirSync(sessionDir, { recursive: true });
    this.filePath = join(sessionDir, EVENTS_FILENAME);
  }

  /** Caminho absoluto do log de eventos. */
  get path(): string {
    return this.filePath;
  }

  /** Anexa um evento ao log (append-only; nunca reescreve linhas existentes). */
  appendEvent(event: SessionEventInput): SessionEvent {
    const full = { ...event, at: event.at ?? new Date().toISOString() } as SessionEvent;
    appendFileSync(this.filePath, JSON.stringify(full) + '\n', 'utf8');
    return full;
  }

  /**
   * Lê todos os eventos válidos do log. Linhas com JSON inválido (ex.: última
   * linha truncada por crash) são descartadas e reportadas via `onWarning`
   * — os eventos anteriores permanecem intactos.
   */
  readEvents(onWarning?: (warning: ReadWarning) => void): SessionEvent[] {
    if (!existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, 'utf8');
    const events: SessionEvent[] = [];
    const lines = raw.split('\n');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]?.trim() ?? '';
      if (line.length === 0) continue;
      try {
        events.push(JSON.parse(line) as SessionEvent);
      } catch (error) {
        onWarning?.({ line, lineNumber: index + 1, error });
      }
    }
    return events;
  }

  /** Lista os ids de sessão (diretórios com `events.jsonl`) em `sessionsRoot`. */
  static listSessions(sessionsRoot: string): string[] {
    if (!existsSync(sessionsRoot)) return [];
    return readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(sessionsRoot, entry.name, EVENTS_FILENAME)))
      .map((entry) => entry.name)
      .sort();
  }
}
