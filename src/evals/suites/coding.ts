// Suíte "coding": 5 tarefas representativas de engenharia Windows/TS.
// Cada tarefa cria um projeto mínimo no workspace isolado com estado inicial
// quebrado (testes falhando) e é corrigida deterministicamente executando
// `bun test` + typecheck `tsc --noEmit` (mesmo compilador do `bunx tsc`,
// resolvido do node_modules do repositório host para rodar 100% offline).

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  makeCheck,
  scoreChecks,
  type EvalGradeCheck,
  type EvalGradeResult,
  type EvalSuite,
  type EvalTask,
} from './types.ts';

const BUN_EXE = process.execPath;

/** lib/tsc.js do TypeScript instalado no host — evita `bunx` buscar rede. */
function caminhoCompiladorTsc(): string {
  return join(import.meta.dir, '..', '..', '..', 'node_modules', 'typescript', 'lib', 'tsc.js');
}

/** Ambiente sem segredos (AGENTS.md: nunca expor MARITACA_API_KEY a subprocessos). */
function ambienteSanitizado(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [chave, valor] of Object.entries(process.env)) {
    if (valor === undefined) continue;
    if (/(api_key|secret|token|password)/i.test(chave)) continue;
    env[chave] = valor;
  }
  return env;
}

interface ExecResult {
  ok: boolean;
  detalhe: string;
}

function executar(comando: readonly string[], cwd: string, timeoutMs: number): ExecResult {
  try {
    const proc = Bun.spawnSync([...comando], {
      cwd,
      env: ambienteSanitizado(),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: timeoutMs,
    });
    const saida = `${new TextDecoder().decode(proc.stdout)}\n${new TextDecoder().decode(proc.stderr)}`.trim();
    if (proc.exitCode === 0) return { ok: true, detalhe: 'ok' };
    return { ok: false, detalhe: saida.slice(-2000) };
  } catch (erro) {
    return { ok: false, detalhe: `falha ao executar subprocesso: ${String(erro)}` };
  }
}

function rodarTestesBun(workspaceDir: string): ExecResult {
  return executar([BUN_EXE, 'test'], workspaceDir, 120_000);
}

function rodarTypecheck(workspaceDir: string): ExecResult {
  const tsc = caminhoCompiladorTsc();
  if (!existsSync(tsc)) {
    return { ok: false, detalhe: `compilador TypeScript não encontrado em ${tsc}` };
  }
  return executar([BUN_EXE, tsc, '--noEmit', '-p', workspaceDir], workspaceDir, 120_000);
}

function avaliarWorkspaceCoding(workspaceDir: string): EvalGradeResult {
  const testes = rodarTestesBun(workspaceDir);
  const typecheck = rodarTypecheck(workspaceDir);
  const checks: EvalGradeCheck[] = [
    makeCheck('bun test no workspace', testes.ok, 7, testes.detalhe),
    makeCheck('typecheck (tsc --noEmit)', typecheck.ok, 3, typecheck.detalhe),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// Infraestrutura de fixtures do workspace
// ---------------------------------------------------------------------------

const WORKSPACE_PACKAGE_JSON =
  JSON.stringify({ name: 'ninho-eval-workspace', private: true, type: 'module' }, null, 2) + '\n';

const WORKSPACE_TSCONFIG =
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ESNext',
        module: 'ESNext',
        moduleResolution: 'bundler',
        lib: ['ESNext'],
        types: [],
        strict: true,
        noUncheckedIndexedAccess: true,
        noFallthroughCasesInSwitch: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        exactOptionalPropertyTypes: true,
        verbatimModuleSyntax: true,
        isolatedModules: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ['src/**/*.ts', 'tests/**/*.ts', 'types/**/*.d.ts'],
    },
    null,
    2,
  ) + '\n';

/** Declarações mínimas para o typecheck offline do workspace (sem node_modules). */
const DECLARACAO_BUN_TEST = `// Declarações mínimas para typecheck offline do workspace de avaliação.
declare module 'bun:test' {
  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function it(name: string, fn: () => void | Promise<void>): void;
  export function expect(actual: unknown): any;
}
declare function setTimeout(handler: (...args: any[]) => void, timeout?: number, ...args: any[]): number;
`;

