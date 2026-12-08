/**
 * Ninho — `transcript.json` editável pelo modelo (padrão Freehand) acoplado
 * ao `ReasoningVault`.
 *
 * O array canônico em memória (`ResponseInputItem[]`, com `encrypted_content`
 * reais) é o que vai para a API; o arquivo em disco é a PROJEÇÃO editável,
 * onde cada `reasoning` cifrado vira `reasoning_ref` (o blob vive só no
 * cofre). `syncBeforeTurn()` decide:
 *
 * - arquivo intacto (hash igual) → devolve o array canônico SEM tocar,
 *   preservando o prefixo exato do KV-cache;
 * - arquivo editado → valida schema + invariantes da Maritaca, reidrata os
 *   `reasoning_ref` sobreviventes (com `content: []`) e aceita remoções
 *   limpas de turnos antigos;
 * - JSON inválido ou invariante violada → rollback atômico para a última
 *   projeção válida + motivo claro para devolver ao modelo como feedback.
 */

import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  MessageItem,
  ResponseInputItem,
  ResponseOutputItem,
} from '../types.ts';
import { stableStringify } from '../provider/maritaca.ts';
import type { ReasoningVault } from '../provider/reasoning-vault.ts';

const TRANSCRIPT_FILENAME = 'transcript.json';

