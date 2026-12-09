import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GUIDED_EDIT_FILE_TOOL,
  GUIDED_READ_FILE_TOOL,
  GUIDED_SEARCH_FILES_TOOL,
  GUIDED_SHELL_TOOL,
  GUIDED_TOOLS,
  buildGuidedInstructions,
  executeGuidedLocalTool,
  guidedTools,
  recommendProfileForModel,
  resolveEffectiveProfile,
} from '../../src/runtime/profiles/guided.ts';
import { FREEHAND_SHELL_TOOL } from '../../src/runtime/profiles/freehand.ts';
import type { ReasoningEffort } from '../../src/types.ts';

describe('recommendProfileForModel', () => {
  const guidedModels = ['S5', 'S5-br-sp', 'S5-nano', 'S5-nano-br-sp', 'sabiazinho-4', 'sabiazinho-4-br-sp', 'sabia-4', 'sabia-4-br-sp'];
  const freehandModels = ['sabia-4-thinking', 'sabia-4-thinking-br-sp'];
  const lowEfforts: ReasoningEffort[] = ['none', 'minimal', 'low'];
  const highEfforts: ReasoningEffort[] = ['medium', 'high', 'xhigh', 'max'];

  test('S5 e modelos compactos/intermediários → guided (com ou sem esforço)', () => {
    for (const model of guidedModels) {
      expect(recommendProfileForModel(model)).toBe('guided');
      for (const effort of [...lowEfforts, ...highEfforts]) {
        expect(recommendProfileForModel(model, effort)).toBe('guided');
      }
    }
  });

  test('sabia-4-thinking com effort >= medium → freehand', () => {
    for (const model of freehandModels) {
      expect(recommendProfileForModel(model)).toBe('freehand');
      for (const effort of highEfforts) {
        expect(recommendProfileForModel(model, effort)).toBe('freehand');
      }
    }
  });

  test('qualquer modelo com effort none|minimal|low → guided', () => {
    for (const model of [...guidedModels, ...freehandModels, 'modelo-futuro-9']) {
      for (const effort of lowEfforts) {
        expect(recommendProfileForModel(model, effort)).toBe('guided');
      }
    }
  });

  test('modelo desconhecido sem esforço baixo → freehand (padrão)', () => {
    expect(recommendProfileForModel('modelo-futuro-9')).toBe('freehand');
    expect(recommendProfileForModel('modelo-futuro-9', 'medium')).toBe('freehand');
  });
});

describe('resolveEffectiveProfile', () => {
  test('requestedProfile explícito é respeitado sem autoProfile (incl. --profile freehand no S5)', () => {
    expect(resolveEffectiveProfile({ requestedProfile: 'freehand', model: 'S5', reasoningEffort: 'medium' })).toBe('freehand');
    expect(resolveEffectiveProfile({ requestedProfile: 'freehand', model: 'S5-nano' })).toBe('freehand');
    expect(resolveEffectiveProfile({ requestedProfile: 'guided', model: 'sabia-4-thinking', reasoningEffort: 'xhigh' })).toBe('guided');
  });

  test('autoProfile ativo ignora o pedido e usa a recomendação', () => {
    expect(resolveEffectiveProfile({ requestedProfile: 'freehand', model: 'S5-nano', autoProfile: true })).toBe('guided');
    expect(resolveEffectiveProfile({ requestedProfile: 'freehand', model: 'S5', reasoningEffort: 'high', autoProfile: true })).toBe('guided');
    expect(resolveEffectiveProfile({ requestedProfile: 'guided', model: 'sabia-4-thinking', reasoningEffort: 'high', autoProfile: true })).toBe('freehand');
  });

  test("'auto' ou ausente cai na recomendação por modelo/esforço", () => {
    expect(resolveEffectiveProfile({ requestedProfile: 'auto', model: 'sabiazinho-4' })).toBe('guided');
    expect(resolveEffectiveProfile({ model: 'S5', reasoningEffort: 'low' })).toBe('guided');
    expect(resolveEffectiveProfile({ model: 'S5', reasoningEffort: 'medium' })).toBe('guided');
    expect(resolveEffectiveProfile({ model: 'sabia-4-thinking', reasoningEffort: 'medium' })).toBe('freehand');
  });
});

