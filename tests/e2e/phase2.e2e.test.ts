/**
 * E2E REAL de ponta a ponta da Fase 2 contra a API Maritaca — NÃO roda em
 * `bun test` normal.
 *
 * Executar:  NINHO_RUN_E2E=1 bun test tests/e2e/phase2.e2e.test.ts
 * Requer:    MARITACA_API_KEY no ambiente (ou .env, auto-carregado pelo Bun).
 *
 * Cenário (DoD do PLAN.md Fase 2):
 *  1. PDF local com briefing PT-BR (IPCA/Selic + código único do projeto);
 *  2. Sessão real de streaming (S5, effort medium, trust full) que instrui o
 *     modelo a usar `ninho-ocr`, cruzar com `ninho-data-ocean` e gravar
 *     `relatorio.md` — o loop principal permanece em streaming;
 *  3. Cache SHA-256 do OCR (2ª chamada = 0 requisições, R$ 0);
 *  4. Medidor BRL cobre turnos S5 + custo das tools da ponte;
 *  5. MARITACA_API_KEY nunca aparece no shell/artefatos/eventos;
 *  6. `--br-sp` live: S5-br-sp + trilha audit-br-sp.jsonl limpa.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import { createLocalHand } from '../../src/hands/index.ts';
import { BrSpAuditLogger } from '../../src/provider/audit.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import { NativeToolsService } from '../../src/provider/native-tools.ts';
import { AgentSession } from '../../src/runtime/loop.ts';

const RUN_E2E = process.env.NINHO_RUN_E2E === '1';
const API_KEY =
  typeof process.env.MARITACA_API_KEY === 'string' ? process.env.MARITACA_API_KEY : '';
const HAS_KEY = API_KEY.length > 0;

/** Código único que só existe no PDF de teste. */
const CODIGO_UNICO = 'ALVORADA-7741';

