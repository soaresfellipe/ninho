import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeToolsService } from '../../src/provider/native-tools.ts';
import type { CustomFetch } from '../../src/provider/maritaca.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Captured {
  url: string;
  body: Record<string, unknown>;
  headers: Headers;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function mockFetch(captured: Captured[], payload: unknown): CustomFetch {
  return async (url, init) => {
    captured.push({
      url: String(url),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    });
    return jsonResponse(payload);
  };
}

const baseUsage = {
  input_tokens: 100,
  output_tokens: 50,
  total_tokens: 150,
};

// ---------------------------------------------------------------------------
// web_search
// ---------------------------------------------------------------------------

const webSearchPayload = {
  output: [
    {
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: 'O PIB cresceu 3,2%.',
          annotations: [
            { type: 'url_citation', url: 'https://www.ibge.gov.br/pib', title: 'IBGE' },
            { type: 'url_citation', url: 'https://www.bcb.gov.br/pib', title: 'BCB' },
          ],
        },
      ],
    },
  ],
  usage: {
    input_tokens: 50,
    output_tokens: 30,
    total_tokens: 80,
    tool_execution_details: { web_searches: 1, pages_read: 2 },
  },
};

describe('NativeToolsService.webSearch', () => {
  test('usa stream:false, filters de domínio e salva artefato JSON', async () => {
    const workspace = tempDir('ninho-ws-');
    const artifacts = join(workspace, 'out');
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      artifactsDir: artifacts,
      fetch: mockFetch(captured, webSearchPayload),
    });

    const result = await service.webSearch({
      query: 'PIB Brasil 2026',
      allowedDomains: ['ibge.gov.br', 'bcb.gov.br', 'planalto.gov.br'],
      blockedDomains: ['fakenews.com'],
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://chat.maritaca.ai/api/v1/responses');
    expect(captured[0]?.headers.get('authorization')).toBe('Bearer k');
    expect(captured[0]?.body['stream']).toBe(false);
    expect(captured[0]?.body['store']).toBe(false);
    expect(captured[0]?.body['model']).toBe('S5');
    const tool = (captured[0]?.body['tools'] as Array<Record<string, unknown>>)[0] ?? {};
    expect(tool['type']).toBe('web_search');
    expect(tool['filters']).toEqual({
      allowed_domains: ['ibge.gov.br', 'bcb.gov.br', 'planalto.gov.br'],
      blocked_domains: ['fakenews.com'],
    });

    expect(result.text).toBe('O PIB cresceu 3,2%.');
    expect(result.sources).toEqual([
      { url: 'https://www.ibge.gov.br/pib', title: 'IBGE', type: 'url_citation' },
      { url: 'https://www.bcb.gov.br/pib', title: 'BCB', type: 'url_citation' },
    ]);
    expect(result.model).toBe('S5');
    // 1 busca (R$0,0165) + 2 páginas (R$0,066) + tokens:
    expect(result.costBrl).toBeCloseTo(0.0165 + 2 * 0.066 + (50 / 1e6) * 0.5 + (30 / 1e6) * 2.5, 6);

    expect(existsSync(result.artifactPath)).toBe(true);
    const artifact = JSON.parse(readFileSync(result.artifactPath, 'utf8')) as Record<string, unknown>;
    expect(artifact['query']).toBe('PIB Brasil 2026');
    expect(artifact['text']).toBe('O PIB cresceu 3,2%.');
  });

  test('rejeita mais de 100 domínios em cada filtro', async () => {
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: tempDir('ninho-ws-'),
      fetch: async () => jsonResponse({}),
    });
    const many = Array.from({ length: 101 }, (_, i) => `d${i}.gov.br`);
    expect(service.webSearch({ query: 'q', allowedDomains: many })).rejects.toThrow('100');
    expect(service.webSearch({ query: 'q', blockedDomains: many })).rejects.toThrow('100');
  });

  test('brSp força o modelo S5-br-sp', async () => {
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: tempDir('ninho-ws-'),
      brSp: true,
      sessionDir: tempDir('ninho-audit-'),
      fetch: mockFetch(captured, webSearchPayload),
    });
    const result = await service.webSearch({ query: 'q' });
    expect(result.model).toBe('S5-br-sp');
    expect(captured[0]?.body['model']).toBe('S5-br-sp');
  });
});

// ---------------------------------------------------------------------------
// data_ocean
// ---------------------------------------------------------------------------

const dataOceanPayload = {
  output: [
    {
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: 'Análise concluída.',
          annotations: [{ type: 'url_citation', url: 'https://dados.gov.br/x', title: 'Dados.gov' }],
        },
      ],
    },
    {
      type: 'code_execution_artifact',
      files: [{ filename: 'result.csv', text: 'a,b\n1,2' }],
    },
  ],
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
};