describe('GUIDED_TOOLS — schema strict determinístico', () => {
  test('são 4 tools, strict, additionalProperties:false, ordenadas alfabeticamente', () => {
    expect(GUIDED_TOOLS.map((t) => t.name)).toEqual(['edit_file', 'read_file', 'search_files', 'shell']);
    for (const tool of GUIDED_TOOLS) {
      expect(tool.strict).toBe(true);
      expect(tool.type).toBe('function');
      const params = tool.parameters as {
        type: string;
        properties: Record<string, unknown>;
        required: string[];
        additionalProperties: boolean;
      };
      expect(params.type).toBe('object');
      expect(params.additionalProperties).toBe(false);
      expect(Object.keys(params.properties).sort()).toEqual(params.required.slice().sort());
      expect(params.required.length).toBeGreaterThan(0);
      for (const key of params.required) {
        expect(params.properties[key]).toBeDefined();
      }
    }
  });

  test('guidedTools() devolve cópia fresca sempre na mesma ordem', () => {
    const a = guidedTools();
    const b = guidedTools();
    expect(a).not.toBe(b);
    expect(a.map((t) => t.name)).toEqual(b.map((t) => t.name));
    expect(a.map((t) => t.name)).toEqual(GUIDED_TOOLS.map((t) => t.name));
  });

  test('campos opcionais são nullable (type arrays), como no freehand', () => {
    const params = GUIDED_EDIT_FILE_TOOL.parameters as { properties: Record<string, { type: unknown }> };
    expect(params.properties['change_all']?.type).toEqual(['boolean', 'null']);

    const readParams = GUIDED_READ_FILE_TOOL.parameters as { properties: Record<string, { type: unknown }> };
    expect(readParams.properties['offset']?.type).toEqual(['integer', 'null']);
    expect(readParams.properties['limit']?.type).toEqual(['integer', 'null']);

    const searchParams = GUIDED_SEARCH_FILES_TOOL.parameters as { properties: Record<string, { type: unknown }> };
    expect(searchParams.properties['glob']?.type).toEqual(['string', 'null']);
    expect(searchParams.properties['max_results']?.type).toEqual(['integer', 'null']);
  });

  test('shell tem exatamente o mesmo schema strict do freehand', () => {
    expect(JSON.stringify(GUIDED_SHELL_TOOL.parameters)).toBe(JSON.stringify(FREEHAND_SHELL_TOOL.parameters));
    expect(GUIDED_SHELL_TOOL.strict).toBe(true);
  });
});

