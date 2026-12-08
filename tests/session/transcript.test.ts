import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReasoningVault } from '../../src/provider/reasoning-vault.ts';
import { Transcript } from '../../src/session/transcript.ts';
import type {
  FunctionCallItem,
  FunctionCallOutputItem,
  MessageItem,
  ReasoningOutputItem,
  ResponseInputItem,
} from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-transcript-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function msg(text: string): MessageItem {
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
}

function encryptedReasoning(id: string, blob: string, text: string): ReasoningOutputItem {
  return {
    type: 'reasoning',
    id,
    encrypted_content: blob,
    summary: [{ type: 'summary_text', text }],
    content: [],
  };
}

function call(callId: string): FunctionCallItem {
  return { type: 'function_call', call_id: callId, name: 'shell', arguments: '{"command":"bun test"}' };
}

function callOutput(callId: string): FunctionCallOutputItem {
  return { type: 'function_call_output', call_id: callId, output: 'ok' };
}

/** Turno 1: msg + reasoning + call + output; Turno 2: msg + reasoning. */
function canonicalTwoTurns(): ResponseInputItem[] {
  return [
    msg('turno 1'),
    encryptedReasoning('rs_1', 'blob-1', 'pensou no turno 1') as unknown as ResponseInputItem,
    call('c1'),
    callOutput('c1'),
    msg('turno 2'),
    encryptedReasoning('rs_2', 'blob-2', 'pensou no turno 2') as unknown as ResponseInputItem,
  ];
}

function readProjection(transcript: Transcript): string {
  return readFileSync(transcript.path, 'utf8');
}

describe('Transcript — fast-path (arquivo intacto)', () => {
  test('hash igual → sem edição, mesma referência de array e itens', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();

    const before = transcript.items;
    const result = transcript.syncBeforeTurn();

    expect(result.edited).toBe(false);
    expect(result.rolledBack).toBe(false);
    expect(result.error).toBeUndefined();
    // Mesma referência: prefixo do KV-cache preservado byte a byte.
    expect(result.items === before).toBe(true);
    expect(result.items[3] === before[3]).toBe(true);
  });

  test('retomada pós-crash (hash desconhecido) com arquivo igual à projeção → fast-path', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();

    // Novo Transcript (hash zerado) sobre o mesmo diretório:
    const resumed = new Transcript(dir, vault);
    resumed.setCanonical(canonicalTwoTurns());
    const result = resumed.syncBeforeTurn();

    expect(result.edited).toBe(false);
    expect(result.rolledBack).toBe(false);
  });

  test('arquivo ausente → no-op', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    const result = transcript.syncBeforeTurn();
    expect(result.edited).toBe(false);
    expect(result.rolledBack).toBe(false);
    expect(result.items).toEqual([]);
  });
});

describe('Transcript — edição válida pelo modelo', () => {
  test('remoção limpa de turno antigo mantém reasoning_ref posterior reidratado', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();

    // Modelo edita: remove o turno 1 inteiro (msg + reasoning_ref + call + output).
    const projected = JSON.parse(readProjection(transcript)) as unknown[];
    const edited = projected.slice(4);
    expect(edited).toHaveLength(2); // msg turno 2 + reasoning_ref rs_2
    writeFileSync(transcript.path, JSON.stringify(edited, null, 2) + '\n', 'utf8');

    const result = transcript.syncBeforeTurn();

    expect(result.edited).toBe(true);
    expect(result.rolledBack).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.type).toBe('message');
    // reasoning_ref reidratado com blob real e content: []:
    expect(String(result.items[1]?.type)).toBe('reasoning');
    expect((result.items[1] as { encrypted_content?: string }).encrypted_content).toBe('blob-2');
    expect((result.items[1] as { content?: unknown[] }).content).toEqual([]);
    // Arquivo regravado na forma projetada (sem blobs em disco):
    const onDisk = JSON.parse(readProjection(transcript)) as Array<{ type: string }>;
    expect(onDisk.map((item) => item.type)).toEqual(['message', 'reasoning_ref']);
    expect(readProjection(transcript)).not.toContain('blob-2');
  });

  test('edição de texto de mensagem aberta é aceita', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    transcript.setCanonical([msg('original')]);
    transcript.writeProjection();

    writeFileSync(
      transcript.path,
      JSON.stringify([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'editado' }] }], null, 2) + '\n',
      'utf8',
    );

    const result = transcript.syncBeforeTurn();
    expect(result.edited).toBe(true);
    expect((result.items[0] as { content: Array<{ text: string }> }).content[0]?.text).toBe('editado');
  });

  test('raciocínio aberto (S5-nano) permanece editável no transcript', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    const openReasoning = {
      type: 'reasoning',
      id: 'rs_nano',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'pensamento aberto' }],
    } as unknown as ResponseInputItem;
    transcript.setCanonical([openReasoning, msg('pergunta')]);
    transcript.writeProjection();

    // O reasoning aberto aparece completo no arquivo (não vira ref):
    const projected = JSON.parse(readProjection(transcript)) as Array<{ type: string; id?: string }>;
    expect(projected[0]?.type).toBe('reasoning');
    expect(projected[0]?.id).toBe('rs_nano');

    // Modelo edita o texto do raciocínio aberto:
    const edited = JSON.parse(readProjection(transcript)) as Array<Record<string, unknown>>;
    (edited[0]?.['content'] as Array<{ text: string }>)[0]!.text = 'pensamento editado';
    writeFileSync(transcript.path, JSON.stringify(edited, null, 2) + '\n', 'utf8');

    const result = transcript.syncBeforeTurn();
    expect(result.edited).toBe(true);
    expect(
      (result.items[0] as { content: Array<{ text: string }> }).content[0]?.text,
    ).toBe('pensamento editado');
    expect(vault.size).toBe(0);
  });
});

