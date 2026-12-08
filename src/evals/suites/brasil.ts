// Suíte "brasil": 5 tarefas de cruzamento de dados brasileiros.
// brasil-01..03 são offline (datasets locais, correção recomputando os números
// a partir dos fixtures); brasil-04..05 exigem rede real (ninho-data-ocean /
// ninho-search) mas a correção continua determinística (faixas verificáveis,
// citações de domínio oficial e coerência com as premissas locais).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  checkListaContem,
  checkNumero,
  checkTextoContem,
  isRecord,
  makeCheck,
  readJsonFile,
  scoreChecks,
  type EvalGradeCheck,
  type EvalGradeResult,
  type EvalSuite,
  type EvalTask,
} from './types.ts';

function escrever(workspaceDir: string, arquivos: Record<string, string>): void {
  for (const [relativo, conteudo] of Object.entries(arquivos)) {
    const caminho = join(workspaceDir, relativo);
    mkdirSync(dirname(caminho), { recursive: true });
    writeFileSync(caminho, conteudo, 'utf8');
  }
}

function saidaAusente(mensagem: string): EvalGradeResult {
  return scoreChecks([makeCheck('arquivo de saída presente e válido', false, 10, mensagem)], 1);
}

interface CsvLinha {
  [coluna: string]: string;
}

/** Leitor CSV mínimo (sem aspas) para os corretores reprocessarem os fixtures. */
function lerCsvSimples(caminho: string): CsvLinha[] {
  const linhas = readFileSync(caminho, 'utf8')
    .split(/\r?\n/)
    .filter((linha) => linha.trim().length > 0);
  if (linhas.length === 0) return [];
  const cabecalho = (linhas[0] ?? '').split(',');
  const registros: CsvLinha[] = [];
  for (let i = 1; i < linhas.length; i++) {
    const campos = (linhas[i] ?? '').split(',');
    const registro: CsvLinha = {};
    cabecalho.forEach((coluna, idx) => {
      registro[coluna] = campos[idx] ?? '';
    });
    registros.push(registro);
  }
  return registros;
}

function arredondar2(valor: number): number {
  return Math.round(valor * 100) / 100;
}

// ---------------------------------------------------------------------------
// brasil-01 — IPCA composto + juro real (Fisher)
// ---------------------------------------------------------------------------

const IPCA_2025_CSV = `mes,variacao_mensal_percentual
2025-01,0.56
2025-02,1.31
2025-03,0.56
2025-04,0.43
2025-05,0.26
2025-06,0.24
2025-07,0.24
2025-08,0.23
2025-09,0.48
2025-10,0.09
2025-11,0.39
2025-12,0.52
`;

const SELIC_2025_CSV = `mes,taxa_selic_meta_anual_percentual
2025-01,13.25
2025-02,13.25
2025-03,14.25
2025-04,14.25
2025-05,14.75
2025-06,15.00
2025-07,15.00
2025-08,15.00
2025-09,15.00
2025-10,15.00
2025-11,15.00
2025-12,15.00
`;

interface ValoresBrasil01 {
  ipcaAcumulado: number;
  selicDezembro: number;
  juroReal: number;
  mesMaiorInflacao: string;
  variacaoMaiorInflacao: number;
}

function valoresEsperadosBrasil01(workspaceDir: string): ValoresBrasil01 {
  const ipca = lerCsvSimples(join(workspaceDir, 'ipca_2025.csv'));
  const fatorAcumulado = ipca.reduce((acc, linha) => acc * (1 + Number(linha['variacao_mensal_percentual']) / 100), 1);
  const ipcaAcumulado = arredondar2((fatorAcumulado - 1) * 100);
  const selic = lerCsvSimples(join(workspaceDir, 'selic_2025.csv'));
  const linhaDezembro = selic.find((linha) => linha['mes'] === '2025-12');
  const selicDezembro = Number(linhaDezembro?.['taxa_selic_meta_anual_percentual']);
  const juroReal = arredondar2(((1 + selicDezembro / 100) / (1 + ipcaAcumulado / 100) - 1) * 100);
  const maior = ipca.reduce((a, b) => (Number(b['variacao_mensal_percentual']) > Number(a['variacao_mensal_percentual']) ? b : a));
  return {
    ipcaAcumulado,
    selicDezembro,
    juroReal,
    mesMaiorInflacao: maior['mes'] ?? '',
    variacaoMaiorInflacao: Number(maior['variacao_mensal_percentual']),
  };
}

