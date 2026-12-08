/**
 * Ninho — trilha de auditoria BR-SP (soberania/LGPD) e enforcement de modelo.
 *
 * A trilha registra APENAS metadados de soberania e cobrança: nunca loga
 * `MARITACA_API_KEY`, prompts, conteúdos de mensagens ou payloads sensíveis.
 * Formato: JSONL append-only em `<sessionDir>/audit-br-sp.jsonl`.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MaritacaModel, ServiceTier, TokenUsage } from '../types.ts';

/** Operação auditável (todas passam por chamadas à API Maritaca). */
export type BrSpOperation =
  | 'responses'
  | 'web_search'
  | 'data_ocean'
  | 'ocr'
  | 'image_generation';

export type BrSpAuditStatus = 'ok' | 'error' | 'fallback';

/** Entrada persistida na trilha — metadados apenas, sem payload. */
export interface BrSpAuditEntry {
  at: string;
  sessionId?: string;
  operation: BrSpOperation;
  requestedModel: string;
  effectiveModel: string;
  store: false;
  serviceTier: ServiceTier;
  brSpEnforced: true;
  endpoint: string;
  status: BrSpAuditStatus;
  usage?: TokenUsage;
  costBrl?: number;
  note?: string;
}

/** Campos fornecidos pelo chamador (`at`/`store`/`brSpEnforced` são fixos). */
export interface BrSpAuditInput {
  operation: BrSpOperation;
  requestedModel: string;
  effectiveModel: string;
  serviceTier: ServiceTier;
  endpoint: string;
  status: BrSpAuditStatus;
  usage?: TokenUsage | undefined;
  costBrl?: number | undefined;
  note?: string | undefined;
}

/**
 * Logger append-only de auditoria BR-SP. Cria `<sessionDir>` se necessário e
 * escreve uma linha JSONL por evento em `audit-br-sp.jsonl`.
 */
export class BrSpAuditLogger {
  /** Caminho completo do arquivo JSONL. */
  readonly filePath: string;
  private readonly sessionId: string | undefined;

  constructor(sessionDir: string, sessionId?: string) {
    mkdirSync(sessionDir, { recursive: true });
    this.filePath = join(sessionDir, 'audit-br-sp.jsonl');
    this.sessionId = sessionId;
  }

  /** Acrescenta uma entrada (append-only) e a retorna. */
  log(input: BrSpAuditInput): BrSpAuditEntry {
    const entry: BrSpAuditEntry = {
      at: new Date().toISOString(),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      operation: input.operation,
      requestedModel: input.requestedModel,
      effectiveModel: input.effectiveModel,
      store: false,
      serviceTier: input.serviceTier,
      brSpEnforced: true,
      endpoint: input.endpoint,
      status: input.status,
      ...(input.usage !== undefined ? { usage: input.usage } : {}),
      ...(input.costBrl !== undefined ? { costBrl: input.costBrl } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
    };
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }
}

/**
 * Garante o sufixo `-br-sp` para QUALQUER modelo (ex.: `S5` → `S5-br-sp`,
 * `sabia-4` → `sabia-4-br-sp`). Idempotente: nunca duplica o sufixo.
 */
export function enforceBrSpModel(model: MaritacaModel): string {
  const raw = String(model);
  if (raw.endsWith('-br-sp')) return raw;
  return `${raw}-br-sp`;
}