export interface TranscriptSyncResult {
  /** true quando o modelo editou o arquivo e a edição foi aceita. */
  edited: boolean;
  /** true quando a edição foi rejeitada e o arquivo foi revertido. */
  rolledBack: boolean;
  /** Motivo do rollback (feedback claro para o modelo). */
  error?: string | undefined;
  /** Array canônico válido (mesma referência no fast-path). */
  items: ResponseInputItem[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function atomicWriteFileSync(filePath: string, data: string): void {
  const tmpPath = join(dirname(filePath), `.${randomUUID()}.tmp`);
  writeFileSync(tmpPath, data, 'utf8');
  renameSync(tmpPath, filePath);
}

const MESSAGE_ROLES: ReadonlySet<string> = new Set(['user', 'assistant', 'system', 'developer']);

export class Transcript {
  private canonical: ResponseInputItem[] = [];
  /**
   * Itens acrescentados ao canônico APÓS a última projeção em disco (ex.: o
   * `function_call_output` do passo atual). Ficam fora do arquivo até a
   * próxima `writeProjection()` — assim uma edição do modelo durante a
   * execução de um comando NÃO é clobberada pela gravação do output, e é
   * mesclada (junto com o tail pendente) no próximo `syncBeforeTurn()`.
   */
  private pendingTail: ResponseInputItem[] = [];
  private lastWrittenHash: string | null = null;
  private readonly filePath: string;
  private readonly vault: ReasoningVault;

  constructor(sessionDir: string, vault: ReasoningVault) {
    this.filePath = join(sessionDir, TRANSCRIPT_FILENAME);
    this.vault = vault;
  }

  /** Caminho absoluto do transcript. */
  get path(): string {
    return this.filePath;
  }

  /** Array canônico atual (o que será enviado à API no próximo turno). */
  get items(): readonly ResponseInputItem[] {
    return this.canonical;
  }

  /** Define o array canônico (início de sessão ou retomada pós-crash). */
  setCanonical(items: readonly ResponseInputItem[]): void {
    this.canonical = [...items];
    this.pendingTail = [];
  }

  /**
   * Acrescenta itens ao canônico SEM gravar o arquivo (vão para o tail
   * pendente). Use para outputs de ferramentas gerados depois que o modelo
   * pode ter editado `transcript.json` — a mesclagem acontece em
   * `syncBeforeTurn()`.
   */
  appendItems(items: readonly ResponseInputItem[]): void {
    this.canonical.push(...items);
    this.pendingTail.push(...items);
  }

  /**
   * Grava a projeção editável do array canônico em disco (formatação
   * determinística, escrita atômica) e registra o hash escrito.
   */
  writeProjection(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const content = this.projectionContent();
    atomicWriteFileSync(this.filePath, content);
    this.lastWrittenHash = sha256(content);
    this.pendingTail = [];
  }

  /** Conteúdo determinístico da projeção (o que ficaria no arquivo). */
  private projectionContent(): string {
    const projected = this.canonical.map((item) => this.projectForFile(item));
    return `${JSON.stringify(projected, null, 2)}\n`;
  }

  /** Projeta um item canônico para a forma editável em disco. */
  private projectForFile(item: ResponseInputItem | ResponseOutputItem): unknown {
    if (isRecord(item) && item['type'] === 'reasoning') {
      return this.vault.projectItem(item);
    }
    return item;
  }

  /**
   * Sincroniza o transcript antes do turno seguinte (PLAN.md §3.2). Veja o
   * contrato completo no comentário do módulo.
   */
  syncBeforeTurn(): TranscriptSyncResult {
    if (!existsSync(this.filePath)) {
      return { edited: false, rolledBack: false, items: this.canonical };
    }

    const raw = readFileSync(this.filePath, 'utf8');
    const fileHash = sha256(raw);

    // Fast-path: arquivo idêntico à última projeção escrita. Não toca no
    // array canônico — o prefixo do KV-cache permanece byte-idêntico.
    if (this.lastWrittenHash !== null && fileHash === this.lastWrittenHash) {
      return { edited: false, rolledBack: false, items: this.canonical };
    }

    // Retomada pós-crash (hash desconhecido): se o conteúdo em disco é
    // exatamente a projeção do canônico atual, também é fast-path.
    if (this.lastWrittenHash === null && fileHash === sha256(this.projectionContent())) {
      this.lastWrittenHash = fileHash;
      return { edited: false, rolledBack: false, items: this.canonical };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return this.rollback(
        `transcript.json não é JSON válido: ${error instanceof Error ? error.message : String(error)}. ` +
          'Reverti para a última versão válida.',
      );
    }

    if (!Array.isArray(parsed)) {
      return this.rollback('transcript.json deve ser um array JSON de itens. Reverti para a última versão válida.');
    }

    try {
      // Call ids presentes no arquivo editado (para saber quais outputs
      // pendentes continuam fazendo sentido — o modelo pode ter removido
      // a chamada inteira durante a edição).
      const editedCallIds = new Set<string>();
      for (const rawItem of parsed) {
        if (isRecord(rawItem) && rawItem['type'] === 'function_call' && typeof rawItem['call_id'] === 'string') {
          editedCallIds.add(rawItem['call_id']);
        }
      }
      const survivingPending = this.pendingTail.filter((item) => {
        if ((item as { type?: string }).type !== 'function_call_output') return true;
        const callId = (item as { call_id?: string }).call_id;
        return callId === undefined || editedCallIds.has(callId);
      });

      // Validação e reidratação sobre o array MESCLADO (arquivo editado +
      // tail pendente do harness), garantindo pares call/output completos.
      const merged = this.validateAndRehydrate([...parsed, ...survivingPending]);
      this.canonical = merged;
      this.writeProjection();
      return { edited: true, rolledBack: false, items: this.canonical };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.rollback(reason);
    }
  }

  /** Reverte o arquivo para a projeção do array canônico intocado. */
  private rollback(error: string): TranscriptSyncResult {
    this.writeProjection();
    return { edited: false, rolledBack: true, error, items: this.canonical };
  }

  /**
   * Valida a edição do modelo e reidrata os itens. Regras:
   * 1. itens devem ser objetos com `type` conhecido;
   * 2. todo `reasoning_ref` deve existir no cofre (reidratado com
   *    `encrypted_content` real e `content: []`);
   * 3. blobs `encrypted_content` injetados/adulterados são rejeitados;
   * 4. `function_call` e `function_call_output` devem formar pares por
   *    `call_id` (sem call órfão e sem output órfão);
   * 5. remoção limpa de turnos antigos (pares completos + refs antigas) é
   *    aceita.
   */
  private validateAndRehydrate(parsed: readonly unknown[]): ResponseInputItem[] {
    const out: ResponseInputItem[] = [];
    const callIds = new Set<string>();
    const outputCallIds = new Set<string>();

    for (let index = 0; index < parsed.length; index++) {
      const rawItem = parsed[index];
      if (!isRecord(rawItem)) {
        throw new Error(`Item ${index} do transcript não é um objeto.`);
      }
      const type = rawItem['type'];

      if (type === 'message') {
        const role = rawItem['role'];
        if (typeof role !== 'string' || !MESSAGE_ROLES.has(role)) {
          throw new Error(`Item ${index}: mensagem com role inválido ${JSON.stringify(role)}.`);
        }
        if (!Array.isArray(rawItem['content'])) {
          throw new Error(`Item ${index}: mensagem sem array de content.`);
        }
        out.push(rawItem as unknown as MessageItem);
        continue;
      }

      if (type === 'function_call') {
        const callId = rawItem['call_id'];
        if (typeof callId !== 'string' || callId.length === 0) {
          throw new Error(`Item ${index}: function_call sem call_id válido.`);
        }
        if (typeof rawItem['name'] !== 'string' || typeof rawItem['arguments'] !== 'string') {
          throw new Error(`Item ${index}: function_call exige 'name' e 'arguments' em texto.`);
        }
        callIds.add(callId);
        out.push(rawItem as unknown as ResponseInputItem);
        continue;
      }

      if (type === 'function_call_output') {
        const callId = rawItem['call_id'];
        if (typeof callId !== 'string' || callId.length === 0) {
          throw new Error(`Item ${index}: function_call_output sem call_id válido.`);
        }
        if (typeof rawItem['output'] !== 'string') {
          throw new Error(`Item ${index}: function_call_output com 'output' não textual.`);
        }
        if (!callIds.has(callId)) {
          throw new Error(
            `Item ${index}: function_call_output órfão — nenhum function_call anterior com call_id ${JSON.stringify(callId)}.`,
          );
        }
        outputCallIds.add(callId);
        out.push(rawItem as unknown as ResponseInputItem);
        continue;
      }

      if (type === 'reasoning_ref') {
        const refId = rawItem['id'];
        if (typeof refId !== 'string' || refId.length === 0) {
          throw new Error(`Item ${index}: reasoning_ref sem id válido.`);
        }
        out.push(this.vault.rehydrateItem(rawItem as unknown as ResponseInputItem));
        continue;
      }

      if (type === 'reasoning') {
        // Raciocínio aberto (S5-nano) é editável e passa direto; cifrado
        // passa pela validação contra o cofre (blobs adulterados caem aqui).
        out.push(this.vault.rehydrateItem(rawItem as unknown as ResponseInputItem));
        continue;
      }

      if (type === 'unknown') {
        if (!('raw' in rawItem)) {
          throw new Error(`Item ${index}: item 'unknown' sem campo 'raw'.`);
        }
        out.push(rawItem as unknown as ResponseInputItem);
        continue;
      }

      throw new Error(
        `Item ${index}: tipo de item não suportado no transcript: ${JSON.stringify(type) ?? 'indefinido'}.`,
      );
    }

    // Todo function_call remanescente precisa do seu output.
    for (const callId of callIds) {
      if (!outputCallIds.has(callId)) {
        throw new Error(
          `function_call sem function_call_output correspondente (call_id ${JSON.stringify(callId)}).`,
        );
      }
    }

    return out;
  }

  /** Representação estável do array canônico (diagnóstico/hash externo). */
  canonicalJson(): string {
    return stableStringify(this.canonical);
  }
}
