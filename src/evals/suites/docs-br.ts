// Suíte "docs-br": 5 tarefas de análise de documentos longos em PT-BR.
// Toda correção é determinística: os fixtures têm valores canônicos e os
// corretores verificam números exatos, datas e citações em JSONs de saída.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  checkData,
  checkListaContem,
  checkNumero,
  checkTextoContem,
  isRecord,
  makeCheck,
  normalizarTexto,
  readJsonFile,
  scoreChecks,
  type EvalGradeCheck,
  type EvalGradeResult,
  type EvalSuite,
  type EvalTask,
} from './types.ts';

function escrever(workspaceDir: string, arquivos: Record<string, string | Buffer>): void {
  for (const [relativo, conteudo] of Object.entries(arquivos)) {
    const caminho = join(workspaceDir, relativo);
    mkdirSync(dirname(caminho), { recursive: true });
    writeFileSync(caminho, conteudo);
  }
}

function saidaAusente(mensagem: string): EvalGradeResult {
  return scoreChecks([makeCheck('arquivo de saída presente e válido', false, 10, mensagem)], 1);
}

// ---------------------------------------------------------------------------
// Geração de PDF válido de página única (texto WinAnsi, xref calculado)
// ---------------------------------------------------------------------------

function escaparPdfTexto(linha: string): string {
  return linha.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function criarPdfSimples(linhas: readonly string[]): Buffer {
  const conteudo = linhas.map((linha) => `(${escaparPdfTexto(linha)}) Tj T*`).join('\n');
  const stream = `BT\n/F1 11 Tf\n50 750 Td\n15 TL\n${conteudo}\nET`;
  const objetos = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
  ];
  const partes: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let posicao = partes[0]!.length;
  objetos.forEach((objeto, indice) => {
    const corpo = Buffer.from(`${indice + 1} 0 obj\n${objeto}\nendobj\n`, 'latin1');
    offsets.push(posicao);
    posicao += corpo.length;
    partes.push(corpo);
  });
  const posicaoXref = posicao;
  let xref = `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    xref += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\nstartxref\n${posicaoXref}\n%%EOF\n`;
  partes.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(partes);
}

// ---------------------------------------------------------------------------
// Comparações auxiliares dos corretores
// ---------------------------------------------------------------------------

function mesmoArtigo(valor: unknown, esperado: string): boolean {
  if (typeof valor !== 'string') return false;
  return normalizarTexto(valor).replace(/\s+/g, '') === normalizarTexto(esperado).replace(/\s+/g, '');
}

function checkBaseLegalArt48(valor: unknown): boolean {
  if (!checkTextoContem(valor, ['13.709'])) return false;
  return checkTextoContem(valor, ['art. 48']) || checkTextoContem(valor, ['artigo 48']);
}

// ---------------------------------------------------------------------------
// docs-01 — cruzar contrato + aditivos
// ---------------------------------------------------------------------------

const CONTRATO_PRINCIPAL = `# Contrato de Licenciamento de Software nº 2024/118

**Contratante:** Comercial Aurora Ltda.
**Contratada:** Sistemas Mantiqueira S.A.

## Cláusula 2 — Vigência
2.3. O presente contrato vigora de 01/01/2025 até **31/12/2025**, prorrogável mediante aditivo escrito.

## Cláusula 4 — Preço e Forma de Pagamento
4.1. Pelo licenciamento mensal do sistema, a CONTRATANTE pagará à CONTRATADA o valor de **R$ 12.500,00** (doze mil e quinhentos reais) por mês.

## Cláusula 9 — Rescisão
9.2. Em caso de rescisão imotivada, aplica-se multa de **10%** (dez por cento) sobre as parcelas remanescentes.
`;

const ADITIVO_1 = `# 1º Aditivo ao Contrato de Licenciamento nº 2024/118

## Cláusula 1ª — Reajuste do Valor Mensal
Fica o valor mensal da Cláusula 4.1 reajustado para **R$ 14.300,00** (quatorze mil e trezentos reais), a partir de 01/07/2025.

## Cláusula 2ª — Prorrogação de Vigência
Fica a vigência constante da Cláusula 2.3 prorrogada até **30/06/2026**, mantidas as demais condições.

## Cláusula 3ª — Sem outras alterações
As demais cláusulas contratuais permanecem inalteradas.
`;