describe('NativeToolsService.dataOcean', () => {
  test('default sabia-4-thinking, stream:false, relatório + artefato de código', async () => {
    const workspace = tempDir('ninho-do-');
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      fetch: mockFetch(captured, dataOceanPayload),
    });

    const result = await service.dataOcean({ question: 'Cruzamento de dados do IBGE' });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.body['model']).toBe('sabia-4-thinking');
    expect(captured[0]?.body['stream']).toBe(false);
    expect(captured[0]?.body['store']).toBe(false);
    const tools = captured[0]?.body['tools'] as Array<Record<string, unknown>>;
    expect(tools).toEqual([{ type: 'data_ocean' }]);

    expect(result.text).toBe('Análise concluída.');
    expect(result.citations).toEqual([{ url: 'https://dados.gov.br/x', title: 'Dados.gov', type: 'url_citation' }]);
    expect(result.model).toBe('sabia-4-thinking');
    expect(result.codeArtifacts).toHaveLength(1);
    const codeArtifact = result.codeArtifacts[0] as NonNullable<(typeof result.codeArtifacts)[number]>;
    expect(codeArtifact.path.startsWith(join(workspace, '.ninho', 'artifacts', 'data-ocean-'))).toBe(true);
    expect(readFileSync(codeArtifact.path, 'utf8')).toBe('a,b\n1,2');

    expect(existsSync(result.artifactPath)).toBe(true);
    const report = readFileSync(result.artifactPath, 'utf8');
    expect(report).toContain('# Data Ocean');
    expect(report).toContain('Cruzamento de dados do IBGE');
    expect(report).toContain('Análise concluída.');
    expect(report).toContain('https://dados.gov.br/x');
    expect(report).toContain(codeArtifact.path);
  });

  test('brSp força sabia-4-thinking-br-sp', async () => {
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: tempDir('ninho-do-'),
      brSp: true,
      sessionDir: tempDir('ninho-audit-'),
      fetch: mockFetch(captured, dataOceanPayload),
    });
    const result = await service.dataOcean({ question: 'q' });
    expect(result.model).toBe('sabia-4-thinking-br-sp');
  });
});

// ---------------------------------------------------------------------------
// OCR com cache SHA-256
// ---------------------------------------------------------------------------

const ocrPayload = {
  choices: [{ message: { content: 'fallback-content' } }],
  extracted_files: [{ name: 'doc.pdf', text: 'linha 1\nlinha 2' }],
  usage: {
    ...baseUsage,
    extraction_details: { pages_medium: 2 },
  },
};

describe('NativeToolsService.ocr', () => {
  test('cache SHA-256: miss chama a API 1×; hit chama 0×; effort e arquivo diferentes refazem', async () => {
    const workspace = tempDir('ninho-ocr-');
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      fetch: mockFetch(captured, ocrPayload),
    });
    const filePath = join(workspace, 'doc.pdf');
    writeFileSync(filePath, 'CONTEUDO-ORIGINAL');

    // 1ª chamada: cache miss → 1 requisição, extrai de extracted_files
    const first = await service.ocr({ filePath });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://chat.maritaca.ai/api/v1/chat/completions');
    expect(captured[0]?.body['stream']).toBe(false);
    expect(captured[0]?.body['extraction_effort']).toBe('medium');
    expect(first.cached).toBe(false);
    expect(first.text).toBe('linha 1\nlinha 2');
    expect(first.preview).toBe('linha 1\nlinha 2');
    expect(first.effort).toBe('medium');
    expect(first.pages).toBe(2);
    // 2 páginas medium (R$0,02 cada) + tokens S5:
    expect(first.costBrl).toBeCloseTo(2 * 0.02 + (100 / 1e6) * 0.5 + (50 / 1e6) * 2.5, 6);
    expect(existsSync(first.cachePath)).toBe(true);
    expect(first.cachePath).toContain('.ninho');
    expect(existsSync(first.cachePath.replace(/\.json$/, '.md'))).toBe(true);

    // 2ª chamada (mesmo arquivo + effort): cache hit → ZERO requisições
    const second = await service.ocr({ filePath });
    expect(captured).toHaveLength(1); // nenhuma nova chamada
    expect(second.cached).toBe(true);
    expect(second.costBrl).toBe(0);
    expect(second.usage).toBeUndefined();
    expect(second.text).toBe('linha 1\nlinha 2');
    expect(second.sha256).toBe(first.sha256);
    expect(second.cachePath).toBe(first.cachePath);

    // effort diferente → cache miss de novo
    const advanced = await service.ocr({ filePath, effort: 'advanced' });
    expect(captured).toHaveLength(2);
    expect(captured[1]?.body['extraction_effort']).toBe('advanced');
    expect(advanced.cached).toBe(false);
    expect(advanced.cachePath.endsWith('_advanced.json')).toBe(true);

    // arquivo modificado (hash muda) → cache miss de novo
    writeFileSync(filePath, 'CONTEUDO-ALTERADO');
    const rehashed = await service.ocr({ filePath });
    expect(captured).toHaveLength(3);
    expect(rehashed.cached).toBe(false);
    expect(rehashed.sha256).not.toBe(first.sha256);
  });

  test('force:true ignora o cache e reextrai', async () => {
    const workspace = tempDir('ninho-ocr2-');
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      fetch: mockFetch(captured, ocrPayload),
    });
    const filePath = join(workspace, 'doc.pdf');
    writeFileSync(filePath, 'X');
    await service.ocr({ filePath });
    const forced = await service.ocr({ filePath, force: true });
    expect(captured).toHaveLength(2);
    expect(forced.cached).toBe(false);
  });

  test('envia type:file (PDF) e type:image_url (PNG) como data URI base64', async () => {
    const workspace = tempDir('ninho-ocr3-');
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      fetch: mockFetch(captured, ocrPayload),
    });
    const pdfPath = join(workspace, 'doc.pdf');
    const pngPath = join(workspace, 'img.png');
    writeFileSync(pdfPath, 'PDFBYTES');
    writeFileSync(pngPath, 'PNGBYTES');

    await service.ocr({ filePath: pdfPath });
    await service.ocr({ filePath: pngPath });

    const pdfContent = ((captured[0]?.body['messages'] as Array<Record<string, unknown>>)[0]?.['content'] as Array<Record<string, unknown>>)[1] ?? {};
    expect(pdfContent['type']).toBe('file');
    expect((pdfContent['file'] as Record<string, unknown>)['filename']).toBe('doc.pdf');
    expect(String((pdfContent['file'] as Record<string, unknown>)['file_data'])).toContain('data:application/pdf;base64,');

    const pngContent = ((captured[1]?.body['messages'] as Array<Record<string, unknown>>)[0]?.['content'] as Array<Record<string, unknown>>)[1] ?? {};
    expect(pngContent['type']).toBe('image_url');
    expect(String((pngContent['image_url'] as Record<string, unknown>)['url'])).toContain('data:image/png;base64,');
  });
});