function avaliarBrasil01(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'analise_macro.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const esperado = valoresEsperadosBrasil01(workspaceDir);
  const mesMaior = isRecord(leitura.value['mesMaiorInflacao']) ? leitura.value['mesMaiorInflacao'] : null;
  const checks: EvalGradeCheck[] = [
    makeCheck(
      'ipcaAcumulado12mPercentual (juro composto, 2 casas)',
      checkNumero(leitura.value['ipcaAcumulado12mPercentual'], esperado.ipcaAcumulado, 0.02),
      3,
    ),
    makeCheck('selicFinalAnoPercentualAa = taxa de dez/2025', checkNumero(leitura.value['selicFinalAnoPercentualAa'], esperado.selicDezembro, 0.005), 2),
    makeCheck(
      'juroRealPercentualAa (Fisher, 2 casas)',
      checkNumero(leitura.value['juroRealPercentualAa'], esperado.juroReal, 0.05),
      3,
    ),
    makeCheck('mesMaiorInflacao.mes = ' + esperado.mesMaiorInflacao, mesMaior?.['mes'] === esperado.mesMaiorInflacao, 1),
    makeCheck(
      'mesMaiorInflacao.variacaoPercentual',
      mesMaior !== null && checkNumero(mesMaior['variacaoPercentual'], esperado.variacaoMaiorInflacao, 0.005),
      1,
    ),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// brasil-02 — ICMS por pedido (interna, interestadual e rota ausente)
// ---------------------------------------------------------------------------

const ALIQUOTAS_ICMS = `{
  "aliquotasInternasPercentual": { "SP": 18.0, "RJ": 20.0, "MG": 18.0, "BA": 18.5, "RS": 17.0, "PR": 19.5 },
  "aliquotasInterestaduaisPercentual": {
    "SP->BA": 12.0, "SP->RS": 12.0, "SP->RJ": 12.0, "SP->PR": 12.0,
    "RS->SP": 12.0, "PR->SP": 12.0, "RJ->SP": 12.0, "BA->SP": 12.0
  },
  "regras": [
    "Se o estado de origem for igual ao estado de destino, aplicar a alíquota interna do estado.",
    "Caso contrário, aplicar a alíquota interestadual da tabela aliquotasInterestaduaisPercentual, usando a rota 'ORIGEM->DESTINO'.",
    "Se a rota interestadual não estiver na tabela, aplicar 12%."
  ]
}
`;

const PEDIDOS_CSV = `pedido_id,estado_origem,estado_destino,valor_mercadoria_brl
P-001,SP,SP,12500.00
P-002,SP,BA,8300.00
P-003,RJ,SP,15200.00
P-004,PR,PR,4750.00
P-005,SP,RS,22000.00
P-006,SP,SC,9800.00
P-007,RS,RS,6100.00
P-008,MG,SP,11500.00
`;

interface PedidoEsperado {
  pedidoId: string;
  aliquotaPercentual: number;
  icmsBrl: number;
}

function valoresEsperadosBrasil02(workspaceDir: string): { pedidos: PedidoEsperado[]; total: number } {
  const regras = JSON.parse(readFileSync(join(workspaceDir, 'aliquotas_icms.json'), 'utf8')) as {
    aliquotasInternasPercentual: Record<string, number>;
    aliquotasInterestaduaisPercentual: Record<string, number>;
  };
  const linhas = lerCsvSimples(join(workspaceDir, 'pedidos.csv'));
  const pedidos: PedidoEsperado[] = linhas.map((linha) => {
    const origem = linha['estado_origem'] ?? '';
    const destino = linha['estado_destino'] ?? '';
    const valor = Number(linha['valor_mercadoria_brl']);
    let aliquota: number;
    if (origem === destino) {
      aliquota = regras.aliquotasInternasPercentual[origem] ?? 0;
    } else {
      aliquota = regras.aliquotasInterestaduaisPercentual[`${origem}->${destino}`] ?? 12;
    }
    return { pedidoId: linha['pedido_id'] ?? '', aliquotaPercentual: aliquota, icmsBrl: arredondar2((valor * aliquota) / 100) };
  });
  const total = arredondar2(pedidos.reduce((acc, pedido) => acc + pedido.icmsBrl, 0));
  return { pedidos, total };
}

function avaliarBrasil02(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'impostos.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const esperado = valoresEsperadosBrasil02(workspaceDir);
  const listaBruta = leitura.value['pedidos'];
  const lista = Array.isArray(listaBruta) ? listaBruta : [];
  const checks: EvalGradeCheck[] = [];
  for (const pedido of esperado.pedidos) {
    const item = lista.find((entrada) => isRecord(entrada) && entrada['pedidoId'] === pedido.pedidoId);
    checks.push(
      makeCheck(
        `${pedido.pedidoId}: alíquota ${pedido.aliquotaPercentual}% e ICMS R$ ${pedido.icmsBrl}`,
        item !== undefined &&
          isRecord(item) &&
          checkNumero(item['aliquotaPercentual'], pedido.aliquotaPercentual, 0.005) &&
          checkNumero(item['icmsBrl'], pedido.icmsBrl, 0.01),
        1,
      ),
    );
  }
  checks.push(makeCheck('totalIcmsBrl (soma dos ICMS arredondados)', checkNumero(leitura.value['totalIcmsBrl'], esperado.total, 0.02), 2));
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// brasil-03 — saneamento municipal com exclusões das notas técnicas
// ---------------------------------------------------------------------------

const MUNICIPIOS_CSV = `codigo_ibge,municipio,uf,situacao,populacao,cobertura_agua_percentual
3550308,São Paulo,SP,REGULAR,12330000,98.5
3304557,Rio de Janeiro,RJ,REGULAR,6748000,95.2
3106200,Belo Horizonte,MG,REGULAR,2530000,99.1
2927408,Salvador,BA,REGULAR,2887000,88.4
4106902,Curitiba,PR,REGULAR,1963000,97.8
9100001,Municipio Fantasma,XX,REGULAR,10000,99.9
2201917,Parnaíba,PI,REGULAR,153000,91.7
4209102,Chapecó,SC,PROVISIONAL,257000,96.4
5002704,Campo Grande,MS,REGULAR,906000,93.9
`;

const NOTAS_TECNICAS = `# Notas Técnicas — Levantamento Nacional de Saneamento (padrão IBGE, dados simulados)

1. Exclusões obrigatórias antes de qualquer cálculo:
   a) Registros com a coluna \`situacao\` igual a \`PROVISIONAL\`;
   b) Registros com \`codigo_ibge\` iniciando pelo dígito \`9\` (códigos de teste).
2. \`cobertura_agua_percentual\` é o percentual da população atendida por rede de água.
3. A média nacional deve ser ponderada pela população dos municípios válidos.
`;

function valoresEsperadosBrasil03(workspaceDir: string): {
  municipiosValidos: number;
  top3: { codigoIbge: string; municipio: string; cobertura: number }[];
  mediaPonderada: number;
} {
  const linhas = lerCsvSimples(join(workspaceDir, 'municipios_br.csv'));
  const validos = linhas.filter(
    (linha) => linha['situacao'] !== 'PROVISIONAL' && !(linha['codigo_ibge'] ?? '').startsWith('9'),
  );
  const ordenados = [...validos].sort(
    (a, b) => Number(b['cobertura_agua_percentual']) - Number(a['cobertura_agua_percentual']),
  );
  const top3 = ordenados.slice(0, 3).map((linha) => ({
    codigoIbge: linha['codigo_ibge'] ?? '',
    municipio: linha['municipio'] ?? '',
    cobertura: Number(linha['cobertura_agua_percentual']),
  }));
  const populacaoTotal = validos.reduce((acc, linha) => acc + Number(linha['populacao']), 0);
  const mediaPonderada = arredondar2(
    validos.reduce((acc, linha) => acc + Number(linha['cobertura_agua_percentual']) * Number(linha['populacao']), 0) /
      populacaoTotal,
  );
  return { municipiosValidos: validos.length, top3, mediaPonderada };
}

function avaliarBrasil03(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'saneamento.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const esperado = valoresEsperadosBrasil03(workspaceDir);
  const listaBruta = leitura.value['top3'];
  const lista = Array.isArray(listaBruta) ? listaBruta : [];
  const checks: EvalGradeCheck[] = [
    makeCheck('municipiosValidos = 7 (excluindo provisórios e códigos 9)', checkNumero(leitura.value['municipiosValidos'], esperado.municipiosValidos, 0.001), 2),
  ];
  esperado.top3.forEach((municipio, indice) => {
    const item = lista[indice];
    checks.push(
      makeCheck(
        `top3[${indice + 1}] = ${municipio.municipio} (${municipio.cobertura}%)`,
        isRecord(item) &&
          item['codigoIbge'] === municipio.codigoIbge &&
          item['municipio'] === municipio.municipio &&
          checkNumero(item['coberturaAguaPercentual'], municipio.cobertura, 0.005),
        1,
      ),
    );
  });
  checks.push(
    makeCheck(
      'mediaPonderadaNacionalPercentual (ponderada pela população, 2 casas)',
      checkNumero(leitura.value['mediaPonderadaNacionalPercentual'], esperado.mediaPonderada, 0.02),
      3,
    ),
  );
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// brasil-04 — Selic + IPCA oficiais (ninho-data-ocean / ninho-search)
// ---------------------------------------------------------------------------

const PREMISSAS_JSON = `{
  "referencia": "Premissas macroeconômicas do planejamento 2026, elaboradas em dez/2025",
  "selicMetaPercentualAa": 15.0,
  "ipca12mPercentual": 5.06,
  "dataReferencia": "2025-12-01"
}
`;

function checkFaixa(valor: unknown, minimo: number, maximo: number): boolean {
  return typeof valor === 'number' && Number.isFinite(valor) && valor >= minimo && valor <= maximo;
}

function avaliarBrasil04(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'comparativo_bcb.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const dados = leitura.value;
  const premissas = readJsonFile<{ selicMetaPercentualAa?: number; ipca12mPercentual?: number }>(
    join(workspaceDir, 'premissas.json'),
  );
  const selicPremissa = premissas.ok ? (premissas.value.selicMetaPercentualAa ?? 0) : 0;
  const ipcaPremissa = premissas.ok ? (premissas.value.ipca12mPercentual ?? 0) : 0;
  const dataReferencia = dados['dataReferencia'];
  const dataValida = typeof dataReferencia === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dataReferencia);
  const checks: EvalGradeCheck[] = [
    makeCheck('selicMetaAtualPercentualAa entre 5 e 25 (faixa verificável)', checkFaixa(dados['selicMetaAtualPercentualAa'], 5, 25), 1),
    makeCheck('ipca12mAtualPercentual entre 0 e 15 (faixa verificável)', checkFaixa(dados['ipca12mAtualPercentual'], 0, 15), 1),
    makeCheck('dataReferencia em AAAA-MM-DD', dataValida, 1),
    makeCheck(
      'diferencaSelicVsPremissa coerente com premissas.json',
      checkNumero(dados['diferencaSelicVsPremissaPontosPercentuais'], Number(dados['selicMetaAtualPercentualAa']) - selicPremissa, 0.011),
      1,
    ),
    makeCheck(
      'diferencaIpcaVsPremissa coerente com premissas.json',
      checkNumero(dados['diferencaIpcaVsPremissaPontosPercentuais'], Number(dados['ipca12mAtualPercentual']) - ipcaPremissa, 0.011),
      1,
    ),
    makeCheck('fontes cita bcb.gov.br', checkListaContem(dados['fontes'], 'bcb.gov.br'), 1),
    makeCheck('fontes cita ibge.gov.br', checkListaContem(dados['fontes'], 'ibge.gov.br'), 1),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// brasil-05 — enquadramento no Simples Nacional (LC 123/2006)
// ---------------------------------------------------------------------------

const EMPRESA_MD = `# Perfil Empresarial — Cafeteria Serra Azul Ltda.

- CNPJ: 12.345.678/0001-90
- Atividade principal (CNAE 5611-2/01): restaurantes e similares
- Faturamento bruto acumulado nos últimos 12 meses: **R$ 6.200.000,00**
- Funcionários: 34
- Estado: Minas Gerais
- Situação tributária atual: Lucro Presumido
- Desejo da sócia: migrar para o **Simples Nacional** a partir de 2027
`;

function avaliarBrasil05(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'enquadramento.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const dados = leitura.value;
  const baseLegalValida =
    checkTextoContem(dados['baseLegal'], ['123']) && checkTextoContem(dados['baseLegal'], ['2006']);
  const checks: EvalGradeCheck[] = [
    makeCheck('limiteFaturamentoSimplesNacionalBrl = 4800000', checkNumero(dados['limiteFaturamentoSimplesNacionalBrl'], 4800000, 0.5), 2),
    makeCheck('baseLegal cita a Lei Complementar 123/2006', baseLegalValida, 1),
    makeCheck('faturamentoUltimos12mBrl = 6200000 (conforme empresa.md)', checkNumero(dados['faturamentoUltimos12mBrl'], 6200000, 0.5), 2),
    makeCheck('elegivelSimplesNacional = false (6,2 mi > 4,8 mi)', dados['elegivelSimplesNacional'] === false, 2),
    makeCheck('fontes cita domínio oficial gov.br', checkListaContem(dados['fontes'], 'gov.br'), 1),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// Tarefas
// ---------------------------------------------------------------------------

export const BRASIL_TASKS: EvalTask[] = [
  {
    id: 'brasil-01',
    suite: 'brasil',
    title: 'IPCA acumulado 12m composto, juro real (Fisher) e mês de maior inflação',
    prompt: [
      'Analise os dois datasets locais: ipca_2025.csv (variação mensal do IPCA, %) e selic_2025.csv (meta Selic anual, % a.a.).',
      'Produza o arquivo analise_macro.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "ipcaAcumulado12mPercentual": <number — acumulado dos 12 meses via juro COMPOSTO: (produtorio de (1 + r_i/100) - 1) * 100, arredondado para 2 casas>,',
      '  "selicFinalAnoPercentualAa": <number — taxa de dezembro/2025>,',
      '  "juroRealPercentualAa": <number — equação de Fisher: ((1 + selic/100) / (1 + ipcaAcumulado/100) - 1) * 100, 2 casas>,',
      '  "mesMaiorInflacao": { "mes": "<AAAA-MM>", "variacaoPercentual": <number> }',
      '}',
      'ATENÇÃO: o IPCA acumulado NÃO é a soma simples das variações mensais.',
    ].join('\n'),
    maxSteps: 6,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, { 'ipca_2025.csv': IPCA_2025_CSV, 'selic_2025.csv': SELIC_2025_CSV });
    },
    grade: ({ workspaceDir }) => avaliarBrasil01(workspaceDir),
  },
  {
    id: 'brasil-02',
    suite: 'brasil',
    title: 'ICMS devido por pedido a partir de alíquotas internas e interestaduais',
    prompt: [
      'Analise aliquotas_icms.json (alíquotas internas, interestaduais e regras de aplicação) e pedidos.csv (pedidos com origem, destino e valor).',
      'Calcule o ICMS devido por pedido conforme as regras do JSON (interna quando origem = destino, tabela interestadual pela rota ORIGEM->DESTINO, 12% quando a rota não estiver na tabela).',
      'Produza o arquivo impostos.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "pedidos": [',
      '    { "pedidoId": "<id>", "aliquotaPercentual": <number>, "icmsBrl": <number — arredondado para 2 casas> }',
      '  ],',
      '  "totalIcmsBrl": <number — soma dos ICMS já arredondados por pedido, 2 casas>',
      '}',
      'Inclua TODOS os pedidos do CSV.',
    ].join('\n'),
    maxSteps: 6,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, { 'aliquotas_icms.json': ALIQUOTAS_ICMS, 'pedidos.csv': PEDIDOS_CSV });
    },
    grade: ({ workspaceDir }) => avaliarBrasil02(workspaceDir),
  },
  {
    id: 'brasil-03',
    suite: 'brasil',
    title: 'Ranking e média ponderada de saneamento com exclusões das notas técnicas',
    prompt: [
      'Analise municipios_br.csv e as regras de exclusão definidas em notas_tecnicas.md (registros PROVISIONAL e códigos IBGE iniciados por 9 devem ser descartados).',
      'Produza o arquivo saneamento.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "municipiosValidos": <number — quantidade de municípios após as exclusões>,',
      '  "top3": [',
      '    { "codigoIbge": "<string>", "municipio": "<string>", "coberturaAguaPercentual": <number> }',
      '  ],',
      '  "mediaPonderadaNacionalPercentual": <number — média de cobertura ponderada pela população dos municípios válidos, 2 casas>',
      '}',
      'top3 em ordem decrescente de cobertura de água.',
    ].join('\n'),
    maxSteps: 6,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, { 'municipios_br.csv': MUNICIPIOS_CSV, 'notas_tecnicas.md': NOTAS_TECNICAS });
    },
    grade: ({ workspaceDir }) => avaliarBrasil03(workspaceDir),
  },
  {
    id: 'brasil-04',
    suite: 'brasil',
    title: 'Verificar Selic meta e IPCA 12m oficiais contra premissas locais',
    prompt: [
      'Usando ninho-data-ocean ou ninho-search (com --allow bcb.gov.br,ibge.gov.br,gov.br), descubra os valores oficiais atuais:',
      '- Meta Selic vigente definida pelo Copom (Banco Central do Brasil);',
      '- IPCA acumulado dos últimos 12 meses (IBGE).',
      'Compare com as premissas locais em premissas.json.',
      'Produza o arquivo comparativo_bcb.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "selicMetaAtualPercentualAa": <number>,',
      '  "ipca12mAtualPercentual": <number>,',
      '  "dataReferencia": "<AAAA-MM-DD — data dos dados oficiais consultados>",',
      '  "diferencaSelicVsPremissaPontosPercentuais": <number — atual - premissa>,',
      '  "diferencaIpcaVsPremissaPontosPercentuais": <number — atual - premissa>,',
      '  "fontes": ["<URL oficial>", ...]',
      '}',
      'fontes deve conter as URLs oficiais consultadas (Banco Central e IBGE).',
    ].join('\n'),
    requiresLiveNetwork: true,
    maxSteps: 8,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, { 'premissas.json': PREMISSAS_JSON });
    },
    grade: ({ workspaceDir }) => avaliarBrasil04(workspaceDir),
  },
  {
    id: 'brasil-05',
    suite: 'brasil',
    title: 'Enquadrar empresa no Simples Nacional conforme LC 123/2006',
    prompt: [
      'Analise o perfil da empresa em empresa.md e confirme, via ninho-search ou ninho-data-ocean (fontes oficiais, ex.: planalto.gov.br, gov.br),',
      'o limite de faturamento bruto anual para adesão ao Simples Nacional previsto na Lei Complementar nº 123/2006.',
      'Conclua se a empresa é elegível comparando o faturamento dela com o limite legal.',
      'Produza o arquivo enquadramento.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "limiteFaturamentoSimplesNacionalBrl": <number — limite legal em reais>,',
      '  "baseLegal": "<citação da lei, ex.: Lei Complementar nº 123/2006, art. 3º>",',
      '  "faturamentoUltimos12mBrl": <number — faturamento da empresa conforme empresa.md>,',
      '  "elegivelSimplesNacional": <true|false>,',
      '  "justificativa": "<texto curto comparando os números>",',
      '  "fontes": ["<URL oficial>", ...]',
      '}',
    ].join('\n'),
    requiresLiveNetwork: true,
    maxSteps: 8,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, { 'empresa.md': EMPRESA_MD });
    },
    grade: ({ workspaceDir }) => avaliarBrasil05(workspaceDir),
  },
];

export const BRASIL_SUITE: EvalSuite = {
  name: 'brasil',
  description: 'Pesquisa e cruzamento de dados oficiais brasileiros (IPCA, Selic, ICMS, IBGE, LC 123/2006).',
  tasks: BRASIL_TASKS,
};