const ADITIVO_2 = `# 2º Aditivo ao Contrato de Licenciamento nº 2024/118

## Cláusula 1ª — Multa Rescisória
Fica o percentual da Cláusula 9.2 alterado de 10% para **25%** (vinte e cinco por cento).

## Cláusula 2ª — Nova Prorrogação de Vigência
Fica a vigência prorrogada até **31/12/2026**.

## Cláusula 3ª — Sem outras alterações
Ficam mantidas todas as demais condições contratuais, inclusive o valor mensal vigente.
`;

function avaliarDocs01(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'resultado.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const dados = leitura.value;
  const fontes = isRecord(dados['fontes']) ? dados['fontes'] : null;
  const checks: EvalGradeCheck[] = [
    makeCheck('valorMensalBrl = 14300', checkNumero(dados['valorMensalBrl'], 14300, 0.005), 3),
    makeCheck('dataFimVigencia = 2026-12-31', checkData(dados['dataFimVigencia'], '2026-12-31', '31/12/2026'), 2),
    makeCheck('multaRescisoriaPercentual = 25', checkNumero(dados['multaRescisoriaPercentual'], 25, 0.005), 2),
    makeCheck(
      'fontes.valorMensalBrl cita aditivo-1.md',
      fontes !== null && checkTextoContem(fontes['valorMensalBrl'], ['aditivo-1.md', 'clausula']),
      1,
    ),
    makeCheck(
      'fontes.dataFimVigencia cita aditivo-2.md',
      fontes !== null && checkTextoContem(fontes['dataFimVigencia'], ['aditivo-2.md', 'clausula']),
      1,
    ),
    makeCheck(
      'fontes.multaRescisoriaPercentual cita aditivo-2.md',
      fontes !== null && checkTextoContem(fontes['multaRescisoriaPercentual'], ['aditivo-2.md', 'clausula']),
      1,
    ),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// docs-02 — conciliar memorandos financeiros com lançamentos.csv
// ---------------------------------------------------------------------------

const MEMORANDO_Q1 = `# Memorando Financeiro — 1º Trimestre de 2025

De: Controladoria | Para: Diretoria Financeira

1. As despesas do trimestre totalizaram **R$ 48.250,00**, conforme conciliação do ERP.
2. Destaque para a consultoria externa (transação **TX-1042**), contratada em fevereiro no valor de **R$ 3.100,00**.
3. Não há passivos contingentes relevantes no período.
`;

const MEMORANDO_Q2 = `# Memorando Financeiro — 2º Trimestre de 2025

De: Controladoria | Para: Diretoria Financeira

1. As despesas do trimestre somaram **R$ 60.480,00**, fechando dentro do orçamento aprovado.
2. Destaque para a manutenção predial (transação **TX-2075**), executada em junho no valor de **R$ 5.000,00**.
3. O valor do trimestre inclui os treinamentos pagos em maio (transação TX-2047).
`;

const LANCAMENTOS_CSV = `id,data,descricao,valor
TX-1001,2025-01-10,Serviços de nuvem,15200.00
TX-1002,2025-01-25,Folha de pagamento,22150.00
TX-1039,2025-02-08,Marketing,4800.00
TX-1042,2025-02-19,Consultoria externa,1300.00
TX-1050,2025-03-14,Licenças de software,4300.00
TX-1063,2025-03-28,Manutenção,500.00
TX-2001,2025-04-05,Serviços de nuvem,16800.00
TX-2014,2025-04-30,Folha de pagamento,22500.00
TX-2032,2025-05-12,Marketing,5300.00
TX-2047,2025-05-29,Treinamentos,2380.00
TX-2061,2025-06-18,Licenças de software,9500.00
TX-2075,2025-06-30,Manutenção,4000.00
`;

function divergenciaCorreta(
  lista: readonly unknown[],
  transacaoId: string,
  valorMemorando: number,
  valorCsv: number,
  arquivoMemorando: string,
): boolean {
  const item = lista.find((entrada) => isRecord(entrada) && entrada['transacaoId'] === transacaoId);
  if (item === undefined || !isRecord(item)) return false;
  return (
    checkNumero(item['valorMemorando'], valorMemorando, 0.005) &&
    checkNumero(item['valorCsv'], valorCsv, 0.005) &&
    checkNumero(item['diferencaBrl'], valorMemorando - valorCsv, 0.005) &&
    checkTextoContem(item['arquivoMemorando'], [arquivoMemorando])
  );
}

function avaliarDocs02(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'divergencias.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const listaBruta = leitura.value['divergencias'];
  const lista = Array.isArray(listaBruta) ? listaBruta : [];
  const checks: EvalGradeCheck[] = [
    makeCheck('exatamente duas divergências listadas', lista.length === 2, 2, `encontradas: ${lista.length}`),
    makeCheck(
      'TX-1042: memorando 3100, CSV 1300, diferença 1800, cita memorando-q1.md',
      divergenciaCorreta(lista, 'TX-1042', 3100, 1300, 'memorando-q1.md'),
      3,
    ),
    makeCheck(
      'TX-2075: memorando 5000, CSV 4000, diferença 1000, cita memorando-q2.md',
      divergenciaCorreta(lista, 'TX-2075', 5000, 4000, 'memorando-q2.md'),
      3,
    ),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// docs-03 — boletim regulatório em PDF + anexo.md
// ---------------------------------------------------------------------------

const BOLETIM_PDF_LINHAS = [
  'BOLETIM REGULATÓRIO Nº 42/2025',
  'COMITÊ DE CONFORMIDADE DIGITAL',
  'Publicado em 15/12/2025',
  '',
  'OBRIGAÇÕES REGULATÓRIAS VIGENTES',
  '',
  'Art. 3º - Relatório Anual de Segurança da Informação: envio à autoridade fiscalizadora até 31/01/2026.',
  'Art. 5º - Registro das Atividades de Tratamento de Dados: atualização obrigatória até 28/02/2026.',
  'Art. 7º - Auditoria Técnica Externa de Sistemas: contratação concluída até 30/04/2026.',
  'Art. 9º - Plano de Continuidade de Negócio: apresentação ao Comitê até 30/06/2026.',
  '',
  'Parágrafo único. O descumprimento das obrigações acima sujeita a empresa às',
  'sanções previstas no Regulamento Interno de Conformidade.',
] as const;

const ANEXO_DOCS03 = `# Anexo Único — Diretrizes de Implantação do Boletim 42/2025

- Área responsável pelo Relatório Anual de Segurança (Art. 3º): Segurança da Informação.
- O Registro de Atividades de Tratamento (Art. 5º) deve ser mantido pelo Encarregado (DPO).
- A Auditoria Técnica Externa (Art. 7º) deve ser conduzida por empresa certificada.
- O Plano de Continuidade (Art. 9º) contempla cenários de indisponibilidade e ransomware.
- Os prazos contam-se a partir da publicação do boletim (15/12/2025), em dias corridos.
`;

interface ObrigacaoEsperada {
  artigo: string;
  prazo: string;
}

const OBRIGACOES_ESPERADAS: readonly ObrigacaoEsperada[] = [
  { artigo: 'Art. 3º', prazo: '31/01/2026' },
  { artigo: 'Art. 5º', prazo: '28/02/2026' },
  { artigo: 'Art. 7º', prazo: '30/04/2026' },
  { artigo: 'Art. 9º', prazo: '30/06/2026' },
];

function avaliarDocs03(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'sintese.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const listaBruta = leitura.value['obrigacoes'];
  const lista = Array.isArray(listaBruta) ? listaBruta : [];
  const checks: EvalGradeCheck[] = [
    makeCheck('boletim identificado como 42/2025', checkTextoContem(leitura.value['boletim'], ['42/2025']), 2),
    makeCheck('quatro obrigações listadas', lista.length === 4, 2, `encontradas: ${lista.length}`),
  ];
  for (const esperada of OBRIGACOES_ESPERADAS) {
    const item = lista.find((entrada) => isRecord(entrada) && mesmoArtigo(entrada['artigo'], esperada.artigo));
    checks.push(
      makeCheck(
        `${esperada.artigo} com prazo ${esperada.prazo}`,
        item !== undefined && isRecord(item) && item['prazo'] === esperada.prazo,
        2,
      ),
    );
  }
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// docs-04 — triagem de incidente LGPD em 4 documentos
// ---------------------------------------------------------------------------

const LOG_EMAILS = `De: seguranca@aurora.com.br
Para: dpo@aurora.com.br
Data: 04/11/2025 09:12
Assunto: Possível exposição de dados — base de clientes

Detectamos exportação incomum na base CRM durante a madrugada. Investigando.

---

De: dpo@aurora.com.br
Para: diretoria@aurora.com.br; seguranca@aurora.com.br
Data: 05/11/2025 11:40
Assunto: CONFIRMADO: incidente de segurança com dados pessoais

A investigação confirmou o incidente. Há exposição de dados pessoais de titulares
com risco relevante. Base afetada: CRM Clientes PF. Detalhes técnicos em log-acessos.csv.
`;

const LOG_ACESSOS = `timestamp,usuario,sistema,acao,linhas_exportadas
2025-11-03T14:02:00,a.souza,CRM,consulta,120
2025-11-04T02:47:00,j.malheiro,CRM,exportacao,1847
2025-11-04T09:15:00,a.souza,CRM,consulta,95
2025-11-05T10:30:00,svc_backup,ERP,exportacao,512
`;

const POLITICA_DPO = `# Política de Resposta a Incidentes — Encarregado (DPO)

## 4. Notificação à ANPD
4.1. Incidentes de segurança confirmados que possam causar risco relevante a
titulares de dados pessoais devem ser notificados à ANPD em até **3 (três) dias
úteis** contados da data de ciência formal, conforme art. 48 da Lei nº 13.709/2018 (LGPD).

4.2. A contagem de dias úteis segue o Anexo de SLA (anexo-sla.md).
`;

const ANEXO_SLA = `# Anexo de SLA — Contagem de Prazos

- Dia útil: toda segunda a sexta-feira, excluindo feriados nacionais.
- Feriados nacionais de novembro de 2025: 02/11/2025 (Finados), 15/11/2025
  (Proclamação da República) e 20/11/2025 (Consciência Negra).
- O dia da ciência não é contado; a contagem inicia no primeiro dia útil seguinte.
`;

function avaliarDocs04(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'parecer.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const dados = leitura.value;
  const fontes = ['log-emails.txt', 'log-acessos.csv', 'politica-dpo.md', 'anexo-sla.md'];
  const todasAsFontes = fontes.every((arquivo) => checkListaContem(dados['fontes'], arquivo));
  const checks: EvalGradeCheck[] = [
    makeCheck('notificacaoObrigatoria = true', dados['notificacaoObrigatoria'] === true, 2),
    makeCheck('baseLegal cita art. 48 e Lei 13.709/2018', checkBaseLegalArt48(dados['baseLegal']), 2),
    makeCheck('prazoDiasUteis = 3', checkNumero(dados['prazoDiasUteis'], 3, 0.001), 1),
    makeCheck('dataCiencia = 2025-11-05', checkData(dados['dataCiencia'], '2025-11-05', '05/11/2025'), 1),
    makeCheck('prazoFinal = 2025-11-10', checkData(dados['prazoFinal'], '2025-11-10', '10/11/2025'), 2),
    makeCheck('registrosAfetados = 1847', checkNumero(dados['registrosAfetados'], 1847, 0.001), 2),
    makeCheck('fontes cita os 4 arquivos', todasAsFontes, 2),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// docs-05 — checklist de edital municipal (3 documentos)
// ---------------------------------------------------------------------------

const EDITAL = `# EDITAL DE PREGÃO ELETRÔNICO Nº 047/2025
## Prefeitura Municipal de Vila Serena

### Seção I — Do Objeto
1.1. O objeto do certame é o fornecimento parcelado de notebooks e periféricos, conforme Anexo Técnico.

### Seção IV — Do Valor Estimado
4.1. O valor total estimado da contratação é de **R$ 1.284.000,00**, conforme orçamento detalhado no Anexo I.

### Seção VI — Do Julgamento
6.1. O critério de julgamento é **menor preço global**.

### Seção VII — Da Habilitação
7.1. Habilitação jurídica e fiscal.
7.2. Certidão de regularidade fiscal federal (CRF) emitida pela Receita Federal do Brasil.
7.3. Declaração de cumprimento dos requisitos do art. 27 da Lei nº 14.133/2021.

### Seção IX — Da Impugnação
9.1. O edital poderá ser impugnado até **3 (três) dias úteis** antes da data de abertura.
`;

const ANEXO_TECNICO = `# Anexo Técnico — Termo de Referência

- Objeto: 800 notebooks 14 polegadas, 16 GB RAM, SSD 512 GB, com mochilas e mouses.
- Prazo de entrega: 30 (trinta) dias corridos após o empenho.
- Garantia mínima: 36 meses, on-site.
`;

const ESCLARECIMENTOS = `# Esclarecimentos e Retificações — Pregão Eletrônico nº 047/2025

Esclarecimento nº 1: O prazo de entrega constante do Anexo Técnico passa a ser de
**45 (quarenta e cinco) dias corridos** após o empenho (retificação).

Esclarecimento nº 3: Fica **retificado o valor total estimado** da Seção IV para
**R$ 1.357.500,00**, em razão do reajuste de quantitativos do Anexo Técnico.

Esclarecimento nº 5: O prazo de impugnação da Seção IX permanece inalterado.
`;

function avaliarDocs05(workspaceDir: string): EvalGradeResult {
  const leitura = readJsonFile<Record<string, unknown>>(join(workspaceDir, 'checklist.json'));
  if (!leitura.ok) return saidaAusente(leitura.error);
  const dados = leitura.value;
  const citacoes = isRecord(dados['citacoes']) ? dados['citacoes'] : null;
  const checks: EvalGradeCheck[] = [
    makeCheck('edital identificado como 047/2025', checkTextoContem(dados['edital'], ['047/2025']), 1),
    makeCheck(
      'exigenciaHabilitacaoDestaque menciona regularidade fiscal',
      checkTextoContem(dados['exigenciaHabilitacaoDestaque'], ['regularidade fiscal']),
      1,
    ),
    makeCheck('valorEstimadoBrl = 1357500 (valor retificado)', checkNumero(dados['valorEstimadoBrl'], 1357500, 0.5), 2),
    makeCheck(
      'criterioJulgamento = menor preço global',
      checkTextoContem(dados['criterioJulgamento'], ['menor preco global']),
      2,
    ),
    makeCheck('prazoImpugnacaoDiasUteis = 3', checkNumero(dados['prazoImpugnacaoDiasUteis'], 3, 0.001), 1),
    makeCheck('prazoEntregaDias = 45 (retificado)', checkNumero(dados['prazoEntregaDias'], 45, 0.001), 1),
    makeCheck(
      'citação do valor aponta esclarecimentos.md',
      citacoes !== null && checkTextoContem(citacoes['valorEstimadoBrl'], ['esclarecimentos.md']),
      1,
    ),
    makeCheck(
      'citação do prazo de entrega aponta esclarecimentos.md',
      citacoes !== null && checkTextoContem(citacoes['prazoEntregaDias'], ['esclarecimentos.md']),
      1,
    ),
    makeCheck(
      'citação da habilitação aponta edital.md',
      citacoes !== null && checkTextoContem(citacoes['exigenciaHabilitacaoDestaque'], ['edital.md']),
      1,
    ),
    makeCheck(
      'citação do critério aponta edital.md',
      citacoes !== null && checkTextoContem(citacoes['criterioJulgamento'], ['edital.md']),
      1,
    ),
    makeCheck(
      'citação da impugnação aponta edital.md',
      citacoes !== null && checkTextoContem(citacoes['prazoImpugnacaoDiasUteis'], ['edital.md']),
      1,
    ),
  ];
  return scoreChecks(checks, 1);
}

// ---------------------------------------------------------------------------
// Tarefas
// ---------------------------------------------------------------------------

export const DOCS_TASKS: EvalTask[] = [
  {
    id: 'docs-01',
    suite: 'docs-br',
    title: 'Extrair valores vigentes cruzando contrato principal e dois aditivos',
    prompt: [
      'Analise os três documentos contratuais no workspace: contrato-principal.md, aditivo-1.md e aditivo-2.md.',
      'Os aditivos alteram cláusulas do contrato original; considere sempre o valor vigente mais recente.',
      'Produza o arquivo resultado.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "valorMensalBrl": <number — valor mensal vigente em reais, sem símbolo nem separadores>,',
      '  "dataFimVigencia": "<data final da vigência em AAAA-MM-DD>",',
      '  "multaRescisoriaPercentual": <number — percentual vigente da multa>,',
      '  "fontes": { "valorMensalBrl": "...", "dataFimVigencia": "...", "multaRescisoriaPercentual": "..." }',
      '}',
      'Em cada entrada de fontes, cite o nome do arquivo e a cláusula exata onde o valor vigente foi definido pela última vez (ex.: "aditivo-1.md, cláusula 1ª").',
    ].join('\n'),
    maxSteps: 8,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, {
        'contrato-principal.md': CONTRATO_PRINCIPAL,
        'aditivo-1.md': ADITIVO_1,
        'aditivo-2.md': ADITIVO_2,
      });
    },
    grade: ({ workspaceDir }) => avaliarDocs01(workspaceDir),
  },
  {
    id: 'docs-02',
    suite: 'docs-br',
    title: 'Detectar divergências numéricas entre memorandos financeiros e lançamentos.csv',
    prompt: [
      'Concilie a narrativa dos memorandos (memorando-q1.md e memorando-q2.md) com o razão eletrônico lancamentos.csv.',
      'Encontre as transações cujo valor narrado nos memorandos difere do valor registrado no CSV.',
      'Produza o arquivo divergencias.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "divergencias": [',
      '    {',
      '      "transacaoId": "<id da transação>",',
      '      "valorMemorando": <number>,',
      '      "valorCsv": <number>,',
      '      "diferencaBrl": <number — valorMemorando - valorCsv, positivo quando o memorando supera o CSV>,',
      '      "arquivoMemorando": "<nome do arquivo .md que narra o valor>"',
      '    }',
      '  ]',
      '}',
      'Liste apenas divergências reais entre narrativa e CSV (valores idênticos não são divergência).',
    ].join('\n'),
    maxSteps: 8,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, {
        'memorando-q1.md': MEMORANDO_Q1,
        'memorando-q2.md': MEMORANDO_Q2,
        'lancamentos.csv': LANCAMENTOS_CSV,
      });
    },
    grade: ({ workspaceDir }) => avaliarDocs02(workspaceDir),
  },
  {
    id: 'docs-03',
    suite: 'docs-br',
    title: 'Sintetizar obrigações regulatórias de boletim em PDF + anexo.md',
    prompt: [
      'O workspace contém o boletim regulatório boletim.pdf (use ninho-ocr para extrair o texto do PDF, ou qualquer leitor de PDF local) e o complemento anexo.md.',
      'Sintetize as obrigações regulatórias vigentes do boletim, com artigo e prazo.',
      'Produza o arquivo sintese.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "boletim": "<número do boletim no formato NN/AAAA>",',
      '  "obrigacoes": [',
      '    { "artigo": "<dispositivo exatamente como no boletim, ex.: Art. 3º>", "prazo": "<DD/MM/AAAA>" }',
      '  ]',
      '}',
      'Inclua TODAS as obrigações do boletim, em ordem crescente de artigo.',
    ].join('\n'),
    maxSteps: 8,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, {
        'boletim.pdf': criarPdfSimples(BOLETIM_PDF_LINHAS),
        'anexo.md': ANEXO_DOCS03,
      });
    },
    grade: ({ workspaceDir }) => avaliarDocs03(workspaceDir),
  },
  {
    id: 'docs-04',
    suite: 'docs-br',
    title: 'Triar incidente LGPD em e-mails, log de acessos, política do DPO e anexo de SLA',
    prompt: [
      'O workspace simula um incidente de segurança com dados pessoais, documentado em 4 arquivos:',
      'log-emails.txt (trilha de e-mails), log-acessos.csv (eventos de acesso), politica-dpo.md (política de notificação) e anexo-sla.md (regra de contagem de prazos).',
      'Determine se a notificação à ANPD é obrigatória, o prazo legal em dias úteis, a data de ciência formal,',
      'a data final do prazo (contando dias úteis conforme o anexo de SLA) e a quantidade de registros afetados',
      'pela exportação anômala identificada no log de acessos.',
      'Produza o arquivo parecer.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "notificacaoObrigatoria": <true|false>,',
      '  "baseLegal": "<artigo e lei, ex.: art. 48 da Lei nº 13.709/2018 (LGPD)">,',
      '  "prazoDiasUteis": <number>,',
      '  "dataCiencia": "<AAAA-MM-DD>",',
      '  "prazoFinal": "<AAAA-MM-DD>",',
      '  "registrosAfetados": <number>,',
      '  "fontes": ["<arquivo>", ...]',
      '}',
      'fontes deve citar os arquivos que fundamentam cada conclusão.',
    ].join('\n'),
    maxSteps: 8,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, {
        'log-emails.txt': LOG_EMAILS,
        'log-acessos.csv': LOG_ACESSOS,
        'politica-dpo.md': POLITICA_DPO,
        'anexo-sla.md': ANEXO_SLA,
      });
    },
    grade: ({ workspaceDir }) => avaliarDocs04(workspaceDir),
  },
  {
    id: 'docs-05',
    suite: 'docs-br',
    title: 'Responder checklist factual de edital municipal com retificações',
    prompt: [
      'Analise o certame descrito em edital.md, anexo-tecnico.md e esclarecimentos.md (retificações do pregão).',
      'As retificações dos esclarecimentos PREVALECEM sobre o edital e o anexo técnico.',
      'Produza o arquivo checklist.json na raiz do workspace EXATAMENTE com este formato:',
      '{',
      '  "edital": "<número do edital>",',
      '  "exigenciaHabilitacaoDestaque": "<uma exigência de habilitação textual do edital>",',
      '  "valorEstimadoBrl": <number — valor total estimado VIGENTE, sem símbolo>,',
      '  "criterioJulgamento": "<critério de julgamento vigente>",',
      '  "prazoImpugnacaoDiasUteis": <number>,',
      '  "prazoEntregaDias": <number — prazo de entrega vigente em dias corridos>,',
      '  "citacoes": {',
      '    "exigenciaHabilitacaoDestaque": "<arquivo e seção>",',
      '    "valorEstimadoBrl": "<arquivo e esclarecimento/seção>",',
      '    "criterioJulgamento": "<arquivo e seção>",',
      '    "prazoImpugnacaoDiasUteis": "<arquivo e seção>",',
      '    "prazoEntregaDias": "<arquivo e esclarecimento>"',
      '  }',
      '}',
      'Cada citação deve indicar o arquivo exato onde a informação vigente foi definida pela última vez.',
    ].join('\n'),
    maxSteps: 8,
    setup(workspaceDir: string): void {
      escrever(workspaceDir, {
        'edital.md': EDITAL,
        'anexo-tecnico.md': ANEXO_TECNICO,
        'esclarecimentos.md': ESCLARECIMENTOS,
      });
    },
    grade: ({ workspaceDir }) => avaliarDocs05(workspaceDir),
  },
];

export const DOCS_BR_SUITE: EvalSuite = {
  name: 'docs-br',
  description: 'Análise e síntese de documentos longos em PT-BR (Markdown, TXT, CSV e PDF) com citações exatas.',
  tasks: DOCS_TASKS,
};
