import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { clampTimeoutSeconds, offloadOutputIfNeeded } from '../../src/hands/interface.ts';

describe('offloadOutputIfNeeded', () => {
  test('saída pequena passa intacta, sem offload', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ninho-offload-'));
    try {
      const result = await offloadOutputIfNeeded({
        output: 'curto',
        maxOutputChars: 100,
        sessionDir: tmp,
        callId: 'call_1',
      });
      expect(result.output).toBe('curto');
      expect(result.truncated).toBe(false);
      expect('offloadedTo' in result).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('saída grande é gravada em disco e retorna head + tail + nota com o caminho', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ninho-offload-'));
    try {
      const lines: string[] = [];
      for (let i = 1; i <= 200; i++) lines.push(`linha-${i}-conteudo-aqui`);
      const output = lines.join('\n');

      const result = await offloadOutputIfNeeded({
        output,
        maxOutputChars: 1_000,
        sessionDir: tmp,
        callId: 'turn_7_call_a',
      });

      expect(result.truncated).toBe(true);
      expect(result.offloadedTo).toBeDefined();
      expect(result.offloadedTo!.startsWith(path.join(tmp, 'outputs'))).toBe(true);
      expect(result.output.length).toBeLessThanOrEqual(1_000);
      expect(result.output).toContain('linha-1-'); // head
      expect(result.output).toContain('linha-200-'); // tail
      expect(result.output).toContain(result.offloadedTo!); // nota com caminho
      expect(result.output).toContain('trecho omitido');

      const full = await readFile(result.offloadedTo!, 'utf8');
      expect(full).toBe(output); // saída bruta completa
      expect(full.split('\n').length).toBe(200);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('callId inseguro é sanitizado no nome do arquivo', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ninho-offload-'));
    try {
      const result = await offloadOutputIfNeeded({
        output: 'x'.repeat(5_000),
        maxOutputChars: 1_000,
        sessionDir: tmp,
        callId: '../../evil call\\id',
      });
      expect(result.offloadedTo).toBeDefined();
      expect(result.offloadedTo!.startsWith(path.join(tmp, 'outputs'))).toBe(true);
      // Formato do caminho varia por SO: drive-letter no Windows,
      // absoluto POSIX no Linux/macOS.
      if (process.platform === 'win32') {
        expect(result.offloadedTo).toMatch(/^[a-zA-Z]:\\[\w\\.-]+\.log$/);
      } else {
        expect(path.isAbsolute(result.offloadedTo!)).toBe(true);
        expect(result.offloadedTo!.endsWith('.log')).toBe(true);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('clampTimeoutSeconds', () => {
  test('mantém valores válidos', () => {
    expect(clampTimeoutSeconds(45)).toBe(45);
    expect(clampTimeoutSeconds(1)).toBe(1);
    expect(clampTimeoutSeconds(86_400)).toBe(86_400);
  });

  test('clamp de limites e padrão', () => {
    expect(clampTimeoutSeconds(0)).toBe(1);
    expect(clampTimeoutSeconds(-5)).toBe(1);
    expect(clampTimeoutSeconds(999_999)).toBe(86_400);
    expect(clampTimeoutSeconds(undefined)).toBe(120);
    expect(clampTimeoutSeconds(undefined, 30)).toBe(30);
    expect(clampTimeoutSeconds(Number.NaN, 60)).toBe(60);
  });
});