// ---------------------------------------------------------------------------
// image_generation
// ---------------------------------------------------------------------------

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');

const imagePayload = {
  output: [
    { type: 'image_generation_call', result: PNG_B64, revised_prompt: 'prompt revisado' },
  ],
  usage: {
    input_tokens: 20,
    output_tokens: 10,
    total_tokens: 30,
    tool_execution_details: { images_generated: 1, reference_images: 2 },
  },
};

describe('NativeToolsService.imageGeneration', () => {
  test('usa stream:false, escreve PNG decodificado e calcula custo imagem + referências', async () => {
    const workspace = tempDir('ninho-img-');
    const captured: Captured[] = [];
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      fetch: mockFetch(captured, imagePayload),
    });
    const outPath = join(workspace, 'saida.png');
    const refPath = join(workspace, 'ref.png');
    writeFileSync(refPath, PNG_BYTES);

    const result = await service.imageGeneration({
      prompt: 'um sabiá azul',
      referenceImages: [refPath, refPath],
      outPath,
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://chat.maritaca.ai/api/v1/responses');
    expect(captured[0]?.body['stream']).toBe(false);
    expect(captured[0]?.body['store']).toBe(false);
    const tools = captured[0]?.body['tools'] as Array<Record<string, unknown>>;
    expect(tools).toEqual([{ type: 'image_generation' }]);
    const content = (captured[0]?.body['input'] as Array<Record<string, unknown>>)[0]?.['content'] as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: 'input_text', text: 'um sabiá azul' });
    expect(String((content[1] as Record<string, unknown>)['image_url'])).toContain('data:image/png;base64,');

    expect(result.revisedPrompt).toBe('prompt revisado');
    expect(result.model).toBe('S5');
    // R$0,25/imagem + 2×R$0,10/referência + tokens:
    expect(result.costBrl).toBeCloseTo(0.25 + 2 * 0.1 + (20 / 1e6) * 0.5 + (10 / 1e6) * 2.5, 6);

    const written = readFileSync(outPath);
    expect(written).toEqual(Buffer.from(PNG_BYTES));
  });

  test('sem tool_execution_details no usage, assume 1 imagem + N referências', async () => {
    const workspace = tempDir('ninho-img2-');
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: workspace,
      fetch: mockFetch([], {
        output: [{ type: 'image_generation_call', result: PNG_B64 }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }),
    });
    const result = await service.imageGeneration({ prompt: 'p', referenceImages: ['data:image/png;base64,' + PNG_B64] });
    expect(result.costBrl).toBeCloseTo(0.25 + 0.1 + (1 / 1e6) * 0.5 + (1 / 1e6) * 2.5, 6);
  });

  test('modelo sem suporte (sabiazinho-4) é rejeitado', async () => {
    const service = new NativeToolsService({
      apiKey: 'k',
      baseUrl: 'https://chat.maritaca.ai/api',
      workspaceDir: tempDir('ninho-img3-'),
      fetch: async () => jsonResponse({}),
    });
    expect(service.imageGeneration({ prompt: 'p', model: 'sabiazinho-4' })).rejects.toThrow('image_generation');
  });
});