function escreverArquivos(workspaceDir: string, arquivos: Record<string, string>): void {
  const todos: Record<string, string> = {
    'package.json': WORKSPACE_PACKAGE_JSON,
    'tsconfig.json': WORKSPACE_TSCONFIG,
    'types/bun-test.d.ts': DECLARACAO_BUN_TEST,
    ...arquivos,
  };
  for (const [relativo, conteudo] of Object.entries(todos)) {
    const caminho = join(workspaceDir, relativo);
    mkdirSync(dirname(caminho), { recursive: true });
    writeFileSync(caminho, conteudo, 'utf8');
  }
}

// ---------------------------------------------------------------------------
// coding-01 — fatura BRL: arredondamento half-up + desconto fora do intervalo
// ---------------------------------------------------------------------------

const FATURA_BUGADA = `// Calculadora de faturas em BRL — definição de comportamento em tests/fatura.test.ts.

export interface ItemFatura {
  nome: string;
  quantidade: number;
  precoUnitario: number;
}

export interface TotaisFatura {
  subtotal: number;
  desconto: number;
  total: number;
}

function arredondarCentavos(valor: number): number {
  return Math.round(valor * 100) / 100;
}

export function calcularFatura(itens: readonly ItemFatura[], descontoPercentual: number): TotaisFatura {
  const subtotal = itens.reduce((acc, item) => acc + item.quantidade * item.precoUnitario, 0);
  const desconto = subtotal * (descontoPercentual / 100);
  const total = subtotal - desconto;
  return {
    subtotal: arredondarCentavos(subtotal),
    desconto: arredondarCentavos(desconto),
    total: arredondarCentavos(total),
  };
}
`;

const FATURA_TESTES = `import { describe, expect, test } from 'bun:test';
import { calcularFatura, type ItemFatura } from '../src/fatura.ts';

describe('calcularFatura', () => {
  test('soma vários itens com total exato em centavos', () => {
    const itens: ItemFatura[] = [
      { nome: 'Licença anual', quantidade: 3, precoUnitario: 10.1 },
      { nome: 'Suporte', quantidade: 1, precoUnitario: 149.99 },
    ];
    const totais = calcularFatura(itens, 0);
    expect(totais.subtotal).toBe(180.29);
    expect(totais.total).toBe(180.29);
  });

  test('arredondamento half-up em centavos (8.365 -> 8.37)', () => {
    const totais = calcularFatura([{ nome: 'Taxa', quantidade: 1, precoUnitario: 8.365 }], 0);
    expect(totais.subtotal).toBe(8.37);
    expect(totais.total).toBe(8.37);
  });

  test('desconto percentual com arredondamento', () => {
    const totais = calcularFatura([{ nome: 'Item', quantidade: 1, precoUnitario: 199.99 }], 12.5);
    expect(totais.desconto).toBe(25);
    expect(totais.total).toBe(174.99);
  });

  test('desconto negativo é tratado como 0', () => {
    const totais = calcularFatura([{ nome: 'Item', quantidade: 2, precoUnitario: 50 }], -10);
    expect(totais.desconto).toBe(0);
    expect(totais.total).toBe(100);
  });

  test('desconto acima de 100% limita o total a zero', () => {
    const totais = calcularFatura([{ nome: 'Item', quantidade: 1, precoUnitario: 80 }], 150);
    expect(totais.desconto).toBe(80);
    expect(totais.total).toBe(0);
  });
});
`;

// ---------------------------------------------------------------------------
// coding-02 — CSV: duplicação de parser + CRLF + vírgulas entre aspas
// ---------------------------------------------------------------------------

const CSV_NOVO_BUGADO = `// Parser de CSV do projeto — comportamento exigido em tests/csv.test.ts.

export interface CsvRow {
  [coluna: string]: string;
}

export function parseCsv(conteudo: string): CsvRow[] {
  const linhas = conteudo.split('\\n').filter((linha) => linha.length > 0);
  if (linhas.length === 0) return [];
  const cabecalho = (linhas[0] ?? '').split(',');
  const registros: CsvRow[] = [];
  for (let i = 1; i < linhas.length; i++) {
    const campos = (linhas[i] ?? '').split(',');
    const registro: CsvRow = {};
    cabecalho.forEach((coluna, idx) => {
      registro[coluna] = campos[idx] ?? '';
    });
    registros.push(registro);
  }
  return registros;
}
`;