describe('buildGuidedInstructions', () => {
  test('prompt 100% estático menciona fluxo, tools e ObservationPack sem interpolar caminhos dinâmicos', () => {
    const promptA = buildGuidedInstructions({
      workspaceDir: 'C:\\dev\\proj-a',
      platform: 'windows',
      transcriptPath: 'C:\\dev\\proj-a\\.ninho\\sessions\\s1\\transcript.json',
      enableNativeTools: true,
    });
    const promptB = buildGuidedInstructions({
      workspaceDir: 'C:\\temp\\ninho-eval-xyz-999',
      platform: 'windows',
      transcriptPath: 'C:\\temp\\ninho-eval-xyz-999\\.ninho\\sessions\\s2\\transcript.json',
      enableNativeTools: true,
    });
    // Prefixo byte-idêntico cross-task / cross-session (KV-cache de 90%).
    expect(promptA).toBe(promptB);
    expect(promptA).toContain('edit_file');
    expect(promptA).toContain('read_file');
    expect(promptA).toContain('search_files');
    expect(promptA).toContain('shell');
    expect(promptA).toContain('ObservationPack');
    expect(promptA).toContain('ninho-search');
    // Nunca vaza caminhos específicos de workspace/sessão nas instructions.
    expect(promptA).not.toContain('proj-a');
    expect(promptA).not.toContain('s1/transcript.json');
    expect(promptA).not.toContain('ninho-eval-xyz-999');
    // Zero timestamps/contadores dinâmicos.
    expect(promptA).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
    expect(promptA).not.toMatch(/turno \d+/);
  });

  test('sem enableNativeTools não menciona as pontes ninho-*', () => {
    const prompt = buildGuidedInstructions({ platform: 'posix' });
    expect(prompt).not.toContain('ninho-search');
    expect(prompt).toContain('Bash');
  });

  test('checklist de encerramento cobre requisitos e edge cases (Issue #4) e segue 100% estático', () => {
    const promptA = buildGuidedInstructions({
      workspaceDir: '/home/dev/proj-a',
      platform: 'posix',
      transcriptPath: '/home/dev/proj-a/.ninho/sessions/s1/transcript.json',
    });
    const promptB = buildGuidedInstructions({
      workspaceDir: '/tmp/ninho-eval-abc-123',
      platform: 'posix',
      transcriptPath: '/tmp/ninho-eval-abc-123/.ninho/sessions/s2/transcript.json',
    });
    // Mesma saída independente de workspace/transcript (prefixo de KV-cache).
    expect(promptA).toBe(promptB);
    // Checklist de encerramento presente: requisitos + edge cases + prova no shell.
    expect(promptA).toContain('Checklist de encerramento');
    expect(promptA).toContain('requisito por requisito');
    expect(promptA).toContain('casos de borda');
    expect(promptA).toContain('entradas vazias/nulas/malformadas');
    expect(promptA).toContain('valores nos limites');
    expect(promptA).toContain('formatos alternativos');
    expect(promptA).toContain('flags ou opções combinadas');
    expect(promptA).toContain('compatibilidade com o comportamento existente');
    expect(promptA).toContain('CONTINUE');
    expect(promptA).toContain('NÃO é motivo para encerrar cedo');
    // Nenhum valor dinâmico vazou no checklist.
    expect(promptA).not.toContain('proj-a');
    expect(promptA).not.toContain('ninho-eval-abc-123');
    expect(promptA).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
    expect(promptA).not.toMatch(/turno \d+/);
  });
});

