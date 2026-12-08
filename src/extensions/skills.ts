/**
 * Descoberta e progressive disclosure de `AGENTS.md` e `SKILL.md`
 * (PLAN.md §3.6 / Fase 4).
 *
 * Princípios:
 * - O prefixo estático do sistema recebe apenas: AGENTS.md da raiz (compacto,
 *   com teto de caracteres) + índice de skills (nome + 1 linha) + lista de
 *   AGENTS.md aninhados (caminhos, sem corpos). NUNCA o corpo de skills.
 * - O bloco renderizado é 100% determinístico (byte-estável) para preservar
 *   o cache de prefixo de 90%: zero timestamps, zero valores aleatórios,
 *   ordenação alfabética/determinística.
 * - O corpo completo de uma skill só entra no contexto sob demanda via
 *   `loadSkillBody` (nome ou caminho, com checagem de path-safety).
 *
 * Precedência de skills (a última vence, por `name` exato):
 *   1. built-in  (raiz do repo: `skills/<nome>/SKILL.md`)
 *   2. workspace (`<workspaceDir>/skills/<nome>/SKILL.md`)
 *   3. project   (`<workspaceDir>/.ninho/skills/<nome>/SKILL.md`)
 */

import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

// ---------------------------------------------------------------------------
// Contratos
// ---------------------------------------------------------------------------

/** Origem de uma skill descoberta (ordem de precedência no `discoverSkills`). */
export type SkillSource = 'builtin' | 'workspace' | 'project-ninho';

/** Entrada do índice de skills — NUNCA contém o corpo. */
export interface SkillIndexEntry {
  name: string;
  description: string;
  path: string;
  source: SkillSource;
}

/** AGENTS.md da raiz do workspace (conteúdo compacto, com teto opcional). */
export interface AgentsRootDoc {
  path: string;
  relPath: string;
  content: string;
}

/** AGENTS.md aninhado — apenas indexado (caminho + 1ª linha de resumo). */
export interface AgentsNestedDoc {
  path: string;
  relPath: string;
  summaryLine: string;
}

export interface AgentsDocsResult {
  root?: AgentsRootDoc | undefined;
  nested: AgentsNestedDoc[];
}

export interface DiscoverAgentsDocsOptions {
  /** Teto de caracteres do AGENTS.md raiz (padrão 8000). */
  maxRootChars?: number | undefined;
  /** Descobrir AGENTS.md aninhados (padrão true). */
  discoverNested?: boolean | undefined;
}

export interface DiscoverSkillsOptions {
  workspaceDir: string;
  builtInSkillsDir?: string | undefined;
}

export interface LoadSkillOptions {
  workspaceDir: string;
  builtInSkillsDir?: string | undefined;
}

export interface ProgressiveContextOptions {
  workspaceDir: string;
  builtInSkillsDir?: string | undefined;
  /** Teto de caracteres do AGENTS.md raiz embutido no bloco (padrão 8000). */
  maxRootAgentsChars?: number | undefined;
}

export interface ProgressiveContext {
  /** Bloco Markdown determinístico para anexar ao system prompt ('' se vazio). */
  block: string;
  rootAgentsPath?: string | undefined;
  nestedAgents: string[];
  skills: SkillIndexEntry[];
}

// ---------------------------------------------------------------------------
// Constantes e helpers internos
// ---------------------------------------------------------------------------

const DEFAULT_MAX_ROOT_CHARS = 8000;
const SUMMARY_MAX_CHARS = 160;
const SKIPPED_DIRS = new Set(['node_modules', '.git', '.ninho', 'dist']);
const SKILL_FILE = 'SKILL.md';
const AGENTS_FILE = 'AGENTS.md';
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

/** Lê um arquivo como UTF-8; `undefined` se não existir/ilegível. */
function safeRead(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Diretório de skills built-in do Ninho (raiz do repo). */
function defaultBuiltInSkillsDir(): string {
  return resolve(import.meta.dir, '..', '..', 'skills');
}

/** Camadas de skills em ordem de precedência (a última vence). */
function skillLayers(
  workspaceDir: string,
  builtInSkillsDir?: string | undefined,
): Array<{ dir: string; source: SkillSource }> {
  return [
    { dir: builtInSkillsDir ?? defaultBuiltInSkillsDir(), source: 'builtin' },
    { dir: join(workspaceDir, 'skills'), source: 'workspace' },
    { dir: join(workspaceDir, '.ninho', 'skills'), source: 'project-ninho' },
  ];
}

/** Ordenação determinística por código de unidade UTF-16 (nunca locale). */
function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function truncateChars(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Primeira linha não-vazia do texto (título ou parágrafo), sem marcadores
 * Markdown — usada como resumo de 1 linha.
 */
function firstSummaryLine(content: string): string {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    const stripped = line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim();
    return truncateChars(stripped, SUMMARY_MAX_CHARS);
  }
  return '';
}

/** Remove aspas simples/duplas envolventes de um valor de frontmatter. */
function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'") && first === last) return value.slice(1, -1);
  }
  return value;
}

