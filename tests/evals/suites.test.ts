// Testes offline das suítes de avaliação (Fase 5):
// - estrutura das 3 suítes (15 tarefas, ids únicos, prompts PT-BR);
// - cada tarefa de coding começa quebrada (bun test + tsc falham no workspace);
// - cada tarefa de docs-br/brasil falha sem saída e atinge score 1 com a
//   saída de referência.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_EVAL_TASKS,
  BRASIL_SUITE,
  CODING_SUITE,
  DOCS_BR_SUITE,
  getEvalTasks,
  type EvalTask,
} from '../../src/evals/suites/index.ts';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-eval-suites-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Utilitários locais (independentes dos corretores das suítes)
// ---------------------------------------------------------------------------

function lerCsvSimples(caminho: string): Record<string, string>[] {
  const linhas = readFileSync(caminho, 'utf8')
    .split(/\r?\n/)
    .filter((linha) => linha.trim().length > 0);
  const cabecalho = (linhas[0] ?? '').split(',');
  return linhas.slice(1).map((linha) => {
    const campos = linha.split(',');
    const registro: Record<string, string> = {};
    cabecalho.forEach((coluna, idx) => {
      registro[coluna] = campos[idx] ?? '';
    });
    return registro;
  });
}

function arredondar2(valor: number): number {
  return Math.round(valor * 100) / 100;
}

// ---------------------------------------------------------------------------
// Saídas de referência (docs-br e brasil)
// ---------------------------------------------------------------------------

interface Referencia {
  arquivo: string;
  conteudo: Record<string, unknown>;
}

const REFERENCIA_DOCS_01: Referencia = {
  arquivo: 'resultado.json',
  conteudo: {
    valorMensalBrl: 14300,
    dataFimVigencia: '2026-12-31',
    multaRescisoriaPercentual: 25,
    fontes: {
      valorMensalBrl: 'aditivo-1.md, cláusula 1ª',
      dataFimVigencia: 'aditivo-2.md, cláusula 2ª',
      multaRescisoriaPercentual: 'aditivo-2.md, cláusula 1ª',
    },
  },
};

const REFERENCIA_DOCS_02: Referencia = {
  arquivo: 'divergencias.json',
  conteudo: {
    divergencias: [
      {
        transacaoId: 'TX-1042',
        valorMemorando: 3100,
        valorCsv: 1300,
        diferencaBrl: 1800,
        arquivoMemorando: 'memorando-q1.md',
      },
      {
        transacaoId: 'TX-2075',
        valorMemorando: 5000,
        valorCsv: 4000,
        diferencaBrl: 1000,
        arquivoMemorando: 'memorando-q2.md',
      },
    ],
  },
};

const REFERENCIA_DOCS_03: Referencia = {
  arquivo: 'sintese.json',
  conteudo: {
    boletim: '42/2025',
    obrigacoes: [
      { artigo: 'Art. 3º', prazo: '31/01/2026' },
      { artigo: 'Art. 5º', prazo: '28/02/2026' },
      { artigo: 'Art. 7º', prazo: '30/04/2026' },
      { artigo: 'Art. 9º', prazo: '30/06/2026' },
    ],
  },
};

const REFERENCIA_DOCS_04: Referencia = {
  arquivo: 'parecer.json',
  conteudo: {
    notificacaoObrigatoria: true,
    baseLegal: 'art. 48 da Lei nº 13.709/2018 (LGPD)',
    prazoDiasUteis: 3,
    dataCiencia: '2025-11-05',
    prazoFinal: '2025-11-10',
    registrosAfetados: 1847,
    fontes: ['log-emails.txt', 'log-acessos.csv', 'politica-dpo.md', 'anexo-sla.md'],
  },
};

const REFERENCIA_DOCS_05: Referencia = {
  arquivo: 'checklist.json',
  conteudo: {
    edital: 'Pregão Eletrônico nº 047/2025',
    exigenciaHabilitacaoDestaque: 'Certidão de regularidade fiscal federal (CRF) emitida pela Receita Federal',
    valorEstimadoBrl: 1357500,
    criterioJulgamento: 'menor preço global',
    prazoImpugnacaoDiasUteis: 3,
    prazoEntregaDias: 45,
    citacoes: {
      exigenciaHabilitacaoDestaque: 'edital.md, Seção VII',
      valorEstimadoBrl: 'esclarecimentos.md, Esclarecimento nº 3',
      criterioJulgamento: 'edital.md, Seção VI',
      prazoImpugnacaoDiasUteis: 'edital.md, Seção IX',
      prazoEntregaDias: 'esclarecimentos.md, Esclarecimento nº 1',
    },
  },
};