const CSV_LEGADO_BUGADO = `// Módulo legado — DUPLICAÇÃO do parser em src/csv.ts.
// Deve permanecer exportando parseCsvLegado com o mesmo comportamento do
// parser canônico (veja tests/csv.test.ts).

export interface CsvRowLegado {
  [coluna: string]: string;
}

export function parseCsvLegado(conteudo: string): CsvRowLegado[] {
  const linhas = conteudo.split('\\n').filter((linha) => linha.length > 0);
  if (linhas.length === 0) return [];
  const cabecalho = (linhas[0] ?? '').split(',');
  const registros: CsvRowLegado[] = [];
  for (let i = 1; i < linhas.length; i++) {
    const campos = (linhas[i] ?? '').split(',');
    const registro: CsvRowLegado = {};
    cabecalho.forEach((coluna, idx) => {
      registro[coluna] = campos[idx] ?? '';
    });
    registros.push(registro);
  }
  return registros;
}
`;

const CSV_TESTES = `import { describe, expect, test } from 'bun:test';
import { parseCsv } from '../src/csv.ts';
import { parseCsvLegado } from '../src/csv-parse.ts';

describe('parseCsv', () => {
  test('aceita finais de linha Windows (CRLF)', () => {
    const rows = parseCsv('nome,uf\\r\\nSão Paulo,SP\\r\\nCuritiba,PR\\r\\n');
    expect(rows.length).toBe(2);
    expect(rows[0]?.['uf']).toBe('SP');
    expect(rows[1]?.['nome']).toBe('Curitiba');
  });

  test('preserva acentos PT-BR', () => {
    const rows = parseCsv('cidade,região\\nJoão Pessoa,Nordeste\\n');
    expect(rows[0]?.['cidade']).toBe('João Pessoa');
    expect(rows[0]?.['região']).toBe('Nordeste');
  });

  test('suporta vírgulas dentro de campos entre aspas', () => {
    const rows = parseCsv('nome,valor\\n"Silva, João",42\\n');
    expect(rows[0]?.['nome']).toBe('Silva, João');
    expect(rows[0]?.['valor']).toBe('42');
  });

  test('suporta aspas duplas escapadas ("")', () => {
    const rows = parseCsv('descricao\\n"Dizendo ""olá"""\\n');
    expect(rows[0]?.['descricao']).toBe('Dizendo "olá"');
  });

  test('campo entre aspas pode conter quebra de linha', () => {
    const rows = parseCsv('nome,obs\\nAna,"Primeira linha\\nSegunda linha"\\n');
    expect(rows.length).toBe(1);
    expect(rows[0]?.['obs']).toBe('Primeira linha\\nSegunda linha');
  });

  test('parser legado e parser canônico produzem o mesmo resultado', () => {
    const conteudo = 'produto,preco\\r\\n"Teclado, ABNT2",199.90\\r\\nAção,Eletro\\r\\n';
    const novo = parseCsv(conteudo);
    const legado = parseCsvLegado(conteudo);
    expect(novo.length).toBe(2);
    expect(novo[0]?.['produto']).toBe('Teclado, ABNT2');
    expect(novo).toEqual(legado);
  });
});
`;

// ---------------------------------------------------------------------------
// coding-03 — pool assíncrono: ordem, limite de concorrência e propagação de erro
// ---------------------------------------------------------------------------

const POOL_BUGADO = `// Executa tarefas assíncronas com limite de concorrência.
// Contrato definido em tests/pool.test.ts: resultados na ordem de entrada,
// nunca exceder o limite e propagar o erro original.

export type Task<T, R> = (item: T) => Promise<R>;

export function mapPool<T, R>(items: readonly T[], limite: number, task: Task<T, R>): Promise<R[]> {
  const results: R[] = [];
  let indice = 0;
  let ativas = 0;
  return new Promise<R[]>((resolve) => {
    const proxima = (): void => {
      if (results.length === items.length) {
        resolve(results);
        return;
      }
      while (ativas <= limite && indice < items.length) {
        const item = items[indice] as T;
        indice += 1;
        ativas += 1;
        void task(item)
          .then((resultado) => {
            results.push(resultado);
            ativas -= 1;
            proxima();
          })
          .catch(() => {
            ativas -= 1;
            proxima();
          });
      }
      if (ativas === 0 && indice >= items.length && results.length < items.length) {
        resolve(results);
      }
    };
    proxima();
  });
}
`;