/** Faz parse de frontmatter YAML simples (`---` ... `---`, chaves `k: v`). */
function parseFrontmatter(raw: string): { data: Record<string, string>; body: string } {
  const lines = raw.split(/\r?\n/);
  if ((lines[0]?.trim() ?? '') !== '---') return { data: {}, body: raw };
  const data: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) break;
    if (line.trim() === '---') {
      return { data, body: lines.slice(i + 1).join('\n') };
    }
    const match = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line);
    if (match) {
      const key = match[1];
      if (key !== undefined) data[key] = stripQuotes((match[2] ?? '').trim());
    }
  }
  // Frontmatter sem delimitador de fechamento: trata tudo como corpo.
  return { data: {}, body: raw };
}

/** Corpo de um SKILL.md sem frontmatter e sem espaços sobrando nas bordas. */
function skillBody(raw: string): string {
  return parseFrontmatter(raw).body.trim();
}

// ---------------------------------------------------------------------------
// AGENTS.md
// ---------------------------------------------------------------------------

/** Recorta conteúdo longo com marcador de truncamento explícito (caminho relativo estável). */
function capContent(content: string, maxChars: number, relPath: string): string {
  if (content.length <= maxChars) return content;
  const truncated = content.slice(0, maxChars);
  return `${truncated}\n\n<!-- ninho: AGENTS.md truncado de ${content.length} para ${maxChars} caracteres; leia o arquivo completo em ${toPosix(relPath)} para o restante -->`;
}

function readRootAgentsDoc(workspaceDir: string, maxRootChars: number): AgentsRootDoc | undefined {
  const path = join(workspaceDir, AGENTS_FILE);
  const raw = safeRead(path);
  if (raw === undefined) return undefined;
  return { path, relPath: AGENTS_FILE, content: capContent(raw, maxRootChars, AGENTS_FILE) };
}

function walkNestedAgentsDocs(rootDir: string, dir: string, out: AgentsNestedDoc[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name.toLowerCase())) continue;
      walkNestedAgentsDocs(rootDir, full, out);
    } else if (entry.isFile() && entry.name === AGENTS_FILE) {
      const relPath = toPosix(relative(rootDir, full));
      if (relPath === AGENTS_FILE) continue; // raiz já tratada separadamente
      const raw = safeRead(full);
      if (raw === undefined) continue;
      out.push({ path: full, relPath, summaryLine: firstSummaryLine(raw) });
    }
  }
}

/**
 * Descobre o `AGENTS.md` da raiz (conteúdo, opcionalmente limitado) e os
 * `AGENTS.md` aninhados (apenas caminho + resumo de 1 linha), ordenados
 * deterministicamente pelo caminho relativo POSIX. Ignora `node_modules/`,
 * `.git/`, `.ninho/` e `dist/`.
 */
export function discoverAgentsDocs(
  workspaceDir: string,
  options: DiscoverAgentsDocsOptions = {},
): AgentsDocsResult {
  const maxRootChars = options.maxRootChars ?? DEFAULT_MAX_ROOT_CHARS;
  const root = readRootAgentsDoc(workspaceDir, maxRootChars);
  const nested: AgentsNestedDoc[] = [];
  if (options.discoverNested !== false) walkNestedAgentsDocs(workspaceDir, workspaceDir, nested);
  nested.sort((a, b) => compareStrings(a.relPath, b.relPath));
  return { root, nested };
}

// ---------------------------------------------------------------------------
// SKILL.md — índice e carga sob demanda
// ---------------------------------------------------------------------------

function scanSkillsDir(dir: string, source: SkillSource): SkillIndexEntry[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SkillIndexEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillFile = join(dir, entry.name, SKILL_FILE);
    const raw = safeRead(skillFile);
    if (raw === undefined) continue;
    const { data, body } = parseFrontmatter(raw);
    const frontName = data['name'];
    const name =
      frontName !== undefined && SKILL_NAME_PATTERN.test(frontName) ? frontName : entry.name;
    const description = data['description'] ?? firstSummaryLine(body);
    out.push({ name, description, path: skillFile, source });
  }
  out.sort((a, b) => compareStrings(a.name, b.name));
  return out;
}