/** PDF mínimo, porém válido (1 página, Helvetica). */
function minimalPdf(lines: string[]): Buffer {
  const escaped = lines.map((line) => line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'));
  const content =
    `BT /F1 12 Tf 72 720 Td\n` +
    escaped.map((line, index) => `${index === 0 ? '' : '0 -20 Td '}( ${line} ) Tj\n`).join('') +
    `ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

describe.skipIf(!RUN_E2E || !HAS_KEY)('Phase 2 E2E — S5 + OCR + Data Ocean (Maritaca real)', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'ninho-phase2-e2e-'));

  test(
    'loop S5 em streaming: ninho-ocr (cache) + ninho-data-ocean + relatorio.md com medidor BRL',
    async () => {
      // (0) Workspace isolado com o PDF do briefing.
      const pdfPath = join(workspace, 'briefing.pdf');
      writeFileSync(
        pdfPath,
        minimalPdf([
          'Briefing Econômico - Projeto ALVORADA-7741',
          'Premissas do briefing: IPCA projetado 4,50% e Selic 15,00% a.a.',
          'Este documento e o codigo ALVORADA-7741 sao confidenciais.',
        ]),
      );

      const client = new MaritacaClient({
        apiKey: API_KEY,
        baseUrl: DEFAULT_CONFIG.baseUrl,
      });
      const sessionId = 's_e2e_phase2';
      const nativeTools = new NativeToolsService({
        apiKey: API_KEY,
        baseUrl: DEFAULT_CONFIG.baseUrl,
        workspaceDir: workspace,
        sessionDir: join(workspace, '.ninho', 'sessions', sessionId),
        sessionId,
      });

      const textDeltas: string[] = [];
      const session = new AgentSession({
        config: {
          ...DEFAULT_CONFIG,
          apiKey: API_KEY,
          model: 'S5',
          reasoningEffort: 'medium',
          trust: 'full',
        },
        workspaceDir: workspace,
        sessionId,
        client,
        hand: createLocalHand({ workspaceDir: workspace, maxOutputChars: 40_000 }),
        interactive: false,
        maxSteps: 14,
        nativeTools,
        callbacks: {
          onTextDelta: (delta) => textDeltas.push(delta),
        },
      });

      try {
        const result = await session.runTurn(
          `Tarefa: no diretório atual há o arquivo briefing.pdf (projeto ${CODIGO_UNICO}). Faça: ` +
            `1) extraia o texto integral do PDF com \`ninho-ocr briefing.pdf\`; ` +
            `2) use \`ninho-data-ocean\` para obter os valores REAIS vigentes da meta Selic e do IPCA acumulado de 12 meses no Brasil; ` +
            `3) escreva o arquivo relatorio.md comparando as premissas do briefing (citando o código ${CODIGO_UNICO}) com os dados reais obtidos, em até 15 linhas, citando a fonte. ` +
            `Termine confirmando o caminho do relatório.`,
        );

        // Diagnóstico bruto sempre logado.
        console.log('[E2E-2] steps:', result.steps, 'deltas:', textDeltas.length);
        console.log('[E2E-2] finalText:', JSON.stringify(result.finalText.slice(0, 300)));
        console.log('[E2E-2] medidor:', result.meterLine);
        for (const event of session.store.readEvents()) {
          if (event.type === 'api_error') console.log('[E2E-2] api_error:', event.error);
          if (event.type === 'tool_usage') console.log('[E2E-2] tool_usage:', event.operation, 'R$', event.costBrl);
        }

        // (a) Streaming real no loop principal.
        expect(textDeltas.length).toBeGreaterThan(0);
        expect(result.steps).toBeGreaterThanOrEqual(2);

        // (b) Cache SHA-256 do OCR em .ninho/cache/ocr; 2ª chamada = 0 API.
        const cacheDir = join(workspace, '.ninho', 'cache', 'ocr');
        expect(existsSync(cacheDir)).toBe(true);
        const cachedFiles = readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
        expect(cachedFiles.length).toBeGreaterThanOrEqual(1);
        // O modelo escolhe o effort (medium|advanced); o cache é por SHA-256
        // + effort — a 2ª chamada com o MESMO effort custa R$ 0.
        const effortMatch = /^(?<hash>[a-f0-9]{64})_(?<effort>medium|advanced)\.json$/.exec(
          cachedFiles[0] ?? '',
        );
        expect(effortMatch).not.toBeNull();
        const usedEffort = (effortMatch?.groups?.['effort'] ?? 'medium') as 'medium' | 'advanced';
        const second = await nativeTools.ocr({ filePath: pdfPath, effort: usedEffort });
        expect(second.cached).toBe(true);
        expect(second.costBrl).toBe(0);
        expect(second.usage).toBeUndefined();
        expect(second.sha256).toBe(effortMatch?.groups?.['hash'] ?? '');

        // (c) relatorio.md existe e mistura dados do PDF com dados reais.
        const reportPath = join(workspace, 'relatorio.md');
        expect(existsSync(reportPath)).toBe(true);
        const report = readFileSync(reportPath, 'utf8');
        expect(report).toContain('ALVORADA-7741'); // veio do PDF (OCR)
        expect(report.toLowerCase()).toContain('selic'); // veio do Data Ocean
        console.log('[E2E-2] relatorio.md (trecho):', JSON.stringify(report.slice(0, 400)));

        // (d) Medidor cobre turnos S5 E custo das tools da ponte em BRL.
        const totals = session.meter.totals;
        expect(totals.turns).toBeGreaterThanOrEqual(2);
        expect(totals.costBrl).toBeGreaterThan(0);
        const toolUsage = session.store.readEvents().filter((event) => event.type === 'tool_usage');
        expect(toolUsage.map((event) => (event as { operation: string }).operation).sort()).toEqual([
          'data_ocean',
          'ocr',
        ]);
        expect(totals.toolCalls).toBe(2);
        expect(totals.toolCostBrl).toBeGreaterThan(0);
        console.log(
          '[E2E-2] custos: total=R$', totals.costBrl.toFixed(4),
          'tools=R$', totals.toolCostBrl.toFixed(4),
        );

        // (e) A chave nunca vazou para shell/artefatos/eventos.
        const eventsJsonl = readFileSync(session.store.path, 'utf8');
        expect(eventsJsonl).not.toContain(API_KEY);
        expect(report).not.toContain(API_KEY);
        for (const event of toolUsage) {
          expect(JSON.stringify(event)).not.toContain(API_KEY);
        }
      } finally {
        await session.dispose();
      }
    },
    900_000,
  );

  test(
    '--br-sp live: S5-br-sp responde e grava audit-br-sp.jsonl sem segredos',
    async () => {
      const sessionId = 's_e2e_phase2_brsp';
      const sessionDir = join(workspace, '.ninho', 'sessions', sessionId);
      const audit = new BrSpAuditLogger(sessionDir, sessionId);

      const client = new MaritacaClient({
        apiKey: API_KEY,
        baseUrl: DEFAULT_CONFIG.baseUrl,
        brSp: true,
        auditLogger: audit,
      });
      const nativeTools = new NativeToolsService({
        apiKey: API_KEY,
        baseUrl: DEFAULT_CONFIG.baseUrl,
        workspaceDir: workspace,
        sessionDir,
        sessionId,
        brSp: true,
        auditLogger: audit,
      });
      const session = new AgentSession({
        config: {
          ...DEFAULT_CONFIG,
          apiKey: API_KEY,
          model: 'S5',
          reasoningEffort: 'low',
          trust: 'full',
        },
        workspaceDir: workspace,
        sessionId,
        client,
        hand: createLocalHand({ workspaceDir: workspace }),
        interactive: false,
        maxSteps: 4,
        nativeTools,
        brSp: true,
        auditLogger: audit,
      });

      try {
        const result = await session.runTurn('Responda em UMA frase curta: o que é a meta de inflação do Brasil?');
        console.log('[E2E-2-brsp]', JSON.stringify(result.finalText.slice(0, 200)));
        expect(result.finalText.length).toBeGreaterThan(0);
        expect(result.telemetry.brSp).toBe(true);

        const file = readFileSync(audit.filePath, 'utf8');
        const entries = file.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(entries.length).toBeGreaterThanOrEqual(1);
        expect(entries.some((entry) => entry['effectiveModel'] === 'S5-br-sp')).toBe(true);
        expect(entries.every((entry) => entry['store'] === false)).toBe(true);
        expect(file).not.toContain(API_KEY);
        console.log('[E2E-2-brsp] entradas de auditoria:', entries.length);
      } finally {
        await session.dispose();
      }
    },
    300_000,
  );

  test('(z) limpeza do workspace temporário', () => {
    rmSync(workspace, { recursive: true, force: true });
  });
});