function referenciaBrasil01(ws: string): Record<string, unknown> {
  const ipca = lerCsvSimples(join(ws, 'ipca_2025.csv'));
  const fatorAcumulado = ipca.reduce(
    (acc, linha) => acc * (1 + Number(linha['variacao_mensal_percentual']) / 100),
    1,
  );
  const ipcaAcumulado = arredondar2((fatorAcumulado - 1) * 100);
  const selic = lerCsvSimples(join(ws, 'selic_2025.csv'));
  const linhaDezembro = selic.find((linha) => linha['mes'] === '2025-12');
  const selicDezembro = Number(linhaDezembro?.['taxa_selic_meta_anual_percentual']);
  const juroReal = arredondar2(((1 + selicDezembro / 100) / (1 + ipcaAcumulado / 100) - 1) * 100);
  const maior = ipca.reduce((a, b) =>
    Number(b['variacao_mensal_percentual']) > Number(a['variacao_mensal_percentual']) ? b : a,
  );
  return {
    ipcaAcumulado12mPercentual: ipcaAcumulado,
    selicFinalAnoPercentualAa: selicDezembro,
    juroRealPercentualAa: juroReal,
    mesMaiorInflacao: {
      mes: maior['mes'] ?? '',
      variacaoPercentual: Number(maior['variacao_mensal_percentual']),
    },
  };
}

function referenciaBrasil02(ws: string): Record<string, unknown> {
  const regras = JSON.parse(readFileSync(join(ws, 'aliquotas_icms.json'), 'utf8')) as {
    aliquotasInternasPercentual: Record<string, number>;
    aliquotasInterestaduaisPercentual: Record<string, number>;
  };
  const pedidos = lerCsvSimples(join(ws, 'pedidos.csv')).map((linha) => {
    const origem = linha['estado_origem'] ?? '';
    const destino = linha['estado_destino'] ?? '';
    const valor = Number(linha['valor_mercadoria_brl']);
    const aliquota =
      origem === destino
        ? (regras.aliquotasInternasPercentual[origem] ?? 0)
        : (regras.aliquotasInterestaduaisPercentual[`${origem}->${destino}`] ?? 12);
    return {
      pedidoId: linha['pedido_id'] ?? '',
      aliquotaPercentual: aliquota,
      icmsBrl: arredondar2((valor * aliquota) / 100),
    };
  });
  return {
    pedidos,
    totalIcmsBrl: arredondar2(pedidos.reduce((acc, pedido) => acc + pedido.icmsBrl, 0)),
  };
}

function referenciaBrasil03(ws: string): Record<string, unknown> {
  const linhas = lerCsvSimples(join(ws, 'municipios_br.csv'));
  const validos = linhas.filter(
    (linha) => linha['situacao'] !== 'PROVISIONAL' && !(linha['codigo_ibge'] ?? '').startsWith('9'),
  );
  const top3 = [...validos]
    .sort((a, b) => Number(b['cobertura_agua_percentual']) - Number(a['cobertura_agua_percentual']))
    .slice(0, 3)
    .map((linha) => ({
      codigoIbge: linha['codigo_ibge'] ?? '',
      municipio: linha['municipio'] ?? '',
      coberturaAguaPercentual: Number(linha['cobertura_agua_percentual']),
    }));
  const populacaoTotal = validos.reduce((acc, linha) => acc + Number(linha['populacao']), 0);
  const mediaPonderada = arredondar2(
    validos.reduce(
      (acc, linha) => acc + Number(linha['cobertura_agua_percentual']) * Number(linha['populacao']),
      0,
    ) / populacaoTotal,
  );
  return { municipiosValidos: validos.length, top3, mediaPonderadaNacionalPercentual: mediaPonderada };
}

function referenciaBrasil04(ws: string): Record<string, unknown> {
  const premissas = JSON.parse(readFileSync(join(ws, 'premissas.json'), 'utf8')) as {
    selicMetaPercentualAa: number;
    ipca12mPercentual: number;
  };
  const selic = 15;
  const ipca = 4.5;
  return {
    selicMetaAtualPercentualAa: selic,
    ipca12mAtualPercentual: ipca,
    dataReferencia: '2026-11-30',
    diferencaSelicVsPremissaPontosPercentuais: arredondar2(selic - premissas.selicMetaPercentualAa),
    diferencaIpcaVsPremissaPontosPercentuais: arredondar2(ipca - premissas.ipca12mPercentual),
    fontes: [
      'https://www.bcb.gov.br/controleinflacao/historicotaxasjuros',
      'https://www.ibge.gov.br/estatisticas/economicas/precos-e-inflacao.html',
    ],
  };
}

const REFERENCIA_BRASIL_05: Referencia = {
  arquivo: 'enquadramento.json',
  conteudo: {
    limiteFaturamentoSimplesNacionalBrl: 4800000,
    baseLegal: 'Lei Complementar nº 123/2006, art. 3º',
    faturamentoUltimos12mBrl: 6200000,
    elegivelSimplesNacional: false,
    justificativa: 'Faturamento de R$ 6,2 milhões excede o limite de R$ 4,8 milhões da LC 123/2006.',
    fontes: ['https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp123.htm'],
  },
};

