/**
 * Ninho — cofre de `encrypted_content` do raciocínio cifrado (S5/S5-br-sp).
 *
 * O blob `encrypted_content` é inviolável: alterá-lo (ou reutilizá-lo de
 * outra conta) retorna `400 invalid_encrypted_content`. O blob original vive
 * APENAS aqui (`reasoning_vault.json`); o `transcript.json` editável projeta
 * `reasoning_ref` sem o blob. Ao reenviar na entrada, `content` DEVE ser `[]`
 * para o S5 (texto nesse campo retorna `400 array_above_max_length`).
 *
 * Para o S5-nano o raciocínio é texto aberto (`reasoning_text`) e passa
 * direto, visível e editável no transcript.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  ReasoningOutputItem,
  ReasoningRefItem,
  ResponseInputItem,
  ResponseOutputItem,
} from '../types.ts';

const VAULT_FILENAME = 'reasoning_vault.json';

interface VaultFile {
  version: 1;
  items: Record<string, ReasoningOutputItem>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasEncryptedContent(item: Record<string, unknown>): boolean {
  return typeof item['encrypted_content'] === 'string' && item['encrypted_content'] !== '';
}

function summaryToText(summary: ReasoningOutputItem['summary']): string {
  if (!Array.isArray(summary)) return '';
  return summary
    .map((part) => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

/** Escrita atômica: arquivo temporário + rename (nunca deixa arquivo pela metade). */
function atomicWriteFileSync(filePath: string, data: string): void {
  const tmpPath = join(dirname(filePath), `.${randomUUID()}.tmp`);
  writeFileSync(tmpPath, data, 'utf8');
  renameSync(tmpPath, filePath);
}

export class ReasoningVault {
  private readonly filePath: string;
  private readonly items = new Map<string, ReasoningOutputItem>();

  constructor(sessionDir: string) {
    this.filePath = join(sessionDir, VAULT_FILENAME);
  }

  /** Quantidade de blobs cifrados guardados. */
  get size(): number {
    return this.items.size;
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** Blob cifrado original de um id (ou `undefined`). Nunca logar. */
  getEncryptedContent(id: string): string | undefined {
    return this.items.get(id)?.encrypted_content;
  }

  /** Carrega o cofre do disco (idempotente; vazio quando o arquivo não existe). */
  load(): void {
    this.items.clear();
    if (!existsSync(this.filePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      throw new Error(
        `reasoning_vault.json corrompido (JSON inválido): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed) || parsed['version'] !== 1 || !isRecord(parsed['items'])) {
      throw new Error('reasoning_vault.json inválido: esperado {"version":1,"items":{...}}.');
    }
    for (const [id, raw] of Object.entries(parsed['items'])) {
      if (isRecord(raw) && raw['type'] === 'reasoning' && typeof raw['encrypted_content'] === 'string') {
        this.items.set(id, raw as unknown as ReasoningOutputItem);
      }
    }
  }

  /** Persiste o cofre atomicamente em `reasoning_vault.json`. */
  save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const file: VaultFile = { version: 1, items: Object.fromEntries(this.items) };
    atomicWriteFileSync(this.filePath, JSON.stringify(file, null, 2) + '\n');
  }

  /**
   * Projeta um item para dentro do transcript editável:
   * - `reasoning` cifrado → guarda o item completo no cofre e retorna
   *   `reasoning_ref` (sem o blob);
   * - `reasoning` aberto (S5-nano) → passa direto, editável;
   * - qualquer outro item → passa direto.
   */
  projectItem(item: ResponseOutputItem | ResponseInputItem): ResponseInputItem {
    if (isRecord(item) && item['type'] === 'reasoning') {
      const reasoning = item as unknown as ReasoningOutputItem;
      if (typeof reasoning.encrypted_content === 'string' && reasoning.encrypted_content.length > 0) {
        // Armazena o item integral (normalizado com `content: []`) no cofre.
        this.items.set(reasoning.id, { ...reasoning, content: [] });
        const ref: ReasoningRefItem = {
          type: 'reasoning_ref',
          id: reasoning.id,
          summary: summaryToText(reasoning.summary),
        };
        return ref;
      }
      // Raciocínio aberto (S5-nano): visível e editável no transcript.
      return item as unknown as ResponseInputItem;
    }
    return item as unknown as ResponseInputItem;
  }

  /**
   * Restaura um item do transcript para a forma aceita pela API:
   * - `reasoning_ref` → `reasoning` com o `encrypted_content` real do cofre e
   *   `content: []` (CRÍTICO para o S5);
   * - `reasoning` cifrado → valida o blob contra o cofre (detecta adulteração)
   *   e normaliza `content: []`;
   * - `reasoning` aberto ou qualquer outro item → passa direto.
   *
   * Lança erro descritivo quando o id é desconhecido ou o blob não bate.
   */
  rehydrateItem(item: ResponseOutputItem | ResponseInputItem): ResponseInputItem {
    if (isRecord(item) && item['type'] === 'reasoning_ref') {
      const ref = item as unknown as ReasoningRefItem;
      const stored = this.items.get(ref.id);
      if (stored === undefined) {
        throw new Error(
          `reasoning_ref desconhecido: o id ${JSON.stringify(ref.id)} não existe no cofre de raciocínio desta sessão.`,
        );
      }
      const blob = stored.encrypted_content;
      if (typeof blob !== 'string' || blob.length === 0) {
        throw new Error(`blob cifrado ausente no cofre para o id ${JSON.stringify(ref.id)}.`);
      }
      const restored: ReasoningOutputItem = {
        type: 'reasoning',
        id: stored.id,
        encrypted_content: blob,
        // Resumo NÃO volta na entrada: texto de summary no input quebra o
        // cache de prefixo da Maritaca (o resumo legível vive apenas no
        // reasoning_ref do transcript em disco).
        summary: [],
        content: [],
      };
      return restored as unknown as ResponseInputItem;
    }

    if (isRecord(item) && item['type'] === 'reasoning' && hasEncryptedContent(item)) {
      const reasoning = item as unknown as ReasoningOutputItem;
      const stored = this.items.get(reasoning.id);
      if (stored === undefined) {
        throw new Error(
          `encrypted_content injeado: o item de raciocínio ${JSON.stringify(reasoning.id)} não foi produzido nesta sessão (400 invalid_encrypted_content).`,
        );
      }
      if (stored.encrypted_content !== reasoning.encrypted_content) {
        throw new Error(
          `encrypted_content adulterado no item de raciocínio ${JSON.stringify(reasoning.id)} (400 invalid_encrypted_content).`,
        );
      }
      return { ...reasoning, content: [] } as unknown as ResponseInputItem;
    }

    return item as unknown as ResponseInputItem;
  }
}
