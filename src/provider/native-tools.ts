/**
 * Ninho — superpoderes server-side da Maritaca: `web_search`, `data_ocean`,
 * OCR com cache SHA-256 e `image_generation` (PLAN.md §2.2, §3.4).
 *
 * Invariante obrigatório: tools server-side exigem `stream: false` — TODAS as
 * chamadas desta classe são não-streaming. O texto extraído por OCR não
 * persiste na API: o cache local por SHA-256 é a fonte de verdade.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { BridgeToolHandlers, BridgeToolResult } from '../hands/bridge-server.ts';
import type { CustomFetch } from './maritaca.ts';
import { extractOutputText, normalizeBaseUrl } from './maritaca.ts';
import { enforceBrSpModel, BrSpAuditLogger, type BrSpAuditInput, type BrSpOperation } from './audit.ts';
import { withFlexRetry } from './flex.ts';
import { calculateCostBrl } from './pricing.ts';
import type { MaritacaModel, ResponseOutputItem, ServiceTier, TokenUsage } from '../types.ts';

// ---------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------

/** Fonte/citação extraída das anotações da resposta. */
export interface NativeSource {
  url?: string;
  title?: string;
  type?: string;
}

export interface NativeToolsOptions {
  apiKey: string;
  baseUrl: string;
  /** Raiz do workspace (`.ninho/` vive aqui). */
  workspaceDir: string;
  /** Diretório da sessão (usado para criar a trilha de auditoria BR-SP). */
  sessionDir?: string | undefined;
  sessionId?: string | undefined;
  brSp?: boolean | undefined;
  serviceTier?: ServiceTier | undefined;
  /** Flex: cai para `standard` ao esgotar as retentativas (padrão true). */
  flexFallback?: boolean | undefined;
  flexMaxRetries?: number | undefined;
  auditLogger?: BrSpAuditLogger | undefined;
  /** Fetch customizável para testes offline determinísticos. */
  fetch?: CustomFetch | undefined;
  /** Cache de OCR (padrão `<workspaceDir>/.ninho/cache/ocr`). */
  cacheDir?: string | undefined;
  /** Artefatos (padrão `<workspaceDir>/.ninho/artifacts`). */
  artifactsDir?: string | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  random?: (() => number) | undefined;
}

export class NativeToolsError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'NativeToolsError';
    this.status = status;
  }
}

export interface WebSearchOptions {
  query: string;
  allowedDomains?: string[] | undefined;
  blockedDomains?: string[] | undefined;
  model?: MaritacaModel | undefined;
  outPath?: string | undefined;
}

export interface WebSearchResult {
  text: string;
  sources: NativeSource[];
  artifactPath: string;
  model: string;
  usage: TokenUsage | undefined;
  costBrl: number | undefined;
}

export interface DataOceanOptions {
  question: string;
  outPath?: string | undefined;
  model?: MaritacaModel | undefined;
}

export interface CodeArtifact {
  path: string;
  filename: string;
}

export interface DataOceanResult {
  text: string;
  citations: NativeSource[];
  artifactPath: string;
  codeArtifacts: CodeArtifact[];
  model: string;
  usage: TokenUsage | undefined;
  costBrl: number | undefined;
}

export interface OcrOptions {
  filePath: string;
  effort?: 'medium' | 'advanced' | undefined;
  /** Ignora o cache e refaz o OCR mesmo com hash conhecido. */
  force?: boolean | undefined;
  model?: MaritacaModel | undefined;
}

export interface OcrResult {
  cached: boolean;
  sha256: string;
  effort: 'medium' | 'advanced';
  model: string;
  text: string;
  preview: string;
  cachePath: string;
  pages: number | undefined;
  usage: TokenUsage | undefined;
  costBrl: number | undefined;
}

export interface ImageGenerationOptions {
  prompt: string;
  /** Caminhos locais ou data URIs de imagens de referência. */
  referenceImages?: string[] | undefined;
  outPath?: string | undefined;
  model?: MaritacaModel | undefined;
}

