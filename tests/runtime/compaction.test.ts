import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  compactTranscriptItems,
  loadObservationPack,
  readObservationPackFile,
  shouldAutoCompact,
  type ObservationPackRecord,
} from '../../src/runtime/compaction.ts';
import type { ResponseInputItem } from '../../src/types.ts';

function makeSessionDir(): string {
  return mkdtempSync(join(tmpdir(), 'ninho-obs-'));
}

function bigOutput(chars: number, tag: string): string {
  const line = `linha ${tag} com conteúdo suficiente para inflar o contexto `;
  let out = '';
  while (out.length < chars) out += `${line}\n`;
  return out.slice(0, chars);
}

interface Fixture {
  items: ResponseInputItem[];
  outputs: string[];
}

/** 2 mensagens + 3 pares (call/output) + reasoning_ref + reasoning bruto. */
function fixture(): Fixture {
  const outputs = [bigOutput(1_500, 'a'), bigOutput(2_000, 'b'), bigOutput(800, 'c')];
  const items: ResponseInputItem[] = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'rode as análises' }] },
    { type: 'function_call', call_id: 'call-1', name: 'shell', arguments: '{"command":"a"}' },
    { type: 'function_call_output', call_id: 'call-1', output: outputs[0] as string },
    { type: 'function_call', call_id: 'call-2', name: 'shell', arguments: '{"command":"b"}' },
    { type: 'function_call_output', call_id: 'call-2', output: outputs[1] as string },
    { type: 'function_call', call_id: 'call-3', name: 'shell', arguments: '{"command":"c"}' },
    { type: 'function_call_output', call_id: 'call-3', output: outputs[2] as string },
    {
      type: 'reasoning_ref',
      id: 'rs-1',
      summary: 'resumo legível do raciocínio',
    },
    {
      type: 'reasoning',
      id: 'rs-raw-1',
      encrypted_content: 'BLOB-CIFRADO-OPACO',
      summary: [],
      content: [],
    } as unknown as ResponseInputItem,
  ];
  return { items, outputs };
}

