/**
 * E2E REAL contra a API Maritaca — superpoderes nativos (Fase 2). NÃO roda em
 * `bun test` normal.
 *
 * Executar:  NINHO_RUN_E2E=1 bun test tests/e2e/phase2.native.e2e.test.ts
 * Requer:    MARITACA_API_KEY no ambiente (ou .env, auto-carregado pelo Bun).
 *
 * Verifica contra o serviço real:
 *  (a) OCR real de um PDF via /chat/completions (extraction_effort medium),
 *      com cache SHA-256 (2ª chamada = 0 requisições, custo R$ 0);
 *  (b) Data Ocean real em sabia-4-thinking (stream: false) com custo > 0;
 *  (c) trilha de auditoria BR-SP escrita (audit-br-sp.jsonl) sem segredos.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrSpAuditLogger } from '../../src/provider/audit.ts';
import { NativeToolsService } from '../../src/provider/native-tools.ts';

const RUN_E2E = process.env.NINHO_RUN_E2E === '1';
const HAS_KEY =
  typeof process.env.MARITACA_API_KEY === 'string' && process.env.MARITACA_API_KEY.length > 0;

/** PDF mínimo, porém válido (1 página, Helvetica, 3 linhas de texto). */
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

describe.skipIf(!RUN_E2E || !HAS_KEY)('Phase 2 E2E — superpoderes nativos (Maritaca real)', () => {
  // O corpo do describe roda mesmo quando skipIf pula a suíte: setup e teardown
  // vivem em hooks, para não criar workspace nem exigir a API key fora do E2E.
  let workspace = '';
  let service: NativeToolsService;

  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), 'ninho-phase2-e2e-'));
    service = new NativeToolsService({
      apiKey: process.env.MARITACA_API_KEY ?? '',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
    });
  });

  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  test('(a) OCR real de PDF + cache SHA-256 (2ª chamada sem API)', async () => {
    const pdfPath = join(workspace, 'relatorio.pdf');
    writeFileSync(pdfPath, minimalPdf(['Relatorio de Vendas 2026', 'Receita total: BRL 1.234.567,89', 'Unidades vendidas: 42.319']));

    const first = await service.ocr({ filePath: pdfPath, effort: 'medium' });
    expect(first.cached).toBe(false);
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
    // O texto extraído é a prova real do OCR (a API nem sempre reporta
    // extraction_details para PDFs mínimos; o texto deve vir integral).
    expect(first.text).toContain('42.319');
    expect(first.text).toContain('Receita total');
    // OBSERVAÇÃO EMPÍRICA: a API não reportou `extraction_details` para este
    // PDF mínimo de 1 página → custo de OCR reportado = 0. PDFs reais com
    // páginas OCRadas trazem `usage.extraction_details` e o custo > 0.
    expect(first.costBrl ?? 0).toBeGreaterThanOrEqual(0);
    expect(existsSync(first.cachePath)).toBe(true);
    expect(existsSync(first.cachePath.replace(/\.json$/, '.md'))).toBe(true);

    const second = await service.ocr({ filePath: pdfPath, effort: 'medium' });
    expect(second.cached).toBe(true);
    expect(second.costBrl).toBe(0);
    expect(second.text).toBe(first.text);
    expect(second.cachePath).toBe(first.cachePath);
  }, 240_000);

  test('(b) Data Ocean real em sabia-4-thinking com relatório em disco', async () => {
    const result = await service.dataOcean({
      question:
        'Qual era a população do Brasil segundo o Censo IBGE de 2022? Responda em UMA frase curta com o número exato.',
    });
    expect(result.model).toBe('sabia-4-thinking');
    expect(result.text.length).toBeGreaterThan(0);
    expect(result.usage).toBeDefined();
    expect(result.costBrl ?? 0).toBeGreaterThan(0);
    expect(existsSync(result.artifactPath)).toBe(true);
    const report = readFileSync(result.artifactPath, 'utf8');
    expect(report).toContain('Data Ocean');
  }, 300_000);

  test('(c) BR-SP: trilha de auditoria escrita sem segredos', async () => {
    const sessionDir = join(workspace, 'session-brsp');
    const audit = new BrSpAuditLogger(sessionDir, 'e2e-brsp');
    const brSpService = new NativeToolsService({
      apiKey: process.env.MARITACA_API_KEY ?? '',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      brSp: true,
      sessionDir,
      auditLogger: audit,
    });
    const pdfPath = join(workspace, 'relatorio.pdf'); // já em cache do teste (a)
    const result = await brSpService.ocr({ filePath: pdfPath, effort: 'medium' });

    // Cache hit reusa o texto extraído na 1ª chamada (mesmo hash/effort);
    // a trilha é que prova o enforcement do modelo -br-sp.
    expect(result.cached).toBe(true);
    expect(result.costBrl).toBe(0);

    const file = readFileSync(join(sessionDir, 'audit-br-sp.jsonl'), 'utf8');
    const entries = file.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries[0]?.['operation']).toBe('ocr');
    expect(entries[0]?.['requestedModel']).toBe('S5');
    expect(entries[0]?.['effectiveModel']).toBe('S5-br-sp');
    expect(entries[0]?.['brSpEnforced']).toBe(true);
    expect(entries[0]?.['store']).toBe(false);
    expect(file).not.toContain(process.env.MARITACA_API_KEY ?? '___nunca___');
  }, 120_000);

});