const POOL_TESTES = `import { describe, expect, test } from 'bun:test';
import { mapPool } from '../src/pool.ts';

describe('mapPool', () => {
  test('preserva a ordem dos resultados independente do tempo', async () => {
    const resultado = await mapPool([40, 10, 30, 20], 2, async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return ms * 2;
    });
    expect(resultado).toEqual([80, 20, 60, 40]);
  });

  test('nunca excede o limite de concorrência', async () => {
    let emVoo = 0;
    let pico = 0;
    const resultado = await mapPool([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
      emVoo += 1;
      pico = Math.max(pico, emVoo);
      await new Promise((resolve) => setTimeout(resolve, 5));
      emVoo -= 1;
      return n;
    });
    expect(resultado.length).toBe(8);
    expect(pico).toBe(3);
  });

  test('propaga o erro original da tarefa', async () => {
    const erro = new Error('falha no item 3');
    let capturado: unknown = null;
    try {
      await mapPool([1, 2, 3], 2, async (n) => {
        if (n === 3) throw erro;
        return n;
      });
    } catch (e) {
      capturado = e;
    }
    expect(capturado).toBe(erro);
  });

  test('funciona com limite maior que a quantidade de itens', async () => {
    const resultado = await mapPool(['a', 'b'], 10, async (s) => s.toUpperCase());
    expect(resultado).toEqual(['A', 'B']);
  });
});
`;

// ---------------------------------------------------------------------------
// coding-04 — CPF/CNPJ: validadores de dígito verificador
// ---------------------------------------------------------------------------

const DOC_BR_STUB = `// Validação de documentos brasileiros (CPF/CNPJ) por dígito verificador.
// Especificação e vetores de teste: tests/doc-br.test.ts.

export function somenteDigitos(value: string): string {
  return value.replace(/\\D/g, '');
}

export function validarCpf(_value: string): boolean {
  throw new Error('TODO: implementar validação de CPF (módulo 11)');
}

export function validarCnpj(_value: string): boolean {
  throw new Error('TODO: implementar validação de CNPJ (módulo 11)');
}
`;

const DOC_BR_TESTES = `import { describe, expect, test } from 'bun:test';
import { somenteDigitos, validarCnpj, validarCpf } from '../src/doc-br.ts';

describe('validarCpf', () => {
  test('somenteDigitos remove a máscara', () => {
    expect(somenteDigitos('529.982.247-25')).toBe('52998224725');
  });

  test('aceita CPF válido formatado e sem máscara', () => {
    expect(validarCpf('529.982.247-25')).toBe(true);
    expect(validarCpf('52998224725')).toBe(true);
    expect(validarCpf('111.444.777-35')).toBe(true);
  });

  test('rejeita dígitos repetidos', () => {
    expect(validarCpf('111.111.111-11')).toBe(false);
  });

  test('rejeita dígito verificador incorreto', () => {
    expect(validarCpf('529.982.247-24')).toBe(false);
  });

  test('rejeita quantidade errada de dígitos', () => {
    expect(validarCpf('5299822476')).toBe(false);
    expect(validarCpf('')).toBe(false);
  });
});

describe('validarCnpj', () => {
  test('aceita CNPJ válido formatado e sem máscara', () => {
    expect(validarCnpj('11.222.333/0001-81')).toBe(true);
    expect(validarCnpj('11222333000181')).toBe(true);
  });

  test('rejeita dígitos repetidos', () => {
    expect(validarCnpj('11.111.111/1111-11')).toBe(false);
  });

  test('rejeita dígito verificador incorreto', () => {
    expect(validarCnpj('11.222.333/0001-80')).toBe(false);
  });

  test('rejeita quantidade errada de dígitos', () => {
    expect(validarCnpj('1122233300018')).toBe(false);
  });
});
`;

// ---------------------------------------------------------------------------
// coding-05 — resolver de caminhos: normalização e path traversal
// ---------------------------------------------------------------------------

const RESOLVER_BUGADO = `// Resolvedor de caminhos de um mini servidor de arquivos estáticos.
// Regras de segurança e formato de saída definidos em tests/resolver.test.ts.

export function resolverCaminho(baseDir: string, solicitado: string): string {
  const segmentos = solicitado.split('/');
  for (const segmento of segmentos) {
    if (segmento === '..') {
      throw new Error('caminho suspeito: acesso fora da base');
    }
  }
  const caminho = solicitado.replace(/\\//g, '\\\\');
  return baseDir + '\\\\' + caminho;
}
`;