describe('Transcript — rollback', () => {
  test('JSON inválido → rollback atômico + motivo claro', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();
    const projection = readProjection(transcript);
    const before = transcript.items;

    writeFileSync(transcript.path, '{"isto": não é json', 'utf8');
    const result = transcript.syncBeforeTurn();

    expect(result.edited).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('JSON válido');
    expect(result.items === before).toBe(true);
    // Arquivo revertido atomicamente para a última projeção válida:
    expect(readProjection(transcript)).toBe(projection);
  });

  test('não-array (objeto solto) → rollback', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    transcript.setCanonical([msg('oi')]);
    transcript.writeProjection();
    const projection = readProjection(transcript);

    writeFileSync(transcript.path, '{"type":"message"}', 'utf8');
    const result = transcript.syncBeforeTurn();

    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('array');
    expect(readProjection(transcript)).toBe(projection);
  });

  test('function_call sem output correspondente → rollback com call_id no erro', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    transcript.setCanonical([msg('oi'), call('c1'), callOutput('c1')]);
    transcript.writeProjection();
    const projection = readProjection(transcript);

    // Remove o function_call_output (índice 2):
    const edited = (JSON.parse(projection) as unknown[]).filter((_, index) => index !== 2);
    writeFileSync(transcript.path, JSON.stringify(edited, null, 2) + '\n', 'utf8');

    const result = transcript.syncBeforeTurn();

    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('c1');
    expect(readProjection(transcript)).toBe(projection);
  });

  test('function_call_output órfão (call removido) → rollback', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    transcript.setCanonical([msg('oi'), call('c1'), callOutput('c1')]);
    transcript.writeProjection();
    const projection = readProjection(transcript);

    // Remove o function_call (índice 1), mantendo o output:
    const edited = (JSON.parse(projection) as unknown[]).filter((_, index) => index !== 1);
    writeFileSync(transcript.path, JSON.stringify(edited, null, 2) + '\n', 'utf8');

    const result = transcript.syncBeforeTurn();

    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('órfão');
    expect(readProjection(transcript)).toBe(projection);
  });

  test('encrypted_content adulterado → rollback (protege contra 400 invalid_encrypted_content)', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();
    const projection = readProjection(transcript);

    // Modelo substitui o reasoning_ref rs_1 por um item reasoning com blob falso.
    const edited = (JSON.parse(projection) as unknown[]).map((item) =>
      (item as { id?: string }).id === 'rs_1'
        ? { type: 'reasoning', id: 'rs_1', encrypted_content: 'blob-falso', summary: [], content: [] }
        : item,
    );
    writeFileSync(transcript.path, JSON.stringify(edited, null, 2) + '\n', 'utf8');

    const result = transcript.syncBeforeTurn();

    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('adulterado');
    expect(readProjection(transcript)).toBe(projection);
  });

  test('encrypted_content injetado de outra sessão → rollback', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    transcript.setCanonical([msg('oi')]);
    transcript.writeProjection();

    const injected = [
      {
        type: 'reasoning',
        id: 'rs_externo',
        encrypted_content: 'blob-de-outra-conta',
        summary: [],
        content: [],
      },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'oi' }] },
    ];
    writeFileSync(transcript.path, JSON.stringify(injected, null, 2) + '\n', 'utf8');

    const result = transcript.syncBeforeTurn();

    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('injeado');
  });

  test('reasoning_ref com id desconhecido do cofre → rollback', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    const transcript = new Transcript(dir, vault);
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();
    const projection = readProjection(transcript);

    const edited = (JSON.parse(projection) as unknown[]).map((item) =>
      (item as { id?: string }).id === 'rs_1' ? { type: 'reasoning_ref', id: 'rs_apagado', summary: '' } : item,
    );
    writeFileSync(transcript.path, JSON.stringify(edited, null, 2) + '\n', 'utf8');

    const result = transcript.syncBeforeTurn();

    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('rs_apagado');
    expect(readProjection(transcript)).toBe(projection);
  });

  test('tipo de item desconhecido → rollback', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    transcript.setCanonical([msg('oi')]);
    transcript.writeProjection();

    writeFileSync(
      transcript.path,
      JSON.stringify([{ type: 'hacker_item', payload: 'x' }, ...JSON.parse(readProjection(transcript)) as unknown[]], null, 2) + '\n',
      'utf8',
    );

    const result = transcript.syncBeforeTurn();
    expect(result.rolledBack).toBe(true);
    expect(result.error).toContain('hacker_item');
  });
});

describe('Transcript — projeção', () => {
  test('writeProjection é determinístico (mesmo conteúdo a cada gravação)', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();
    const first = readProjection(transcript);
    transcript.writeProjection();
    expect(readProjection(transcript)).toBe(first);
  });

  test('blobs cifrados nunca aparecem no transcript em disco', () => {
    const dir = tempDir();
    const transcript = new Transcript(dir, new ReasoningVault(dir));
    transcript.setCanonical(canonicalTwoTurns());
    transcript.writeProjection();
    const onDisk = readProjection(transcript);
    expect(onDisk).not.toContain('blob-1');
    expect(onDisk).not.toContain('blob-2');
    expect(onDisk).toContain('"reasoning_ref"');
  });
});