export interface ImageGenerationResult {
  imagePath: string;
  revisedPrompt: string | undefined;
  model: string;
  usage: TokenUsage | undefined;
  costBrl: number;
}

// ---------------------------------------------------------------------------
// Internos
// ---------------------------------------------------------------------------

const MAX_WEB_SEARCH_DOMAINS = 100;
const OCR_PREVIEW_CHARS = 200;
const IMAGE_MODELS_BASE = new Set(['S5', 'S5-nano', 'sabia-4', 'sabia-4-thinking']);

interface RawResponsesPayload {
  output?: unknown[] | null;
  usage?: TokenUsage | undefined;
  model?: string;
}

interface RawChatCompletionsPayload {
  choices?: Array<{ message?: { content?: string | null } | undefined } | undefined>;
  extracted_files?: Array<{ name?: string; filename?: string; text?: string; content?: string } | undefined>;
  usage?: TokenUsage | undefined;
}

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.xml']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

const MIME_BY_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
};

function mimeForExtension(extension: string): string {
  return MIME_BY_EXTENSION[extension.toLowerCase()] ?? 'application/octet-stream';
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 10);
}

function roundBrl(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Escrita atômica: tmp + rename (nunca deixa JSON parcial no cache). */
function writeTextAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, data, 'utf8');
  renameSync(tmp, path);
}

function dirname(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index > 0 ? path.slice(0, index) : '.';
}

/** Fontes/citações a partir de `annotations` nas partes `output_text`. */
function extractSources(output: unknown[]): NativeSource[] {
  const sources: NativeSource[] = [];
  const seen = new Set<string>();
  for (const item of output) {
    if (typeof item !== 'object' || item === null) continue;
    const content = (item as Record<string, unknown>)['content'];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue;
      const annotations = (part as Record<string, unknown>)['annotations'];
      if (!Array.isArray(annotations)) continue;
      for (const annotation of annotations) {
        if (typeof annotation !== 'object' || annotation === null) continue;
        const record = annotation as Record<string, unknown>;
        const citation =
          typeof record['url_citation'] === 'object' && record['url_citation'] !== null
            ? (record['url_citation'] as Record<string, unknown>)
            : {};
        const url = typeof record['url'] === 'string' ? record['url'] : typeof citation['url'] === 'string' ? citation['url'] : undefined;
        const title =
          typeof record['title'] === 'string' ? record['title'] : typeof citation['title'] === 'string' ? citation['title'] : undefined;
        const type = typeof record['type'] === 'string' ? record['type'] : undefined;
        const key = `${url ?? ''}|${title ?? ''}`;
        if (url === undefined && title === undefined) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        sources.push({
          ...(url !== undefined ? { url } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(type !== undefined ? { type } : {}),
        });
      }
    }
  }
  return sources;
}

/**
 * Artefatos de `code_execution` (`code_execution_artifact`). `text` é salvo
 * como UTF-8; `content` é interpretado como base64 e decodificado.
 */
function extractCodeArtifacts(output: unknown[]): Array<{ filename: string; data: string; encoding: 'utf8' | 'base64' }> {
  const artifacts: Array<{ filename: string; data: string; encoding: 'utf8' | 'base64' }> = [];
  for (const item of output) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record['type'] !== 'code_execution_artifact') continue;
    const files = Array.isArray(record['files']) ? record['files'] : [record];
    for (const file of files) {
      if (typeof file !== 'object' || file === null) continue;
      const fileRecord = file as Record<string, unknown>;
      const filename = typeof fileRecord['filename'] === 'string' ? fileRecord['filename'] : `artifact-${artifacts.length + 1}`;
      if (typeof fileRecord['text'] === 'string') {
        artifacts.push({ filename, data: fileRecord['text'], encoding: 'utf8' });
      } else if (typeof fileRecord['content'] === 'string') {
        artifacts.push({ filename, data: fileRecord['content'], encoding: 'base64' });
      }
    }
  }
  return artifacts;
}