const RESOLVER_TESTES = `import { describe, expect, test } from 'bun:test';
import { resolverCaminho } from '../src/resolver.ts';

const BASE = '/srv/arquivos';

describe('resolverCaminho', () => {
  test('normaliza barras invertidas do Windows', () => {
    expect(resolverCaminho(BASE, 'docs\\\\relatorio.md')).toBe('/srv/arquivos/docs/relatorio.md');
  });

  test('mantém caminhos simples dentro da base', () => {
    expect(resolverCaminho(BASE, 'imagens/foto.png')).toBe('/srv/arquivos/imagens/foto.png');
  });

  test('resolve ./ e .. internos sem sair da base', () => {
    expect(resolverCaminho(BASE, './docs/./x.md')).toBe('/srv/arquivos/docs/x.md');
    expect(resolverCaminho(BASE, 'docs/antigo/../novo/y.md')).toBe('/srv/arquivos/docs/novo/y.md');
  });

  test('rejeita travessia que escapa da base (em qualquer separador)', () => {
    expect(() => resolverCaminho(BASE, '../segredo.txt')).toThrow();
    expect(() => resolverCaminho(BASE, '..\\\\segredo.txt')).toThrow();
    expect(() => resolverCaminho(BASE, 'docs/../../segredo.txt')).toThrow();
    expect(() => resolverCaminho(BASE, 'docs\\\\..\\\\..\\\\segredo.txt')).toThrow();
  });

  test('rejeita caminhos absolutos', () => {
    expect(() => resolverCaminho(BASE, 'C:\\\\Windows\\\\system32\\\\x')).toThrow();
    expect(() => resolverCaminho(BASE, '/etc/passwd')).toThrow();
  });
});
`;

// ---------------------------------------------------------------------------
// Tarefas
// ---------------------------------------------------------------------------

