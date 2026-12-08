// Contratos compartilhados das suítes de avaliação (Fase 5) + utilitários
// determinísticos de correção. Nenhuma verificação pode depender de rede,
// de tempo de relógio ou de RNG.

import { readFileSync } from 'node:fs';

export type EvalSuiteName = 'coding' | 'docs-br' | 'brasil';

/** Verificação individual produzida por um corretor determinístico. */
export interface EvalGradeCheck {
  name: string;
  passed: boolean;
  /** Peso relativo da verificação dentro da tarefa (números inteiros). */
  weight: number;
  detail?: string;
}

/** Resultado consolidado da correção de uma tarefa. */
export interface EvalGradeResult {
  /** Nota normalizada em [0, 1]: soma dos pesos aprovados / peso total. */
  score: number;
  /** true quando score >= limiar da tarefa (definido pelo corretor). */
  passed: boolean;
  checks: EvalGradeCheck[];
  summary: string;
}

export interface EvalGradeParams {
  /** Diretório de trabalho isolado criado pelo runner para esta tarefa. */
  workspaceDir: string;
  /** Texto final produzido pelo agente (pode ser ignorado pelo corretor). */
  finalText: string;
}

/** Tarefa de avaliação com setup determinístico e corretor 100% offline. */
export interface EvalTask {
  /** Identificador estável, ex.: 'coding-01', 'docs-03', 'brasil-05'. */
  id: string;
  suite: EvalSuiteName;
  title: string;
  /** Prompt PT-BR dado ao agente; deve especificar o arquivo de saída/testes exigidos. */
  prompt: string;
  /** true quando a tarefa usa ninho-data-ocean / ninho-search em execuções reais. */
  requiresLiveNetwork?: boolean;
  /** Limite sugerido de passos do loop agêntico. */
  maxSteps?: number;
  /** Cria todos os arquivos de fixture dentro do workspace isolado. */
  setup(workspaceDir: string): Promise<void> | void;
  /** Corretor determinístico que inspeciona o workspace e o texto final. */
  grade(params: EvalGradeParams): Promise<EvalGradeResult> | EvalGradeResult;
}

export interface EvalSuite {
  name: EvalSuiteName;
  description: string;
  tasks: EvalTask[];
}

/** Constrói um check evitando passar `detail: undefined` (exactOptionalPropertyTypes). */
export function makeCheck(name: string, passed: boolean, weight: number, detail?: string): EvalGradeCheck {
  if (detail === undefined) return { name, passed, weight };
  return { name, passed, weight, detail };
}

/** Agrega checks em um EvalGradeResult com score = peso obtido / peso total. */
export function scoreChecks(checks: readonly EvalGradeCheck[], scoreMinimo: number): EvalGradeResult {
  const pesoTotal = checks.reduce((acc, c) => acc + c.weight, 0);
  const pesoObtido = checks.reduce((acc, c) => acc + (c.passed ? c.weight : 0), 0);
  const score = pesoTotal > 0 ? pesoObtido / pesoTotal : 0;
  const aprovadas = checks.filter((c) => c.passed).length;
  return {
    score,
    passed: score >= scoreMinimo,
    checks: [...checks],
    summary: `${aprovadas}/${checks.length} verificações aprovadas — score ${score.toFixed(2)} (mínimo ${scoreMinimo.toFixed(2)})`,
  };
}

export type JsonFileResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Lê e interpreta um arquivo JSON do workspace de forma determinística. */
export function readJsonFile<T>(filePath: string): JsonFileResult<T> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { ok: false, error: `arquivo ausente ou ilegível: ${filePath}` };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch {
    return { ok: false, error: `JSON inválido: ${filePath}` };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Minúsculas, sem acentos — para comparações de citações e textos livres. */
export function normalizarTexto(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Valor numérico finito dentro da tolerância do esperado. */
export function checkNumero(valor: unknown, esperado: number, tolerancia: number): boolean {
  return typeof valor === 'number' && Number.isFinite(valor) && Math.abs(valor - esperado) <= tolerancia;
}

/** Data em 'AAAA-MM-DD' ou 'DD/MM/AAAA'. */
export function checkData(valor: unknown, iso: string, br: string): boolean {
  return valor === iso || valor === br;
}

/** String contendo todas as agulhas (comparação normalizada, sem acento). */
export function checkTextoContem(valor: unknown, agulhas: readonly string[]): boolean {
  if (typeof valor !== 'string') return false;
  const texto = normalizarTexto(valor);
  return agulhas.every((agulha) => texto.includes(normalizarTexto(agulha)));
}

/** Array de strings/citações contendo a agulha (ex.: nome de arquivo ou domínio). */
export function checkListaContem(valor: unknown, agulha: string): boolean {
  if (!Array.isArray(valor)) return false;
  return valor.some((item) => normalizarTexto(String(item)).includes(normalizarTexto(agulha)));
}