/**
 * Normaliza o `usage` cru da API: campos podem ser `null` (observado na API
 * real com tools server-side) e `calculateCostBrl` exige objetos ou ausência.
 */
function normalizeUsage(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  const number_ = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
  const inputTokens = number_(rec['input_tokens']);
  const outputTokens = number_(rec['output_tokens']);
  const totalTokens = number_(rec['total_tokens']);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined;
  const toolDetails =
    typeof rec['tool_execution_details'] === 'object' && rec['tool_execution_details'] !== null
      ? (rec['tool_execution_details'] as NonNullable<TokenUsage['tool_execution_details']>)
      : undefined;
  const extractionDetails =
    typeof rec['extraction_details'] === 'object' && rec['extraction_details'] !== null
      ? (rec['extraction_details'] as NonNullable<TokenUsage['extraction_details']>)
      : undefined;
  const inputDetails =
    typeof rec['input_tokens_details'] === 'object' && rec['input_tokens_details'] !== null
      ? (rec['input_tokens_details'] as NonNullable<TokenUsage['input_tokens_details']>)
      : undefined;
  const outputDetails =
    typeof rec['output_tokens_details'] === 'object' && rec['output_tokens_details'] !== null
      ? (rec['output_tokens_details'] as NonNullable<TokenUsage['output_tokens_details']>)
      : undefined;
  return {
    input_tokens: inputTokens,
    ...(inputDetails !== undefined ? { input_tokens_details: inputDetails } : {}),
    output_tokens: outputTokens,
    ...(outputDetails !== undefined ? { output_tokens_details: outputDetails } : {}),
    total_tokens: totalTokens,
    ...(toolDetails !== undefined ? { tool_execution_details: toolDetails } : {}),
    ...(extractionDetails !== undefined ? { extraction_details: extractionDetails } : {}),
  };
}

function supportsImageGeneration(model: string): boolean {
  const base = model.endsWith('-br-sp') ? model.slice(0, -'-br-sp'.length) : model;
  return IMAGE_MODELS_BASE.has(base);
}

/** Converte caminho local ou data URI em data URI `image_url`. */
function toImageDataUri(reference: string): string {
  if (reference.startsWith('data:')) return reference;
  const extension = extname(reference).toLowerCase();
  const base64 = readFileSync(reference).toString('base64');
  return `data:${mimeForExtension(extension)};base64,${base64}`;
}

// ---------------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------------

/**
 * Fachada dos recursos server-side da Maritaca. Toda chamada usa
 * `stream: false`, `store: false`, respeita BR-SP (modelo + auditoria) e
 * suporta o Flex Tier (backoff + jitter, fallback opcional).
 */