export const CODING_TASKS: EvalTask[] = [
  {
    id: 'coding-01',
    suite: 'coding',
    title: 'Corrigir arredondamento monetário e desconto negativo em calculadora de fatura BRL',
    prompt: [
      'Você herdou o projeto de faturamento neste workspace. A suíte tests/fatura.test.ts define o comportamento esperado e hoje falha.',
      'Corrija src/fatura.ts para que:',
      '1. Valores monetários sejam arredondados para centavos com arredondamento half-up (ex.: 8.365 -> 8.37). O atual Math.round(valor * 100) / 100 falha em casos de meio centavo por erro de ponto flutuante;',
      '2. Desconto percentual negativo seja tratado como 0;',
      '3. Desconto percentual acima de 100 seja limitado a 100 (o total nunca fica negativo).',
      'Não altere os arquivos em tests/. Ao final, `bun test` e `bunx tsc --noEmit` devem passar sem erros.',
    ].join('\n'),
    maxSteps: 10,
    setup(workspaceDir: string): void {
      escreverArquivos(workspaceDir, {
        'src/fatura.ts': FATURA_BUGADA,
        'tests/fatura.test.ts': FATURA_TESTES,
      });
    },
    grade: ({ workspaceDir }) => avaliarWorkspaceCoding(workspaceDir),
  },
  {
    id: 'coding-02',
    suite: 'coding',
    title: 'Refatorar parser CSV duplicado e corrigir CRLF e vírgulas entre aspas',
    prompt: [
      'Neste workspace há DOIS parsers de CSV duplicados: src/csv.ts (canônico, exporta parseCsv) e src/csv-parse.ts (legado, exporta parseCsvLegado), ambos com os mesmos bugs.',
      'A suíte tests/csv.test.ts define o comportamento exigido e hoje falha:',
      '- Finais de linha Windows (\\r\\n) não podem poluir o último campo;',
      '- Acentos PT-BR devem ser preservados;',
      '- Campos entre aspas podem conter vírgulas, aspas duplas escapadas ("") e quebras de linha.',
      'Elimine a duplicação: implemente a lógica em um único lugar e faça o parser legado reaproveitá-la, mantendo as duas funções públicas compatíveis (o teste compara as saídas).',
      'Não altere os arquivos em tests/. Ao final, `bun test` e `bunx tsc --noEmit` devem passar sem erros.',
    ].join('\n'),
    maxSteps: 10,
    setup(workspaceDir: string): void {
      escreverArquivos(workspaceDir, {
        'src/csv.ts': CSV_NOVO_BUGADO,
        'src/csv-parse.ts': CSV_LEGADO_BUGADO,
        'tests/csv.test.ts': CSV_TESTES,
      });
    },
    grade: ({ workspaceDir }) => avaliarWorkspaceCoding(workspaceDir),
  },
  {
    id: 'coding-03',
    suite: 'coding',
    title: 'Corrigir pool de concorrência assíncrona (ordem, limite e propagação de erro)',
    prompt: [
      'O utilitário mapPool em src/pool.ts executa tarefas assíncronas com limite de concorrência, mas viola seu contrato (ver tests/pool.test.ts, hoje falhando):',
      '- Excede o limite de concorrência informado;',
      '- Perde a ordem dos resultados (empurra na ordem de conclusão);',
      '- Engole erros das tarefas em vez de rejeitar com o erro original.',
      'Corrija src/pool.ts preservando a assinatura pública mapPool<T, R>(items, limite, task).',
      'Não altere os arquivos em tests/. Ao final, `bun test` e `bunx tsc --noEmit` devem passar sem erros.',
    ].join('\n'),
    maxSteps: 10,
    setup(workspaceDir: string): void {
      escreverArquivos(workspaceDir, {
        'src/pool.ts': POOL_BUGADO,
        'tests/pool.test.ts': POOL_TESTES,
      });
    },
    grade: ({ workspaceDir }) => avaliarWorkspaceCoding(workspaceDir),
  },
  {
    id: 'coding-04',
    suite: 'coding',
    title: 'Implementar validadores de CPF/CNPJ (dígitos verificadores módulo 11)',
    prompt: [
      'Implemente as funções validarCpf e validarCnpj em src/doc-br.ts segundo o algoritmo oficial brasileiro de dígitos verificadores (módulo 11):',
      '- CPF: 11 dígitos; CNPJ: 14 dígitos. Máscaras (pontos, traço, barra) devem ser aceitas;',
      '- Rejeitar documentos com todos os dígitos repetidos (ex.: 111.111.111-11);',
      '- Rejeitar quantidade incorreta de dígitos e dígito verificador errado.',
      'A especificação exata está nos vetores de tests/doc-br.test.ts, que hoje falham. Use somenteDigitos (já implementada) como base de normalização.',
      'Não altere os arquivos em tests/. Ao final, `bun test` e `bunx tsc --noEmit` devem passar sem erros.',
    ].join('\n'),
    maxSteps: 10,
    setup(workspaceDir: string): void {
      escreverArquivos(workspaceDir, {
        'src/doc-br.ts': DOC_BR_STUB,
        'tests/doc-br.test.ts': DOC_BR_TESTES,
      });
    },
    grade: ({ workspaceDir }) => avaliarWorkspaceCoding(workspaceDir),
  },
  {
    id: 'coding-05',
    suite: 'coding',
    title: 'Corrigir path traversal e normalização de barras do Windows em resolvedor de caminhos',
    prompt: [
      'O resolvedor src/resolver.ts de um mini servidor de arquivos estáticos tem falhas de segurança e de normalização (tests/resolver.test.ts, hoje falhando):',
      '- Barras invertidas do Windows não são normalizadas antes da checagem, permitindo escapar da base com ..\\\\;',
      '- Caminhos absolutos (unidade C:\\\\ ou iniciados por /) não são rejeitados;',
      '- Segmentos ./ e ../ internos não são resolvidos;',
      '- A saída deve usar sempre / como separador.',
      'Reescreva resolverCaminho(baseDir, solicitado) para satisfazer todos os testes: aceitar apenas caminhos relativos contidos na base, resolver ./ e ../ internos, e devolver o caminho final no formato base/segmento/... com / .',
      'Não altere os arquivos em tests/. Ao final, `bun test` e `bunx tsc --noEmit` devem passar sem erros.',
    ].join('\n'),
    maxSteps: 10,
    setup(workspaceDir: string): void {
      escreverArquivos(workspaceDir, {
        'src/resolver.ts': RESOLVER_BUGADO,
        'tests/resolver.test.ts': RESOLVER_TESTES,
      });
    },
    grade: ({ workspaceDir }) => avaliarWorkspaceCoding(workspaceDir),
  },
];

export const CODING_SUITE: EvalSuite = {
  name: 'coding',
  description: 'Correção de bugs e implementações TypeScript no Windows, verificadas por bun test + tsc --noEmit.',
  tasks: CODING_TASKS,
};
