import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildProgressiveContextBlock,
  discoverAgentsDocs,
  discoverSkills,
  loadSkillBody,
  type SkillIndexEntry,
} from '../../src/extensions/skills.ts';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-skills-test-'));
  tempDirs.push(dir);
  return dir;
}

/** Raiz do repo (tests/extensions → repo). */
const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const BUILTIN_SKILLS_DIR = join(REPO_ROOT, 'skills');

/** Diretório temporário com a estrutura de skills/AGENTS.md desejada. */
function makeWorkspace(structure: Record<string, string>): string {
  const root = makeTempRoot();
  for (const [rel, content] of Object.entries(structure)) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

const BUILTIN_NAMES_SORTED = ['coding-windows', 'dados-brasil', 'documentos-br'];

describe('discoverSkills — built-in', () => {
  test('descobre as 3 skills built-in em ordem alfabética', () => {
    const ws = makeTempRoot();
    const skills = discoverSkills({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    expect(skills.map((s) => s.name)).toEqual(BUILTIN_NAMES_SORTED);
    for (const skill of skills) {
      expect(skill.source).toBe('builtin');
      expect(skill.description.length).toBeGreaterThan(0);
      expect(skill.description).not.toContain('\n');
      expect(skill.path).toBe(join(BUILTIN_SKILLS_DIR, skill.name, 'SKILL.md'));
    }
  });

  test('índice NUNCA contém o corpo das skills', () => {
    const ws = makeTempRoot();
    const skills = discoverSkills({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    const serialized = JSON.stringify(skills);
    for (const skill of skills) {
      const body = loadSkillBody(skill.name, { workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
      // Qualquer trecho substantivo do corpo (linha >40 chars) não pode vazar.
      for (const line of body.split('\n')) {
        if (line.trim().length > 40) expect(serialized).not.toContain(line.trim());
      }
    }
  });
});

describe('discoverSkills — precedência e frontmatter', () => {
  const OVERRIDE_BODY = [
    '---',
    'name: coding-windows',
    'description: OVERRIDE no .ninho',
    '---',
    '',
    '# Corpo sobrescrito',
    '',
    'SENTINEL-NINHO-CORPO-7f3a',
    '',
  ].join('\n');

  test('.ninho/skills sobrescreve a built-in de mesmo nome', () => {
    const ws = makeWorkspace({
      '.ninho/skills/coding-windows/SKILL.md': OVERRIDE_BODY,
    });
    const skills = discoverSkills({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    const coding = skills.filter((s) => s.name === 'coding-windows');
    expect(coding).toHaveLength(1);
    expect(coding[0]?.source).toBe('project-ninho');
    expect(coding[0]?.description).toBe('OVERRIDE no .ninho');
    expect(coding[0]?.path).toBe(join(ws, '.ninho', 'skills', 'coding-windows', 'SKILL.md'));
  });

  test('workspace/skills vence built-in; .ninho vence workspace', () => {
    const ws = makeWorkspace({
      'skills/coding-windows/SKILL.md': '---\nname: coding-windows\ndescription: camada workspace\n---\ncorpo',
      '.ninho/skills/coding-windows/SKILL.md': '---\nname: coding-windows\ndescription: camada .ninho\n---\ncorpo',
    });
    const skills = discoverSkills({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    const coding = skills.find((s) => s.name === 'coding-windows');
    expect(coding?.source).toBe('project-ninho');
    expect(coding?.description).toBe('camada .ninho');
  });

  test('sem frontmatter: nome do diretório + primeira linha como descrição', () => {
    const ws = makeWorkspace({
      'skills/minha-skill/SKILL.md': '# Título da Minha Skill\n\nCorpo aqui.\n',
    });
    const skills = discoverSkills({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    const mine = skills.find((s) => s.name === 'minha-skill');
    expect(mine?.source).toBe('workspace');
    expect(mine?.description).toBe('Título da Minha Skill');
  });
});

describe('loadSkillBody', () => {
  test('carrega o corpo completo sob demanda, sem frontmatter', () => {
    const ws = makeWorkspace({
      '.ninho/skills/coding-windows/SKILL.md':
        '---\nname: coding-windows\ndescription: x\n---\n\n# Corpo\n\nSENTINEL-NINHO-CORPO-7f3a\n',
    });
    const body = loadSkillBody('coding-windows', { workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    expect(body).toContain('SENTINEL-NINHO-CORPO-7f3a');
    expect(body).not.toContain('name: coding-windows');
    expect(body).toContain('# Corpo');
  });

  test('caminho relativo dentro de raiz permitida é aceito', () => {
    const ws = makeTempRoot();
    const body = loadSkillBody(join(BUILTIN_SKILLS_DIR, 'dados-brasil', 'SKILL.md'), {
      workspaceDir: ws,
      builtInSkillsDir: BUILTIN_SKILLS_DIR,
    });
    expect(body).toContain('ninho-data-ocean');
  });

  test('rejeita nomes inválidos, caminhos fora das raízes e skill inexistente', () => {
    const ws = makeTempRoot();
    for (const bad of [
      '../../package.json',
      'AGENTS.md',
      '../skills/coding-windows/SKILL.md',
      'skill-inexistente',
      '',
    ]) {
      expect(() =>
        loadSkillBody(bad, { workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR }),
      ).toThrow();
    }
  });
});

describe('discoverAgentsDocs', () => {
  test('raiz carregada; aninhados indexados sem corpos; ignora node_modules/.git', () => {
    const ws = makeWorkspace({
      'AGENTS.md': '# Regras do projeto\nSENTINEL-RAIZ-9b2c\n',
      'packages/app/AGENTS.md': '# Guia do app\nSENTINEL-ANINHADO-4d8e\n',
      'node_modules/pkg/AGENTS.md': '# NAO-DEVE-APARECER\n',
      '.git/hooks/AGENTS.md': '# NAO-DEVE-APARECER-2\n',
      'dist/AGENTS.md': '# NAO-DEVE-APARECER-3\n',
    });
    const docs = discoverAgentsDocs(ws);
    expect(docs.root?.relPath).toBe('AGENTS.md');
    expect(docs.root?.content).toContain('SENTINEL-RAIZ-9b2c');
    expect(docs.nested).toHaveLength(1);
    expect(docs.nested[0]?.relPath).toBe('packages/app/AGENTS.md');
    expect(docs.nested[0]?.summaryLine).toBe('Guia do app');
    const serialized = JSON.stringify(docs);
    expect(serialized).not.toContain('SENTINEL-ANINHADO-4d8e');
    expect(serialized).not.toContain('NAO-DEVE-APARECER');
  });

  test('aninhados ordenados deterministicamente por caminho relativo POSIX', () => {
    const ws = makeWorkspace({
      'b/AGENTS.md': 'b',
      'a/z/AGENTS.md': 'az',
      'a/y/AGENTS.md': 'ay',
    });
    const docs = discoverAgentsDocs(ws);
    expect(docs.nested.map((d) => d.relPath)).toEqual(['a/y/AGENTS.md', 'a/z/AGENTS.md', 'b/AGENTS.md']);
  });

  test('maxRootChars corta a raiz com ponteiro de truncamento', () => {
    const long = `# Regras\n${'x'.repeat(5000)}`;
    const ws = makeWorkspace({ 'AGENTS.md': long });
    const docs = discoverAgentsDocs(ws, { maxRootChars: 1000 });
    expect(docs.root?.content.length).toBeLessThan(1200);
    expect(docs.root?.content).toContain('truncado de');
    // Sem teto: conteúdo integral.
    const full = discoverAgentsDocs(ws);
    expect(full.root?.content).toBe(long);
  });

  test('discoverNested: false desliga a varredura aninhada', () => {
    const ws = makeWorkspace({ 'sub/AGENTS.md': 'sub' });
    const docs = discoverAgentsDocs(ws, { discoverNested: false });
    expect(docs.nested).toHaveLength(0);
  });
});

describe('buildProgressiveContextBlock — progressive disclosure', () => {
  test('sentinela do corpo NÃO vai ao bloco e SIM à carga sob demanda', () => {
    const ws = makeWorkspace({
      '.ninho/skills/documentos-br/SKILL.md':
        '---\nname: documentos-br\ndescription: override\n---\n# Doc\nSENTINEL-NINHO-CORPO-7f3a\n',
    });
    const ctx = buildProgressiveContextBlock({
      workspaceDir: ws,
      builtInSkillsDir: BUILTIN_SKILLS_DIR,
    });
    expect(ctx.block).not.toContain('SENTINEL-NINHO-CORPO-7f3a');
    expect(ctx.block).toContain('- documentos-br: override (leia');
    expect(ctx.block).toContain('sob demanda)');
    const body = loadSkillBody('documentos-br', { workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    expect(body).toContain('SENTINEL-NINHO-CORPO-7f3a');
    expect(ctx.skills.map((s) => s.name)).toEqual(BUILTIN_NAMES_SORTED);
  });

  test('bloco é byte-idêntico entre chamadas repetidas (KV-cache 90%)', () => {
    const ws = makeWorkspace({
      'AGENTS.md': '# Regras\nestáveis',
      'packages/lib/AGENTS.md': '# Lib\nsentinela-nunca-no-bloco',
    });
    const options = { workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR } as const;
    const first = buildProgressiveContextBlock(options);
    const second = buildProgressiveContextBlock(options);
    expect(first.block).toBe(second.block);
    expect(JSON.stringify(first.skills)).toBe(JSON.stringify(second.skills));
    expect(first.rootAgentsPath).toBe(join(ws, 'AGENTS.md'));
    expect(first.nestedAgents).toEqual([join(ws, 'packages', 'lib', 'AGENTS.md')]);
    // Sentinela do aninhado não vaza (só caminho + resumo da 1ª linha).
    expect(first.block).toContain('packages/lib/AGENTS.md');
    expect(first.block).toContain('Lib');
    expect(first.block).not.toContain('sentinela-nunca-no-bloco');
  });

  test('bloco inclui AGENTS.md raiz e lista skills em formato estável', () => {
    const ws = makeWorkspace({ 'AGENTS.md': '# Regras do projeto\n' });
    const ctx = buildProgressiveContextBlock({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    expect(ctx.block).toContain('# AGENTS.md do projeto');
    expect(ctx.block).toContain('Regras do projeto');
    const line = ctx.block
      .split('\n')
      .find((l) => l.startsWith('- coding-windows:'));
    expect(line).toBeDefined();
    expect(line).toMatch(/^- coding-windows: .+ \(leia .+ sob demanda\)$/);
  });

  test('maxRootAgentsChars limita a raiz embutida no bloco', () => {
    const ws = makeWorkspace({ 'AGENTS.md': `# Regras\n${'y'.repeat(3000)}` });
    const ctx = buildProgressiveContextBlock({
      workspaceDir: ws,
      builtInSkillsDir: BUILTIN_SKILLS_DIR,
      maxRootAgentsChars: 500,
    });
    expect(ctx.block).toContain('truncado de');
    expect(ctx.block.length).toBeLessThan(3000);
  });

  test('workspace sem nada relevante + skills builtin apenas', () => {
    const ws = makeTempRoot();
    const ctx = buildProgressiveContextBlock({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    expect(ctx.rootAgentsPath).toBeUndefined();
    expect(ctx.nestedAgents).toEqual([]);
    expect(ctx.skills).toHaveLength(3);
  });
});

describe('determinismo do índice', () => {
  test('discoverSkills é estável e imutável entre chamadas', () => {
    const ws = makeTempRoot();
    const a: SkillIndexEntry[] = discoverSkills({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    const b = discoverSkills({ workspaceDir: ws, builtInSkillsDir: BUILTIN_SKILLS_DIR });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

test('sanidade: skills built-in existem no repo', () => {
  for (const name of BUILTIN_NAMES_SORTED) {
    expect(existsSync(join(BUILTIN_SKILLS_DIR, name, 'SKILL.md'))).toBe(true);
  }
});