export class NativeToolsService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly brSp: boolean;
  private readonly serviceTier: ServiceTier;
  private readonly flexFallback: boolean;
  private readonly flexMaxRetries: number;
  private readonly audit: BrSpAuditLogger | undefined;
  private readonly doFetch: CustomFetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  /** Cache de OCR (padrão `<workspaceDir>/.ninho/cache/ocr`). */
  readonly cacheDir: string;
  /** Artefatos de busca/relatórios/imagens (padrão `<workspaceDir>/.ninho/artifacts`). */
  readonly artifactsDir: string;

  constructor(options: NativeToolsOptions) {
    if (options.apiKey.length === 0) {
      throw new Error('MARITACA_API_KEY ausente: NativeToolsService exige a chave (ela nunca sai daqui).');
    }
    this.apiKey = options.apiKey;
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.brSp = options.brSp ?? false;
    this.serviceTier = options.serviceTier ?? 'standard';
    this.flexFallback = options.flexFallback ?? true;
    this.flexMaxRetries = options.flexMaxRetries ?? 4;
    this.audit =
      options.auditLogger ??
      (this.brSp && options.sessionDir !== undefined
        ? new BrSpAuditLogger(options.sessionDir, options.sessionId)
        : undefined);
    this.doFetch = options.fetch ?? globalThis.fetch;
    this.sleepFn = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.randomFn = options.random ?? Math.random;
    this.cacheDir = options.cacheDir ?? join(options.workspaceDir, '.ninho', 'cache', 'ocr');
    this.artifactsDir = options.artifactsDir ?? join(options.workspaceDir, '.ninho', 'artifacts');
  }

  // -- infraestrutura ------------------------------------------------------

  /** Resolve o modelo efetivo: BR-SP força o sufixo `-br-sp` (idempotente). */
  private resolveModel(model: MaritacaModel | undefined, fallback: 'S5' | 'sabia-4-thinking'): string {
    const chosen = model ?? fallback;
    return this.brSp ? enforceBrSpModel(chosen) : chosen;
  }

  private writeAudit(
    operation: BrSpOperation,
    requestedModel: string,
    effectiveModel: string,
    endpoint: string,
    status: BrSpAuditInput['status'],
    usage?: TokenUsage | undefined,
    costBrl?: number | undefined,
    note?: string | undefined,
  ): void {
    if (this.audit === undefined) return;
    this.audit.log({
      operation,
      requestedModel,
      effectiveModel,
      serviceTier: this.serviceTier,
      endpoint,
      status,
      ...(usage !== undefined ? { usage } : {}),
      ...(costBrl !== undefined ? { costBrl } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  private async requestJson<T>(url: string, body: Record<string, unknown>): Promise<T> {
    let response: Response;
    try {
      response = await this.doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new NativeToolsError(`Falha de rede na chamada à Maritaca: ${message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      throw new NativeToolsError(
        `API Maritaca falhou (${response.status}): ${text.slice(0, 500)}`,
        response.status,
      );
    }
    return JSON.parse(text) as T;
  }

  /**
   * `POST /v1/responses` com `stream: false` e `store: false` SEMPRE. No Flex,
   * apenas a requisição inicial é retentada (429/503/529/timeout/fila).
   */
  private async postResponses(
    operation: BrSpOperation,
    model: string,
    input: unknown[],
    tools: unknown[],
  ): Promise<RawResponsesPayload> {
    const endpoint = `${this.baseUrl}/responses`;
    const call = async (tier: ServiceTier, _attempt: number): Promise<RawResponsesPayload> => {
      const body: Record<string, unknown> = {
        model,
        input,
        tools,
        store: false,
        stream: false,
      };
      if (tier === 'flex') body['service_tier'] = 'flex';
      return await this.requestJson<RawResponsesPayload>(endpoint, body);
    };

    try {
      if (this.serviceTier === 'flex') {
        const flex = await withFlexRetry(call, {
          serviceTier: 'flex',
          maxRetries: this.flexMaxRetries,
          fallbackToStandard: this.flexFallback,
          sleep: this.sleepFn,
          random: this.randomFn,
        });
        return flex.result;
      }
      return await call('standard', 1);
    } catch (error) {
      this.writeAudit(operation, model, model, endpoint, 'error', undefined, undefined, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private costOf(model: string, usage: TokenUsage | undefined): number | undefined {
    if (usage === undefined) return undefined;
    return roundBrl(calculateCostBrl({ model, usage, serviceTier: this.serviceTier }).totalCost);
  }

  // -- superpoderes --------------------------------------------------------

  /**
   * Busca web nativa (`web_search`, todos os modelos) com filtros de domínio
   * (máx. 100 em cada lista) e artefato JSON estruturado em disco.
   */
  async webSearch(options: WebSearchOptions): Promise<WebSearchResult> {
    if ((options.allowedDomains?.length ?? 0) > MAX_WEB_SEARCH_DOMAINS) {
      throw new Error(`allowedDomains aceita no máximo ${MAX_WEB_SEARCH_DOMAINS} domínios.`);
    }
    if ((options.blockedDomains?.length ?? 0) > MAX_WEB_SEARCH_DOMAINS) {
      throw new Error(`blockedDomains aceita no máximo ${MAX_WEB_SEARCH_DOMAINS} domínios.`);
    }

    const requestedModel = options.model ?? 'S5';
    const model = this.resolveModel(options.model, 'S5');
    const filters: Record<string, string[]> = {
      ...(options.allowedDomains !== undefined ? { allowed_domains: options.allowedDomains } : {}),
      ...(options.blockedDomains !== undefined ? { blocked_domains: options.blockedDomains } : {}),
    };
    const tool: Record<string, unknown> = { type: 'web_search' };
    if (Object.keys(filters).length > 0) tool['filters'] = filters;

    const raw = await this.postResponses('web_search', model, [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: options.query }] },
    ], [tool]);

    const output = raw.output ?? [];
    const text = extractOutputText(output as ResponseOutputItem[]);
    const sources = extractSources(output);
    const usage = normalizeUsage(raw.usage);
    const costBrl = this.costOf(model, usage);

    const artifactPath =
      options.outPath ?? join(this.artifactsDir, `search-${stamp()}-${shortHash(options.query)}.json`);
    writeTextAtomic(
      artifactPath,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          query: options.query,
          model,
          text,
          sources,
          usage,
          costBrl,
        },
        null,
        2,
      ),
    );

    this.writeAudit('web_search', requestedModel, model, `${this.baseUrl}/responses`, 'ok', usage, costBrl);
    return { text, sources, artifactPath, model, usage, costBrl };
  }

  /**
   * Data Ocean em `sabia-4-thinking` (ativar `data_ocean` liga `web_search` e
   * `code_execution` server-side automaticamente). Salva relatório Markdown e
   * artefatos de execução de código em disco.
   */
  async dataOcean(options: DataOceanOptions): Promise<DataOceanResult> {
    const requestedModel = options.model ?? 'sabia-4-thinking';
    const model = this.resolveModel(options.model, 'sabia-4-thinking');

    const raw = await this.postResponses('data_ocean', model, [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: options.question }] },
    ], [{ type: 'data_ocean' }]);

    const output = raw.output ?? [];
    const text = extractOutputText(output as ResponseOutputItem[]);
    const citations = extractSources(output);
    const usage = normalizeUsage(raw.usage);
    const costBrl = this.costOf(model, usage);

    const baseName = `data-ocean-${stamp()}`;
    const artifactDir = join(this.artifactsDir, baseName);
    const codeArtifacts: CodeArtifact[] = [];
    for (const artifact of extractCodeArtifacts(output)) {
      const path = join(artifactDir, artifact.filename);
      mkdirSync(artifactDir, { recursive: true });
      writeFileSync(path, artifact.data, artifact.encoding === 'utf8' ? 'utf8' : 'base64');
      codeArtifacts.push({ path, filename: artifact.filename });
    }

    const artifactPath = options.outPath ?? join(this.artifactsDir, `${baseName}.md`);
    const reportLines = [
      `# Data Ocean — ${new Date().toISOString()}`,
      '',
      `**Modelo:** \`${model}\``,
      '',
      `## Pergunta`,
      '',
      options.question,
      '',
      `## Resposta`,
      '',
      text,
    ];
    if (citations.length > 0) {
      reportLines.push('', '## Citações', '');
      for (const citation of citations) {
        reportLines.push(citation.url !== undefined ? `- [${citation.title ?? citation.url}](${citation.url})` : `- ${citation.title ?? ''}`);
      }
    }
    if (codeArtifacts.length > 0) {
      reportLines.push('', '## Artefatos de execução de código', '');
      for (const artifact of codeArtifacts) {
        reportLines.push(`- \`${artifact.path}\``);
      }
    }
    if (usage !== undefined) {
      reportLines.push('', '## Uso', '', '```json', JSON.stringify(usage, null, 2), '```');
    }
    writeTextAtomic(artifactPath, `${reportLines.join('\n')}\n`);

    this.writeAudit('data_ocean', requestedModel, model, `${this.baseUrl}/responses`, 'ok', usage, costBrl);
    return { text, citations, artifactPath, codeArtifacts, model, usage, costBrl };
  }

  /**
   * OCR/documentos via `/chat/completions` com cache persistente SHA-256.
   * Cache hit ⇒ ZERO chamadas à API e custo R$ 0. Cache miss ⇒ chama a API,
   * grava `<sha256>_<effort>.json` + `.md` atomicamente e audita.
   */
  async ocr(options: OcrOptions): Promise<OcrResult> {
    const effort = options.effort ?? 'medium';
    const requestedModel = options.model ?? 'S5';
    const bytes = readFileSync(options.filePath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const model = this.resolveModel(options.model, 'S5');

    const cachePath = join(this.cacheDir, `${sha256}_${effort}.json`);
    if (options.force !== true && existsSync(cachePath)) {
      try {
        const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as {
          text?: string;
          preview?: string;
          pages?: number;
          model?: string;
        };
        if (typeof cached.text === 'string') {
          this.writeAudit('ocr', requestedModel, model, `${this.baseUrl}/chat/completions`, 'ok', undefined, 0, 'cache hit');
          return {
            cached: true,
            sha256,
            effort,
            model: typeof cached.model === 'string' ? cached.model : model,
            text: cached.text,
            preview: cached.preview ?? cached.text.slice(0, OCR_PREVIEW_CHARS),
            cachePath,
            pages: cached.pages,
            usage: undefined,
            costBrl: 0,
          };
        }
      } catch {
        // Cache corrompido: tratar como miss e reextrair.
      }
    }

    const extension = extname(options.filePath).toLowerCase();
    const mime = mimeForExtension(extension);
    const fileName = basename(options.filePath);
    let parts: Record<string, unknown>[];
    if (TEXT_EXTENSIONS.has(extension)) {
      parts = [{ type: 'text', text: `Conteúdo integral do arquivo ${fileName}:\n\n${bytes.toString('utf8')}` }];
    } else if (IMAGE_EXTENSIONS.has(extension)) {
      parts = [{ type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } }];
    } else {
      parts = [{ type: 'file', file: { filename: fileName, file_data: `data:${mime};base64,${bytes.toString('base64')}` } }];
    }

    const endpoint = `${this.baseUrl}/chat/completions`;
    const call = async (tier: ServiceTier, _attempt: number): Promise<RawChatCompletionsPayload> => {
      const body: Record<string, unknown> = {
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: `Extraia o conteúdo integral do arquivo anexado (${fileName}).` },
              ...parts,
            ],
          },
        ],
        stream: false,
        extraction_effort: effort,
      };
      if (tier === 'flex') body['service_tier'] = 'flex';
      return await this.requestJson<RawChatCompletionsPayload>(endpoint, body);
    };

    let raw: RawChatCompletionsPayload;
    try {
      if (this.serviceTier === 'flex') {
        const flex = await withFlexRetry(call, {
          serviceTier: 'flex',
          maxRetries: this.flexMaxRetries,
          fallbackToStandard: this.flexFallback,
          sleep: this.sleepFn,
          random: this.randomFn,
        });
        raw = flex.result;
      } else {
        raw = await call('standard', 1);
      }
    } catch (error) {
      this.writeAudit('ocr', requestedModel, model, endpoint, 'error', undefined, undefined, error instanceof Error ? error.message : String(error));
      throw error;
    }

    const extracted = (raw.extracted_files ?? [])
      .map((file) => (file?.text ?? file?.content ?? '').trim())
      .filter((text) => text.length > 0);
    const choiceText = raw.choices?.[0]?.message?.content ?? '';
    const text = extracted.length > 0 ? extracted.join('\n\n') : choiceText;
    const usage = normalizeUsage(raw.usage);
    const pages =
      (usage?.extraction_details?.pages_medium ?? 0) + (usage?.extraction_details?.pages_advanced ?? 0);
    const costBrl = this.costOf(model, usage) ?? 0;
    const preview = text.slice(0, OCR_PREVIEW_CHARS);

    const cachePayload = {
      sha256,
      effort,
      model,
      cachedAt: new Date().toISOString(),
      text,
      preview,
      pages: pages > 0 ? pages : undefined,
      usage,
      costBrl,
    };
    writeTextAtomic(cachePath, JSON.stringify(cachePayload, null, 2));
    writeTextAtomic(
      `${cachePath.slice(0, -'.json'.length)}.md`,
      [`# OCR — ${fileName}`, '', `- **sha256:** \`${sha256}\``, `- **effort:** ${effort}`, `- **páginas:** ${pages > 0 ? pages : '—'}`, '', '---', '', text, ''].join('\n'),
    );

    this.writeAudit('ocr', requestedModel, model, endpoint, 'ok', usage, costBrl);
    return {
      cached: false,
      sha256,
      effort,
      model,
      text,
      preview,
      cachePath,
      pages: pages > 0 ? pages : undefined,
      usage,
      costBrl,
    };
  }

  /**
   * Geração de imagens nativa (`image_generation` em S5/S5-nano/Sabiá 4).
   * Custo: R$ 0,25/imagem + R$ 0,10/imagem de referência (mais tokens).
   */
  async imageGeneration(options: ImageGenerationOptions): Promise<ImageGenerationResult> {
    const requestedModel = options.model ?? 'S5';
    const model = this.resolveModel(options.model, 'S5');
    if (!supportsImageGeneration(model)) {
      throw new Error(`image_generation não é suportado pelo modelo ${JSON.stringify(model)}.`);
    }
    const referenceImages = options.referenceImages ?? [];
    const referenceDataUris = referenceImages.map(toImageDataUri);

    const raw = await this.postResponses('image_generation', model, [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: options.prompt },
          ...referenceDataUris.map((image_url) => ({ type: 'input_image', image_url })),
        ],
      },
    ], [{ type: 'image_generation' }]);

    const output = raw.output ?? [];
    let base64: string | undefined;
    let revisedPrompt: string | undefined;
    for (const item of output) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as Record<string, unknown>;
      if (record['type'] !== 'image_generation_call') continue;
      if (typeof record['result'] === 'string') base64 = record['result'];
      else if (typeof record['b64_json'] === 'string') base64 = record['b64_json'];
      if (typeof record['revised_prompt'] === 'string') revisedPrompt = record['revised_prompt'];
      break;
    }
    if (base64 === undefined) {
      const note = 'resposta sem image_generation_call com base64';
      this.writeAudit('image_generation', requestedModel, model, `${this.baseUrl}/responses`, 'error', undefined, undefined, note);
      throw new NativeToolsError(`image_generation falhou: ${note}`);
    }

    const imagePath = options.outPath ?? join(this.artifactsDir, `image-${stamp()}.png`);
    mkdirSync(dirname(imagePath), { recursive: true });
    writeFileSync(imagePath, Buffer.from(base64, 'base64'));

    // Custo: imagens geradas + referências + tokens. Quando o `usage` não
    // traz `tool_execution_details`, assume 1 imagem gerada + N referências.
    const usage = normalizeUsage(raw.usage);
    const details = usage?.tool_execution_details;
    const enrichedUsage: TokenUsage | undefined =
      usage === undefined
        ? undefined
        : {
            ...usage,
            tool_execution_details: {
              images_generated: details?.images_generated ?? 1,
              reference_images: details?.reference_images ?? referenceImages.length,
            },
          };
    const costBrl = enrichedUsage !== undefined
      ? (this.costOf(model, enrichedUsage) ?? 0)
      : roundBrl(1 * 0.25 + referenceImages.length * 0.1);

    this.writeAudit('image_generation', requestedModel, model, `${this.baseUrl}/responses`, 'ok', enrichedUsage, costBrl);
    return { imagePath, revisedPrompt, model, usage: enrichedUsage, costBrl };
  }
}