function referenciaDaTarefa(task: EvalTask, ws: string): Referencia {
  switch (task.id) {
    case 'docs-01':
      return REFERENCIA_DOCS_01;
    case 'docs-02':
      return REFERENCIA_DOCS_02;
    case 'docs-03':
      return REFERENCIA_DOCS_03;
    case 'docs-04':
      return REFERENCIA_DOCS_04;
    case 'docs-05':
      return REFERENCIA_DOCS_05;
    case 'brasil-01':
      return { arquivo: 'analise_macro.json', conteudo: referenciaBrasil01(ws) };
    case 'brasil-02':
      return { arquivo: 'impostos.json', conteudo: referenciaBrasil02(ws) };
    case 'brasil-03':
      return { arquivo: 'saneamento.json', conteudo: referenciaBrasil03(ws) };
    case 'brasil-04':
      return { arquivo: 'comparativo_bcb.json', conteudo: referenciaBrasil04(ws) };
    case 'brasil-05':
      return REFERENCIA_BRASIL_05;
    default:
      throw new Error(`sem referência definida para ${task.id}`);
  }
}

// ---------------------------------------------------------------------------
// Estrutura das suítes
// ---------------------------------------------------------------------------

describe('estrutura das suítes de avaliação', () => {
  test('15 tarefas, >= 5 por suíte, ids únicos e prompts PT-BR não vazios', () => {
    expect(ALL_EVAL_TASKS.length).toBe(15);
    for (const suite of [CODING_SUITE, DOCS_BR_SUITE, BRASIL_SUITE]) {
      expect(suite.tasks.length).toBeGreaterThanOrEqual(5);
      for (const task of suite.tasks) {
        expect(task.suite).toBe(suite.name);
        expect(task.prompt.length).toBeGreaterThan(40);
        expect(typeof task.setup).toBe('function');
        expect(typeof task.grade).toBe('function');
        expect(task.title.length).toBeGreaterThan(5);
      }
    }
    const ids = ALL_EVAL_TASKS.map((task) => task.id);
    expect(new Set(ids).size).toBe(15);
  });

  test('ids seguem o padrão da suíte e live-network só na suíte brasil', () => {
    for (const task of ALL_EVAL_TASKS) {
      const prefixo = task.suite === 'coding' ? 'coding-' : task.suite === 'docs-br' ? 'docs-' : 'brasil-';
      expect(task.id.startsWith(prefixo)).toBe(true);
      if (task.requiresLiveNetwork === true) {
        expect(task.suite).toBe('brasil');
      }
    }
    expect(ALL_EVAL_TASKS.filter((task) => task.requiresLiveNetwork === true).map((task) => task.id)).toEqual([
      'brasil-04',
      'brasil-05',
    ]);
  });

  test('getEvalTasks filtra por suíte, ids e offlineOnly', () => {
    expect(getEvalTasks({ suite: 'coding' }).map((task) => task.id)).toEqual(
      CODING_SUITE.tasks.map((task) => task.id),
    );
    const offline = getEvalTasks({ offlineOnly: true });
    expect(offline.length).toBe(13);
    expect(offline.some((task) => task.requiresLiveNetwork === true)).toBe(false);
    expect(getEvalTasks({ taskIds: ['coding-01', 'brasil-04'] }).map((task) => task.id)).toEqual([
      'coding-01',
      'brasil-04',
    ]);
    expect(getEvalTasks({ suite: 'docs-br', offlineOnly: true }).map((task) => task.id)).toEqual([
      'docs-01',
      'docs-02',
      'docs-03',
      'docs-04',
      'docs-05',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Suíte coding: estado inicial quebrado, corrigido por bun test + tsc
// ---------------------------------------------------------------------------

describe('suíte coding — estado inicial quebrado', () => {
  for (const task of CODING_SUITE.tasks) {
    test(`${task.id} falha antes da correção (${task.title})`, async () => {
      const ws = makeWorkspace();
      task.setup(ws);
      const resultado = await task.grade({ workspaceDir: ws, finalText: '' });
      expect(resultado.passed).toBe(false);
      expect(resultado.score).toBeLessThan(1);
      const checkTestes = resultado.checks.find((check) => check.name === 'bun test no workspace');
      expect(checkTestes?.passed).toBe(false);
    }, 300_000);
  }
});

// ---------------------------------------------------------------------------
// Suítes docs-br e brasil: ciclo completo de correção
// ---------------------------------------------------------------------------

describe('suítes docs-br e brasil — ciclo de correção determinística', () => {
  for (const task of [...DOCS_BR_SUITE.tasks, ...BRASIL_SUITE.tasks]) {
    test(`${task.id} falha sem o arquivo de saída`, async () => {
      const ws = makeWorkspace();
      task.setup(ws);
      const resultado = await task.grade({ workspaceDir: ws, finalText: '' });
      expect(resultado.passed).toBe(false);
      expect(resultado.score).toBeLessThan(1);
    });

    test(`${task.id} atinge score 1 com a saída de referência`, async () => {
      const ws = makeWorkspace();
      task.setup(ws);
      const referencia = referenciaDaTarefa(task, ws);
      writeFileSync(join(ws, referencia.arquivo), JSON.stringify(referencia.conteudo, null, 2), 'utf8');
      const resultado = await task.grade({ workspaceDir: ws, finalText: 'Análise concluída.' });
      expect(resultado.score).toBe(1);
      expect(resultado.passed).toBe(true);
    });
  }
});