describe('compactTranscriptItems', () => {
  test('mantém os últimos N outputs intactos e arquiva os antigos', () => {
    const sessionDir = makeSessionDir();
    try {
      const { items, outputs } = fixture();
      const result = compactTranscriptItems({ items, sessionDir, keepRecentOutputs: 1 });

      // Os 2 outputs antigos (call-1, call-2) são compactados; call-3 fica intacto.
      expect(result.compactedCount).toBe(2);
      const last = result.items[result.items.length - 3] as ResponseInputItem;
      expect(last.type).toBe('function_call_output');
      expect((last as { output: string }).output).toBe(outputs[2] as string);

      // Ponteiros no lugar dos outputs antigos, sem remover nenhum item.
      expect(result.items).toHaveLength(items.length);
      const pointer1 = (result.items[2] as { output: string }).output;
      const pointer2 = (result.items[4] as { output: string }).output;
      expect(pointer1).toMatch(/^\[ObservationPack obs-[0-9a-f]{16} \| \d+ linhas, 1500 chars \| salvo em .+ \| prévia: .+ \| use read_file para recuperar o conteúdo completo\]$/);
      expect(pointer2).toContain('2000 chars');
      // O ponteiro é muito menor que o original (só a prévia aparece).
      expect(pointer1.length).toBeLessThan(600);
      expect(pointer1).not.toContain(outputs[0] as string);

      // Arquivos gravados em <sessionDir>/observations/.
      expect(existsSync(join(sessionDir, 'observations'))).toBe(true);
      const packId = /ObservationPack (obs-[0-9a-f]{16})/.exec(pointer1)?.[1];
      expect(packId).toBeDefined();
      expect(existsSync(join(sessionDir, 'observations', `${packId as string}.json`))).toBe(true);

      // savedChars = redução líquida (original − ponteiro).
      expect(result.savedChars).toBe(1_500 + 2_000 - pointer1.length - pointer2.length);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  test('preserva reasoning/reasoning_ref e todos os pares call_id intactos', () => {
    const sessionDir = makeSessionDir();
    try {
      const { items } = fixture();
      const result = compactTranscriptItems({ items, sessionDir, keepRecentOutputs: 0 });

      // reasoning_ref e reasoning são A MESMA referência (intocados).
      expect(result.items[7]).toBe(items[7]);
      expect(result.items[8]).toBe(items[8]);
      expect(JSON.stringify(result.items[8])).toContain('BLOB-CIFRADO-OPACO');
      const rawReasoning = result.items[8] as unknown as { summary: unknown[]; content: unknown[] };
      expect(rawReasoning.summary).toEqual([]);
      expect(rawReasoning.content).toEqual([]);

      // Cada function_call continua seguido de um function_call_output com o
      // MESMO call_id — nenhum par removido.
      const calls = result.items.filter((i) => i.type === 'function_call');
      const outs = result.items.filter((i) => i.type === 'function_call_output');
      expect(calls).toHaveLength(3);
      expect(outs).toHaveLength(3);
      for (const call of calls) {
        const callId = (call as { call_id: string }).call_id;
        const pair = result.items.find(
          (i) => i.type === 'function_call_output' && (i as { call_id: string }).call_id === callId,
        );
        expect(pair).toBeDefined();
      }
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  test('recupera o conteúdo original verbatim via loadObservationPack/readObservationPackFile', () => {
    const sessionDir = makeSessionDir();
    try {
      const { items, outputs } = fixture();
      const result = compactTranscriptItems({ items, sessionDir, keepRecentOutputs: 0 });
      // call-1 (1500) e call-2 (2000) >= minChars; call-3 (800) fica intacto.
      expect(result.compactedCount).toBe(2);

      const pointer = (result.items[2] as { output: string }).output;
      const packId = /ObservationPack (obs-[0-9a-f]{16})/.exec(pointer)?.[1] as string;

      const pack: ObservationPackRecord = loadObservationPack(sessionDir, packId);
      expect(pack.output).toBe(outputs[0] as string);
      expect(pack.originalChars).toBe(1_500);
      expect(pack.callId).toBe('call-1');

      const fromFile = readObservationPackFile(join(sessionDir, 'observations', `${packId}.json`));
      expect(fromFile.output).toBe(outputs[0] as string);

      // O arquivo em disco é JSON legível com os campos esperados.
      const raw = JSON.parse(readFileSync(join(sessionDir, 'observations', `${packId}.json`), 'utf8')) as Record<string, unknown>;
      expect(Object.keys(raw).sort()).toEqual(
        ['callId', 'createdAt', 'id', 'originalChars', 'originalLines', 'output', 'preview'].sort(),
      );
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  test('é idempotente: rodar duas vezes não re-compacta ObservationPacks', () => {
    const sessionDir = makeSessionDir();
    try {
      const { items } = fixture();
      const first = compactTranscriptItems({ items, sessionDir, keepRecentOutputs: 1 });
      expect(first.compactedCount).toBe(2);

      const second = compactTranscriptItems({ items: first.items, sessionDir, keepRecentOutputs: 1 });
      expect(second.compactedCount).toBe(0);
      expect(second.savedChars).toBe(0);
      expect(second.items).toEqual(first.items);

      const third = compactTranscriptItems({ items: first.items, sessionDir, keepRecentOutputs: 0 });
      expect(third.compactedCount).toBe(0);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  test('respeita minCharsToCompact: outputs pequenos não são compactados', () => {
    const sessionDir = makeSessionDir();
    try {
      const items: ResponseInputItem[] = [
        { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'output curto' },
      ];
      const result = compactTranscriptItems({ items, sessionDir, keepRecentOutputs: 0 });
      expect(result.compactedCount).toBe(0);
      expect((result.items[1] as { output: string }).output).toBe('output curto');
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  test('dispara por maxTotalOutputChars mesmo abaixo de minCharsToCompact', () => {
    const sessionDir = makeSessionDir();
    try {
      const outputs = [bigOutput(800, '1'), bigOutput(800, '2'), bigOutput(800, '3'), bigOutput(800, '4'), bigOutput(800, '5')];
      const items: ResponseInputItem[] = outputs.flatMap((out, i) => [
        { type: 'function_call', call_id: `c${i + 1}`, name: 'shell', arguments: '{}' } as ResponseInputItem,
        { type: 'function_call_output', call_id: `c${i + 1}`, output: out } as ResponseInputItem,
      ]);
      // Total 4.000 > 3.000, mas nenhum output atinge minChars=5.000.
      const result = compactTranscriptItems({
        items,
        sessionDir,
        keepRecentOutputs: 0,
        minCharsToCompact: 5_000,
        maxTotalOutputChars: 3_000,
      });
      // Compacta do mais antigo até o total cair para <= 3.000: 2 packs.
      expect(result.compactedCount).toBe(2);
      expect((result.items[1] as { output: string }).output).toMatch(/^\[ObservationPack/);
      expect((result.items[3] as { output: string }).output).toMatch(/^\[ObservationPack/);
      expect((result.items[5] as { output: string }).output).toBe(outputs[2] as string);
      expect((result.items[9] as { output: string }).output).toBe(outputs[4] as string);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  test('packId é determinístico para o mesmo callId+conteúdo', () => {
    const dirA = makeSessionDir();
    const dirB = makeSessionDir();
    try {
      const items: ResponseInputItem[] = [
        { type: 'function_call', call_id: 'call-x', name: 'shell', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-x', output: bigOutput(1_500, 'det') },
      ];
      const a = compactTranscriptItems({ items, sessionDir: dirA, keepRecentOutputs: 0 });
      const b = compactTranscriptItems({ items, sessionDir: dirB, keepRecentOutputs: 0 });
      expect(a.packs[0]?.id).toBe(b.packs[0]?.id);
      expect(a.packs[0]?.preview.length).toBeGreaterThan(0);
      expect(a.packs[0]?.originalLines).toBe(b.packs[0]?.originalLines);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  test('loadObservationPack rejeita traversal e packs ausentes', () => {
    const sessionDir = makeSessionDir();
    try {
      expect(() => loadObservationPack(sessionDir, '../etc/passwd')).toThrow();
      expect(() => loadObservationPack(sessionDir, 'obs-0000000000000000')).toThrow(/não encontrado/);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

describe('shouldAutoCompact — gatilho por orçamento de contexto', () => {
  function itemsWithOutputs(lengths: number[]): ResponseInputItem[] {
    const items: ResponseInputItem[] = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'tarefa' }] },
    ];
    lengths.forEach((len, idx) => {
      items.push({ type: 'function_call', call_id: `c${idx}`, name: 'read_file', arguments: '{}' });
      items.push({ type: 'function_call_output', call_id: `c${idx}`, output: 'x'.repeat(len) });
    });
    return items;
  }

  test('NÃO dispara em tarefas normais (contexto abaixo do orçamento)', () => {
    const items = itemsWithOutputs([30_000, 5_000, 5_000, 5_000, 5_000]);
    expect(shouldAutoCompact({ items, lastContextTokens: 20_000, contextLimit: 1_000_000 })).toBe(false);
    expect(shouldAutoCompact({ items, lastContextTokens: 80_000, contextLimit: 256_000 })).toBe(false);
  });

  test('dispara quando lastContextTokens >= 120k (S5/S5-nano) e há lote mínimo (>= 24k chars)', () => {
    const items = itemsWithOutputs([30_000, 2_000, 2_000, 2_000, 2_000]);
    expect(shouldAutoCompact({ items, lastContextTokens: 120_000, contextLimit: 1_000_000 })).toBe(true);
    expect(shouldAutoCompact({ items, lastContextTokens: 120_000, contextLimit: 256_000 })).toBe(true);
  });

  test('respeita 60% da janela para modelos menores (128k → 76.8k)', () => {
    const items = itemsWithOutputs([30_000, 1_000, 1_000, 1_000, 1_000]);
    expect(shouldAutoCompact({ items, lastContextTokens: 70_000, contextLimit: 128_000 })).toBe(false);
    expect(shouldAutoCompact({ items, lastContextTokens: 77_000, contextLimit: 128_000 })).toBe(true);
  });

  test('NÃO quebra KV-cache para economizar poucos chars (< 24k elegíveis)', () => {
    const items = itemsWithOutputs([5_000, 1_000, 1_000, 1_000, 1_000]);
    expect(shouldAutoCompact({ items, lastContextTokens: 200_000, contextLimit: 1_000_000 })).toBe(false);
  });

  test('dispara pelo gatilho secundário de caracteres não compactados (>= 180k)', () => {
    const items = itemsWithOutputs([100_000, 90_000, 1_000, 1_000, 1_000, 1_000]);
    expect(shouldAutoCompact({ items, lastContextTokens: 10_000, contextLimit: 1_000_000 })).toBe(true);
  });
});