/**
 * Índice enxuto de skills: nome, descrição de 1 linha, caminho e origem.
 * Camadas posteriores sobrescrevem as anteriores por `name` exato
 * (`project-ninho` > `workspace` > `builtin`). NUNCA inclui corpos.
 */
export function discoverSkills(options: DiscoverSkillsOptions): SkillIndexEntry[] {
  const byName = new Map<string, SkillIndexEntry>();
  for (const layer of skillLayers(options.workspaceDir, options.builtInSkillsDir)) {
    for (const entry of scanSkillsDir(layer.dir, layer.source)) {
      byName.set(entry.name, entry);
    }
  }
  return [...byName.values()].sort((a, b) => compareStrings(a.name, b.name));
}

/**
 * Carrega o corpo completo de um SKILL.md sob demanda.
 *
 * - Por **nome** (`coding-windows`): resolve na ordem de precedência
 *   (`project-ninho` > `workspace` > `builtin`).
 * - Por **caminho** (absoluto ou relativo ao workspace): só é aceito se
 *   estiver estritamente dentro de uma das raízes de skills permitidas
 *   (path-safety; `..` e arquivos fora das raízes são rejeitados).
 *
 * Lança `Error` se a skill não existir ou o caminho for inseguro.
 * Retorna o corpo sem o frontmatter.
 */
export function loadSkillBody(nameOrPath: string, options: LoadSkillOptions): string {
  const layers = skillLayers(options.workspaceDir, options.builtInSkillsDir);

  const candidate = isAbsolute(nameOrPath)
    ? resolve(nameOrPath)
    : resolve(options.workspaceDir, nameOrPath);
  for (const layer of layers) {
    const rootDir = resolve(layer.dir);
    if (candidate === rootDir || candidate.startsWith(rootDir + sep)) {
      const raw = safeRead(candidate);
      if (raw !== undefined) return skillBody(raw);
      throw new Error(`Skill não encontrada no caminho informado: ${nameOrPath}`);
    }
  }

  if (!SKILL_NAME_PATTERN.test(nameOrPath)) {
    throw new Error(
      `Referência de skill inválida ou fora das raízes permitidas: ${nameOrPath}`,
    );
  }
  for (const layer of [...layers].reverse()) {
    const raw = safeRead(join(layer.dir, nameOrPath, SKILL_FILE));
    if (raw !== undefined) return skillBody(raw);
  }
  throw new Error(`Skill não encontrada: ${nameOrPath}`);
}

// ---------------------------------------------------------------------------
// Bloco de contexto progressivo (byte-estável para o prefixo do KV-cache)
// ---------------------------------------------------------------------------

/** Caminho exibido no bloco: relativo ao workspace quando dentro dele (nunca vaza dir temporário). */
function displayPath(path: string, workspaceDir: string): string {
  const rel = relative(resolve(workspaceDir), resolve(path));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return toPosix(path);
  return toPosix(rel);
}

/**
 * Renderiza o bloco estático de contexto progressivo para anexar ao system
 * prompt: AGENTS.md da raiz (compacto), índice de skills (sem corpos) e a
 * lista de AGENTS.md aninhados (sem corpos). 100% determinístico: mesma
 * entrada produz exatamente os mesmos bytes, sempre.
 */
export function buildProgressiveContextBlock(
  options: ProgressiveContextOptions,
): ProgressiveContext {
  const maxRootChars = options.maxRootAgentsChars ?? DEFAULT_MAX_ROOT_CHARS;
  const docs = discoverAgentsDocs(options.workspaceDir, { maxRootChars });
  const skills = discoverSkills(options);

  const sections: string[] = [];
  if (docs.root !== undefined) {
    sections.push(`# AGENTS.md do projeto\n\n${docs.root.content.trimEnd()}`);
  }
  if (skills.length > 0) {
    const skillLines = skills.map(
      (skill) =>
        `- ${skill.name}: ${skill.description} (leia ${displayPath(skill.path, options.workspaceDir)} sob demanda)`,
    );
    sections.push(
      `## Skills disponíveis (índice — leia o corpo sob demanda)\n\n${skillLines.join('\n')}`,
    );
  }
  if (docs.nested.length > 0) {
    const nestedLines = docs.nested.map(
      (doc) => `- ${doc.relPath}${doc.summaryLine === '' ? '' : `: ${doc.summaryLine}`}`,
    );
    sections.push(
      `## AGENTS.md aninhados (índice — leia sob demanda)\n\n${nestedLines.join('\n')}`,
    );
  }

  const result: ProgressiveContext = {
    block: sections.join('\n\n'),
    nestedAgents: docs.nested.map((doc) => doc.path),
    skills,
  };
  if (docs.root !== undefined) result.rootAgentsPath = docs.root.path;
  return result;
}