describe('executeGuidedLocalTool — read_file', () => {
  function makeWs(): { ws: string; sessionDir: string } {
    const ws = mkdtempSync(join(tmpdir(), 'ninho-guided-'));
    const sessionDir = join(ws, '.ninho', 'sessions', 's1');
    mkdirSync(sessionDir, { recursive: true });
    return { ws, sessionDir };
  }

  test('lê com offset/limit 1-based no formato N→texto', () => {
    const { ws } = makeWs();
    try {
      writeFileSync(join(ws, 'notas.txt'), Array.from({ length: 30 }, (_, i) => `linha-${i + 1}`).join('\n'), 'utf8');
      const res = executeGuidedLocalTool({
        name: 'read_file',
        args: { path: 'notas.txt', offset: 5, limit: 3 },
        workspaceDir: ws,
        sessionDir: undefined,
      });
      expect(res.ok).toBe(true);
      expect(res.risk).toBe('low');
      expect(res.output).toContain('5→linha-5');
      expect(res.output).toContain('7→linha-7');
      expect(res.output).not.toContain('8→linha-8');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('recupera ObservationPack dentro do sessionDir e bloqueia fuga do workspace', () => {
    const { ws, sessionDir } = makeWs();
    try {
      const packPath = join(sessionDir, 'observations', 'obs-abc.json');
      mkdirSync(join(sessionDir, 'observations'), { recursive: true });
      writeFileSync(packPath, '{"id":"obs-abc","callId":"c1","createdAt":"t","originalChars":9,"originalLines":1,"output":"ORIGINAL","preview":"p"}', 'utf8');

      const ok = executeGuidedLocalTool({
        name: 'read_file',
        args: { path: packPath, offset: null, limit: null },
        workspaceDir: ws,
        sessionDir,
      });
      expect(ok.ok).toBe(true);
      expect(ok.output).toContain('ORIGINAL');

      const escape = executeGuidedLocalTool({
        name: 'read_file',
        args: { path: join(ws, '..', 'fora.txt') },
        workspaceDir: ws,
      });
      expect(escape.ok).toBe(false);
      expect(escape.output).toContain('fora dos diretórios permitidos');

      const traversal = executeGuidedLocalTool({
        name: 'read_file',
        args: { path: '..\\..\\secrets.txt' },
        workspaceDir: ws,
      });
      expect(traversal.ok).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('erros claros para arquivo ausente e binário', () => {
    const { ws } = makeWs();
    try {
      const missing = executeGuidedLocalTool({ name: 'read_file', args: { path: 'nao-existe.txt', offset: null, limit: null }, workspaceDir: ws });
      expect(missing.ok).toBe(false);
      expect(missing.output).toContain('não encontrado');

      writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      const binary = executeGuidedLocalTool({ name: 'read_file', args: { path: 'bin.dat', offset: null, limit: null }, workspaceDir: ws });
      expect(binary.ok).toBe(false);
      expect(binary.output).toContain('binário');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('executeGuidedLocalTool — edit_file', () => {
  function makeWs(): string {
    return mkdtempSync(join(tmpdir(), 'ninho-guided-edit-'));
  }

  test('cria arquivo novo com old_str vazio (pais inclusos)', () => {
    const ws = makeWs();
    try {
      const res = executeGuidedLocalTool({
        name: 'edit_file',
        args: { path: join('src', 'novo', 'a.ts'), old_str: '', new_str: 'export const x = 1;\n', change_all: null },
        workspaceDir: ws,
      });
      expect(res.ok).toBe(true);
      expect(res.risk).toBe('medium');
      expect(existsSync(join(ws, 'src', 'novo', 'a.ts'))).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('substituição única, ambígua (>1), inexistente e change_all', () => {
    const ws = makeWs();
    try {
      writeFileSync(join(ws, 'app.ts'), 'alpha beta gamma\nalpha delta\n', 'utf8');

      const unique = executeGuidedLocalTool({
        name: 'edit_file',
        args: { path: 'app.ts', old_str: 'beta gamma', new_str: 'BETA', change_all: null },
        workspaceDir: ws,
      });
      expect(unique.ok).toBe(true);
      expect(unique.output).toContain('1 ocorrência');

      const ambiguous = executeGuidedLocalTool({
        name: 'edit_file',
        args: { path: 'app.ts', old_str: 'alpha', new_str: 'ALPHA', change_all: null },
        workspaceDir: ws,
      });
      expect(ambiguous.ok).toBe(false);
      expect(ambiguous.output).toContain('2 vezes');

      const all = executeGuidedLocalTool({
        name: 'edit_file',
        args: { path: 'app.ts', old_str: 'alpha', new_str: 'ALPHA', change_all: true },
        workspaceDir: ws,
      });
      expect(all.ok).toBe(true);
      expect(all.output).toContain('2 ocorrências');

      const missing = executeGuidedLocalTool({
        name: 'edit_file',
        args: { path: 'app.ts', old_str: 'inexistente-totalmente', new_str: 'x', change_all: null },
        workspaceDir: ws,
      });
      expect(missing.ok).toBe(false);
      expect(missing.output).toContain('não encontrado');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('old_str vazio em arquivo existente é erro; escrita fora do workspace é bloqueada', () => {
    const ws = makeWs();
    try {
      writeFileSync(join(ws, 'app.ts'), 'conteúdo\n', 'utf8');

      const emptyOnExisting = executeGuidedLocalTool({
        name: 'edit_file',
        args: { path: 'app.ts', old_str: '', new_str: 'x', change_all: null },
        workspaceDir: ws,
      });
      expect(emptyOnExisting.ok).toBe(false);

      const outside = executeGuidedLocalTool({
        name: 'edit_file',
        args: { path: join(ws, '..', 'fora.txt'), old_str: '', new_str: 'hack', change_all: null },
        workspaceDir: ws,
      });
      expect(outside.ok).toBe(false);
      expect(outside.output).toContain('fora do workspace');
      expect(existsSync(join(ws, '..', 'fora.txt'))).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('executeGuidedLocalTool — search_files', () => {
  function makeWs(): string {
    return mkdtempSync(join(tmpdir(), 'ninho-guided-search-'));
  }

  function seed(ws: string): void {
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(ws, '.git'), { recursive: true });
    mkdirSync(join(ws, '.ninho', 'cache'), { recursive: true });
    writeFileSync(join(ws, 'src', 'a.ts'), 'const foo1 = 1;\nconst bar = 2;\nconst foo2 = 3;\n', 'utf8');
    writeFileSync(join(ws, 'src', 'b.md'), '# nota foo9 aqui\n', 'utf8');
    writeFileSync(join(ws, 'node_modules', 'pkg', 'x.ts'), 'const fooHidden = 1;\n', 'utf8');
    writeFileSync(join(ws, '.git', 'config'), 'fooGit\n', 'utf8');
    writeFileSync(join(ws, '.ninho', 'cache', 'c.json'), '{"fooNinho":1}\n', 'utf8');
  }

  test('regex com filtro glob, ignora node_modules/.git/.ninho', () => {
    const ws = makeWs();
    try {
      seed(ws);
      const res = executeGuidedLocalTool({
        name: 'search_files',
        args: { pattern: 'foo\\d', path: null, glob: '*.ts', max_results: null },
        workspaceDir: ws,
      });
      expect(res.ok).toBe(true);
      expect(res.output).toContain('src/a.ts:1: const foo1 = 1;');
      expect(res.output).toContain('src/a.ts:3: const foo2 = 3;');
      expect(res.output).not.toContain('b.md');
      expect(res.output).not.toContain('node_modules');
      expect(res.output).not.toContain('.git');
      expect(res.output).not.toContain('.ninho');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('path explícito dentro de node_modules/.ninho permite buscar neles', () => {
    const ws = makeWs();
    try {
      seed(ws);
      const res = executeGuidedLocalTool({
        name: 'search_files',
        args: { pattern: 'fooHidden', path: join(ws, 'node_modules'), glob: null, max_results: null },
        workspaceDir: ws,
      });
      expect(res.ok).toBe(true);
      expect(res.output).toContain('fooHidden');

      const resNinho = executeGuidedLocalTool({
        name: 'search_files',
        args: { pattern: 'fooNinho', path: join(ws, '.ninho'), glob: null, max_results: null },
        workspaceDir: ws,
      });
      expect(resNinho.ok).toBe(true);
      expect(resNinho.output).toContain('fooNinho');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('regex inválida cai em busca literal; max_results limita; pattern em .md excluído por glob', () => {
    const ws = makeWs();
    try {
      seed(ws);
      const literal = executeGuidedLocalTool({
        name: 'search_files',
        args: { pattern: 'foo[', path: null, glob: null, max_results: null },
        workspaceDir: ws,
      });
      expect(literal.ok).toBe(true);
      expect(literal.output).toContain('0 resultado'); // literal "foo[" não existe

      const capped = executeGuidedLocalTool({
        name: 'search_files',
        args: { pattern: 'const', path: null, glob: null, max_results: 2 },
        workspaceDir: ws,
      });
      expect(capped.ok).toBe(true);
      expect(capped.output).toContain('2+ resultado');
      const lines = capped.output.split('\n').slice(1);
      expect(lines).toHaveLength(2);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('caminho fora do workspace é bloqueado', () => {
    const ws = makeWs();
    try {
      const res = executeGuidedLocalTool({
        name: 'search_files',
        args: { pattern: 'x', path: join(ws, '..', 'outro'), glob: null, max_results: null },
        workspaceDir: ws,
      });
      expect(res.ok).toBe(false);
      expect(res.output).toContain('fora dos diretórios permitidos');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('executeGuidedLocalTool — dispatcher', () => {
  const ws = mkdtempSync(join(tmpdir(), 'ninho-guided-disp-'));

  test('shell não é executada aqui e tool desconhecida retorna erro claro', () => {
    const shell = executeGuidedLocalTool({ name: 'shell', args: { command: 'echo oi', timeout_s: 10 }, workspaceDir: ws });
    expect(shell.ok).toBe(false);
    expect(shell.output).toContain('Hand');

    const unknown = executeGuidedLocalTool({ name: 'web_search', args: {}, workspaceDir: ws });
    expect(unknown.ok).toBe(false);
    expect(unknown.output).toContain('desconhecida');
  });

  test('args inválidos produzem erro controlado (nunca lançam)', () => {
    const bad = executeGuidedLocalTool({ name: 'read_file', args: { path: 42 }, workspaceDir: ws });
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain('obrigatório');
  });
});