// ---------------------------------------------------------------------------
// Adaptador BridgeServer ← NativeToolsService
// ---------------------------------------------------------------------------

const BRIDGE_SUMMARY_CHARS = 1_200;

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n… [truncado; texto integral no artefato]`;
}

/**
 * Conecta um `NativeToolsService` ao `BridgeServer`: traduz os contratos de
 * rota (`/search`, `/data-ocean`, `/ocr`, `/image`) para chamadas de serviço
 * e devolve `BridgeToolResult` com custo/tokens para o medidor da sessão.
 */
export function bridgeHandlersFromService(service: NativeToolsService): BridgeToolHandlers {
  return {
    async webSearch(req): Promise<BridgeToolResult> {
      try {
        const result = await service.webSearch({
          query: req.query,
          ...(req.allowDomains !== undefined ? { allowedDomains: req.allowDomains } : {}),
          ...(req.blockedDomains !== undefined ? { blockedDomains: req.blockedDomains } : {}),
          ...(req.model !== undefined ? { model: req.model } : {}),
          ...(req.out !== undefined ? { outPath: req.out } : {}),
        });
        return {
          ok: true,
          operation: 'search',
          model: result.model,
          summary: truncate(result.text, BRIDGE_SUMMARY_CHARS),
          outputPath: result.artifactPath,
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          ...(result.costBrl !== undefined ? { costBrl: result.costBrl } : {}),
          data: { sources: result.sources },
        };
      } catch (error) {
        return {
          ok: false,
          operation: 'search',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async dataOcean(req): Promise<BridgeToolResult> {
      try {
        const result = await service.dataOcean({
          question: req.question,
          ...(req.model !== undefined ? { model: req.model } : {}),
          ...(req.out !== undefined ? { outPath: req.out } : {}),
        });
        return {
          ok: true,
          operation: 'data_ocean',
          model: result.model,
          summary: truncate(result.text, BRIDGE_SUMMARY_CHARS),
          outputPath: result.artifactPath,
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          ...(result.costBrl !== undefined ? { costBrl: result.costBrl } : {}),
          data: { citations: result.citations, codeArtifacts: result.codeArtifacts },
        };
      } catch (error) {
        return {
          ok: false,
          operation: 'data_ocean',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async ocr(req): Promise<BridgeToolResult> {
      try {
        const result = await service.ocr({
          filePath: req.filePath,
          ...(req.effort !== undefined ? { effort: req.effort } : {}),
          ...(req.force === true ? { force: true } : {}),
        });
        return {
          ok: true,
          operation: 'ocr',
          model: result.model,
          cacheHit: result.cached,
          summary: truncate(result.preview, BRIDGE_SUMMARY_CHARS),
          outputPath: result.cachePath,
          // Cache hit ⇒ zero chamadas à API: custo forçado para R$ 0 e sem
          // usage (nada a somar nos tokens da sessão).
          costBrl: result.cached ? 0 : (result.costBrl ?? 0),
          ...(result.cached ? {} : result.usage !== undefined ? { usage: result.usage } : {}),
          data: { sha256: result.sha256, effort: result.effort, pages: result.pages },
        };
      } catch (error) {
        return {
          ok: false,
          operation: 'ocr',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async imageGeneration(req): Promise<BridgeToolResult> {
      try {
        const result = await service.imageGeneration({
          prompt: req.prompt,
          ...(req.refs !== undefined ? { referenceImages: req.refs } : {}),
          ...(req.out !== undefined ? { outPath: req.out } : {}),
          ...(req.model !== undefined ? { model: req.model } : {}),
        });
        return {
          ok: true,
          operation: 'image',
          model: result.model,
          summary: result.revisedPrompt ?? 'imagem gerada',
          outputPath: result.imagePath,
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          costBrl: result.costBrl,
        };
      } catch (error) {
        return {
          ok: false,
          operation: 'image',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
