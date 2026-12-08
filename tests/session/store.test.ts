import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../../src/session/store.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-store-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SessionStore — append-only JSONL', () => {
  test('append + read roundtrip', () => {
    const dir = tempDir();
    const store = new SessionStore(dir);

    store.appendEvent({ type: 'session_start', id: 's1', workspaceDir: dir, model: 'S5', profile: 'freehand' });
    store.appendEvent({ type: 'turn_start', turn: 1 });
    store.appendEvent({ type: 'turn_end', turn: 1, telemetry: {} as never });

    const events = store.readEvents();
    expect(events).toHaveLength(3);
    expect(events[0]?.type).toBe('session_start');
    expect(events[1]?.type).toBe('turn_start');
    expect(events[2]?.type).toBe('turn_end');
    // Timestamps preenchidos automaticamente:
    expect(typeof events[0]?.at).toBe('string');
    // Arquivo existe no caminho esperado:
    expect(existsSync(store.path)).toBe(true);
    // Uma linha por evento (append-only):
    const raw = readFileSync(store.path, 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(3);
  });

  test('at fornecido explicitamente é preservado', () => {
    const store = new SessionStore(tempDir());
    const event = store.appendEvent({ type: 'turn_start', turn: 7, at: '2026-12-08T10:00:00.000Z' });
    expect(event.at).toBe('2026-12-08T10:00:00.000Z');
    expect(store.readEvents()[0]?.at).toBe('2026-12-08T10:00:00.000Z');
  });

  test('última linha truncada por crash é descartada com aviso, sem perder eventos anteriores', () => {
    const dir = tempDir();
    const store = new SessionStore(dir);
    store.appendEvent({ type: 'session_start', id: 's1', workspaceDir: dir, model: 'S5', profile: 'freehand' });
    store.appendEvent({ type: 'turn_start', turn: 1 });

    // Simula crash no meio da escrita do 3º evento:
    const raw = readFileSync(store.path, 'utf8');
    writeFileSync(store.path, raw + '{"type":"turn_star', 'utf8');

    const warnings: string[] = [];
    const events = store.readEvents((warning) => warnings.push(warning.line));

    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe('session_start');
    expect(events[1]?.type).toBe('turn_start');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('turn_star');
  });

  test('linha corrompida no meio do arquivo é pulada; linhas seguintes são mantidas', () => {
    const dir = tempDir();
    const store = new SessionStore(dir);
    store.appendEvent({ type: 'turn_start', turn: 1 });
    const raw = readFileSync(store.path, 'utf8');
    writeFileSync(store.path, raw + 'LIXO NÃO-JSON\n' + '{"type":"turn_start","turn":2,"at":"x"}\n', 'utf8');

    const warnings: string[] = [];
    const events = store.readEvents((warning) => warnings.push(warning.line));

    expect(events.map((event) => event.type)).toEqual(['turn_start', 'turn_start']);
    expect(events[1]?.at).toBe('x');
    expect(warnings).toHaveLength(1);
  });

  test('arquivo ausente → lista vazia sem erro', () => {
    const store = new SessionStore(tempDir());
    expect(store.readEvents()).toEqual([]);
  });
});

describe('SessionStore.listSessions', () => {
  test('lista apenas diretórios com events.jsonl, ordenados', () => {
    const root = tempDir();
    mkdirSync(join(root, 'sess-b'), { recursive: true });
    mkdirSync(join(root, 'sess-a'), { recursive: true });
    mkdirSync(join(root, 'vazio'));
    new SessionStore(join(root, 'sess-a')).appendEvent({ type: 'turn_start', turn: 1 });
    new SessionStore(join(root, 'sess-b')).appendEvent({ type: 'turn_start', turn: 1 });

    expect(SessionStore.listSessions(root)).toEqual(['sess-a', 'sess-b']);
  });

  test('raiz inexistente → lista vazia', () => {
    expect(SessionStore.listSessions(join(tempDir(), 'nada'))).toEqual([]);
  });
});
