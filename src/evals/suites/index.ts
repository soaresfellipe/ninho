// Índice das suítes de avaliação (Fase 5): 15 tarefas determinísticas em 3 suítes.

import { CODING_SUITE } from './coding.ts';
import { DOCS_BR_SUITE } from './docs-br.ts';
import { BRASIL_SUITE } from './brasil.ts';
import type { EvalSuite, EvalSuiteName, EvalTask } from './types.ts';

export { CODING_SUITE, CODING_TASKS } from './coding.ts';
export { DOCS_BR_SUITE, DOCS_TASKS } from './docs-br.ts';
export { BRASIL_SUITE, BRASIL_TASKS } from './brasil.ts';
export type {
  EvalGradeCheck,
  EvalGradeParams,
  EvalGradeResult,
  EvalSuite,
  EvalSuiteName,
  EvalTask,
} from './types.ts';
export {
  checkData,
  checkListaContem,
  checkNumero,
  checkTextoContem,
  isRecord,
  makeCheck,
  normalizarTexto,
  readJsonFile,
  scoreChecks,
} from './types.ts';

export const ALL_EVAL_TASKS: EvalTask[] = [
  ...CODING_SUITE.tasks,
  ...DOCS_BR_SUITE.tasks,
  ...BRASIL_SUITE.tasks,
];

export const ALL_EVAL_SUITES: readonly EvalSuite[] = [CODING_SUITE, DOCS_BR_SUITE, BRASIL_SUITE];

export interface GetEvalTasksOptions {
  /** Filtra por uma única suíte. */
  suite?: EvalSuiteName;
  /** Mantém apenas as tarefas com estes ids (na ordem canônica). */
  taskIds?: readonly string[];
  /** Exclui tarefas que exigem rede real (requiresLiveNetwork). */
  offlineOnly?: boolean;
}

/** Seleção determinística de tarefas para o runner A/B e para a Batch API. */
export function getEvalTasks(options: GetEvalTasksOptions = {}): EvalTask[] {
  const ids = options.taskIds === undefined ? null : new Set(options.taskIds);
  return ALL_EVAL_TASKS.filter((tarefa) => {
    if (options.suite !== undefined && tarefa.suite !== options.suite) return false;
    if (ids !== null && !ids.has(tarefa.id)) return false;
    if (options.offlineOnly === true && tarefa.requiresLiveNetwork === true) return false;
    return true;
  });
}
