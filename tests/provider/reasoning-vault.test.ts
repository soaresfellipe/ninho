import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReasoningVault } from '../../src/provider/reasoning-vault.ts';
import type { MessageItem, ReasoningOutputItem } from '../../src/types.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-vault-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function encryptedReasoning(id: string, blob: string, text: string): ReasoningOutputItem {
  return {
    type: 'reasoning',
    id,
    encrypted_content: blob,
    summary: [{ type: 'summary_text', text }],
    content: [],
  };
}

describe('ReasoningVault — projeção', () => {
  test('reasoning cifrado → guarda no cofre e projeta reasoning_ref', () => {
    const vault = new ReasoningVault(tempDir());
    const item = encryptedReasoning('rs_1', 'blob-1', 'Analisou o projeto e decidiu rodar testes.');

    const projected = vault.projectItem(item);

    expect(projected).toEqual({
      type: 'reasoning_ref',
      id: 'rs_1',
      summary: 'Analisou o projeto e decidiu rodar testes.',
    });
    expect(vault.has('rs_1')).toBe(true);
    expect(vault.getEncryptedContent('rs_1')).toBe('blob-1');
  });

  test('summary com múltiplas partes é concatenado', () => {
    const vault = new ReasoningVault(tempDir());
    const item: ReasoningOutputItem = {
      type: 'reasoning',
      id: 'rs_2',
      encrypted_content: 'blob-2',
      summary: [
        { type: 'summary_text', text: 'Linha 1.' },
        { type: 'summary_text', text: 'Linha 2.' },
      ],
      content: [],
    };
    const projected = vault.projectItem(item);
    expect((projected as { summary: string }).summary).toBe('Linha 1.\nLinha 2.');
  });

  test('reasoning aberto (S5-nano) passa direto, sem tocar no conteúdo', () => {
    const vault = new ReasoningVault(tempDir());
    const openReasoning = {
      type: 'reasoning',
      id: 'rs_nano',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'raciocínio aberto editável' }],
    } as unknown as ReasoningOutputItem;

    const projected = vault.projectItem(openReasoning);

    expect(projected).toEqual(openReasoning as unknown as typeof projected);
    expect(vault.size).toBe(0); // nada cifrado para guardar
  });

  test('itens não-reasoning passam direto', () => {
    const vault = new ReasoningVault(tempDir());
    const message: MessageItem = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'oi' }],
    };
    const projected = vault.projectItem(message);
    expect(projected).toEqual(message);
  });
});

describe('ReasoningVault — reidratação', () => {
  test('reasoning_ref → reasoning com encrypted_content real e content: []', () => {
    const vault = new ReasoningVault(tempDir());
    vault.projectItem(encryptedReasoning('rs_1', 'blob-1', 'pensou'));

    const restored = vault.rehydrateItem({ type: 'reasoning_ref', id: 'rs_1', summary: 'pensou' });

    const expected: ReasoningOutputItem = {
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'blob-1',
      // summary NÃO volta na entrada (quebra o cache de prefixo da Maritaca);
      // content DEVE ser [] para o S5.
      summary: [],
      content: [],
    };
    expect(restored).toEqual(expected as unknown as typeof restored);
  });

  test('id desconhecido lança erro descritivo', () => {
    const vault = new ReasoningVault(tempDir());
    expect(() =>
      vault.rehydrateItem({ type: 'reasoning_ref', id: 'rs_inexistente', summary: '' }),
    ).toThrow(/rs_inexistente/);
  });

  test('encrypted_content adulterado é rejeitado', () => {
    const vault = new ReasoningVault(tempDir());
    vault.projectItem(encryptedReasoning('rs_1', 'blob-1', 'pensou'));

    expect(() =>
      vault.rehydrateItem({
        type: 'reasoning',
        id: 'rs_1',
        encrypted_content: 'blob-adulterado',
        summary: [],
        content: [],
      } as never),
    ).toThrow(/adulterado/);
  });

  test('encrypted_content de outra sessão (id inexistente) é rejeitado', () => {
    const vault = new ReasoningVault(tempDir());
    expect(() =>
      vault.rehydrateItem({
        type: 'reasoning',
        id: 'rs_externo',
        encrypted_content: 'blob-de-outra-conta',
        summary: [],
        content: [],
      } as never),
    ).toThrow(/injeado/);
  });
});

describe('ReasoningVault — persistência', () => {
  test('save → load restaura os blobs e reidrata corretamente', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    vault.projectItem(encryptedReasoning('rs_1', 'blob-1', 'primeiro'));
    vault.projectItem(encryptedReasoning('rs_2', 'blob-2', 'segundo'));
    vault.save();

    expect(existsSync(join(dir, 'reasoning_vault.json'))).toBe(true);

    const reloaded = new ReasoningVault(dir);
    reloaded.load();
    expect(reloaded.size).toBe(2);
    const restored = reloaded.rehydrateItem({ type: 'reasoning_ref', id: 'rs_2', summary: '' });
    expect((restored as { encrypted_content?: string }).encrypted_content).toBe('blob-2');
    expect((restored as { content?: unknown[] }).content).toEqual([]);
  });

  test('load em arquivo ausente é no-op', () => {
    const vault = new ReasoningVault(tempDir());
    expect(() => vault.load()).not.toThrow();
    expect(vault.size).toBe(0);
  });

  test('load em arquivo corrompido lança erro descritivo', () => {
    const dir = tempDir();
    const vault = new ReasoningVault(dir);
    vault.save();
    const path = join(dir, 'reasoning_vault.json');
    const original = readFileSync(path, 'utf8');
    // Corrompe gravando de forma síncrona simulando crash no meio da escrita.
    const corrupted = original.slice(0, Math.floor(original.length / 2));
    writeFileSync(path, corrupted, 'utf8');

    expect(() => vault.load()).toThrow(/corrompido/);
  });
});
