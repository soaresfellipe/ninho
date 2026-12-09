/**
 * Ninho — loop agêntico core (desacoplado de CLI/TUI).
 *
 * Liga `MaritacaClient` + `ReasoningVault` + `Transcript` + `SessionStore` +
 * `SessionMeter` + `Hand` + política de risco em torno do perfil `freehand`.
 *
 * Fluxo de turno (`runTurn`):
 *  1. mensagem do usuário entra no transcript canônico + `turn_start`;
 *  2. até `maxSteps` passos: `syncBeforeTurn` (rollback → feedback ao
 *     modelo), chamada streaming (`store: false`), `recordTurn` no medidor,
 *     projeção dos itens de output no transcript (reasoning cifrado → cofre,
 *     `content: []` no canônico), execução de `function_call`s via `Hand`
 *     com política e linha `[ninho]` anexada ao output;
 *  3. sem novos `function_call`s → turno encerra com texto final.
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ensureSessionDir, resolveEffectiveModel, type NinhoConfig } from '../config.ts';
import {
  BridgeServer,
  type BridgeMcpRequest,
  type BridgeToolHandlers,
  type BridgeToolResult,
  type BridgeToolUsageEvent,
} from '../hands/bridge-server.ts';
import { bridgeHandlersFromService, type NativeToolsService } from '../provider/native-tools.ts';
import { McpBridge, McpBridgeError, type McpToolSummary } from '../extensions/mcp-bridge.ts';
import {
  buildProgressiveContextBlock,
  type ProgressiveContext,
  type SkillIndexEntry,
} from '../extensions/skills.ts';
import type { BrSpAuditLogger } from '../provider/audit.ts';
import type {
  ApprovalPromptFn,
  FunctionCallOutputItem,
  Hand,
  HarnessProfile,
  MaritacaModel,
  ReasoningContext,
  ReasoningEffort,
  ReasoningSummaryMode,
  ReasoningSummaryPart,
  ResponseInputItem,
  ResponseOutputItem,
  RiskLevel,
  ServiceTier,
  TokenUsage,
  TrustMode,
  TurnTelemetry,
} from '../types.ts';
import {
  MaritacaClient,
  buildPromptCacheKey,
  extractOutputText,
  type MaritacaResponse,
} from '../provider/maritaca.ts';
import { getModelSpec } from '../provider/pricing.ts';
import { ReasoningVault } from '../provider/reasoning-vault.ts';
import { SessionMeter } from '../session/meter.ts';
import { SessionStore } from '../session/store.ts';
import { Transcript } from '../session/transcript.ts';
import { evaluatePolicy } from './policy.ts';
import { freehandProfile } from './profiles/freehand.ts';
import {
  buildGuidedInstructions,
  executeGuidedLocalTool,
  guidedTools,
  resolveEffectiveProfile,
} from './profiles/guided.ts';
import { compactTranscriptItems, shouldAutoCompact } from './compaction.ts';
import {
  HookRunner,
  createDeclarativeHooksFromConfig,
  extractTargetPath,
  type Hook,
} from './hooks.ts';
import {
  collectVerificationContext,
  runVerifier,
  runWorker,
  runWorkersParallel,
  type ParallelWorkerTask,
  type ParallelWorkersResult,
  type VerifierRunOptions,
  type VerifierVerdict,
  type WorkerMode,
  type WorkerResult,
  type WorkerSharedOptions,
  type WorkerTaskOptions,
} from './subagents.ts';
import { clampTimeoutSeconds } from '../hands/interface.ts';

export const DEFAULT_MAX_STEPS = 40;

/**
 * Default de `maxSteps` para `ninho run` (headless): tarefas long-horizon
 * truncavam com 40 passos (Issue #3); o modo headless não paga o custo de
 * interação do REPL e pode pagar mais passos por turno.
 */
export const DEFAULT_HEADLESS_MAX_STEPS = 200;

/** Fração de `maxSteps` que dispara o aviso proativo de orçamento restante. */
export const BUDGET_WARNING_FRACTION = 0.8;

/**
 * Aviso proativo de orçamento restante para o passo atual do turno (Issue #3).
 *
 * Regras determinísticas e fáceis de testar:
 * - Ao cruzar ~80% de `maxSteps` (`step === Math.ceil(maxSteps * 0.8)`),
 *   DESDE que sobre pelo menos 1 passo (o aviso "restam 0" é absurdo);
 * - No último passo antes do corte (quando há mais de 1 passo no total),
 *   pedindo resposta final sem novas tool calls;
 * - `maxSteps <= 1` nunca avisa (tarefa trivial não precisa de orçamento).
 *
 * O retorno entra SOMENTE no transcript (mensagem `user` no tail do canônico,
 * mesmo mecanismo append-only do feedback de rollback) — NUNCA em
 * `instructions`, preservando o prefixo estático do KV-cache (invariante 5).
 */
export function budgetWarningForStep(step: number, maxSteps: number): string | undefined {
  if (maxSteps <= 1) return undefined;
  const threshold = Math.ceil(maxSteps * BUDGET_WARNING_FRACTION);
  if (step === threshold && step < maxSteps) {
    const remaining = maxSteps - step;
    return (
      `[ninho] Aviso de orçamento: restam ${remaining} de ${maxSteps} passos; ` +
      `finalize a implementação, rode os testes finais e salve/verifique o trabalho antes do limite.`
    );
  }
  if (step === maxSteps) {
    return (
      `[ninho] Aviso de orçamento: este é o último passo (${step} de ${maxSteps}); ` +
      `entregue agora a resposta final sem novas tool calls.`
    );
  }
  return undefined;
}

const SESSION_CONTEXT_HEADER_START = '[Contexto da sessão]';
const SESSION_CONTEXT_HEADER_END = '[/Contexto da sessão]';

/**
 * Formata o prefixo fixo de contexto da sessão injetado na primeira mensagem
 * do usuário (`input[0]`), mantendo `instructions` 100% estáticas cross-task.
 */
export function formatFirstTurnUserMessage(params: {
  userText: string;
  workspaceDir: string;
  transcriptPath: string;
  platform?: 'windows' | 'posix' | (string & {});
}): string {
  const ws = params.workspaceDir.replaceAll('\\', '/');
  const transcript = params.transcriptPath.replaceAll('\\', '/');
  const shellName =
    (params.platform ?? (process.platform === 'win32' ? 'windows' : 'posix')) === 'windows'
      ? 'PowerShell 7'
      : 'Bash';
  return (
    `${SESSION_CONTEXT_HEADER_START}\n` +
    `- Workspace: ${ws}\n` +
    `- Transcript: ${transcript}\n` +
    `- Shell: ${shellName}\n` +
    `${SESSION_CONTEXT_HEADER_END}\n\n` +
    `${params.userText}`
  );
}

/** Remove o cabeçalho interno `[Contexto da sessão]` ao exibir histórico ao usuário. */
export function stripSessionContextHeader(text: string): string {
  if (!text.startsWith(SESSION_CONTEXT_HEADER_START)) return text;
  const endMarker = `${SESSION_CONTEXT_HEADER_END}\n\n`;
  const endIdx = text.indexOf(endMarker);
  if (endIdx === -1) return text;
  return text.slice(endIdx + endMarker.length);
}

/** Callbacks de progresso para superfícies (TUI/headless) assinarem. */
export interface LoopCallbacks {
  onTextDelta?: ((delta: string) => void) | undefined;
  onReasoningSummaryDelta?: ((delta: string) => void) | undefined;
  onReasoningTextDelta?: ((delta: string) => void) | undefined;
  onTranscriptEdit?:
    | ((result: { edited: boolean; rolledBack: boolean; error?: string }) => void)
    | undefined;
  onToolCall?:
    | ((info: { command: string; timeoutS: number; risk: RiskLevel; decision: string }) => void)
    | undefined;
  onToolOutput?: ((chunk: string) => void) | undefined;
  onTurnEnd?: ((telemetry: TurnTelemetry, meterLine: string) => void) | undefined;
  /** Telemetria de CADA passo de API (o turno pode ter vários passos). */
  onStepTelemetry?: ((telemetry: TurnTelemetry) => void) | undefined;
  /** Detalhe do rollback (edição inválida do transcript) — para a TUI. */
  onRollbackFeedback?: ((detail: string) => void) | undefined;
}

export interface AgentSessionOptions {
  config: NinhoConfig;
  workspaceDir: string;
  sessionId: string;
  /**
   * Sobrescreve o diretório da sessão (usado pelos subagentes:
   * `<parentSessionDir>/subagents/<workerId>`). Por padrão:
   * `<workspace>/.ninho/sessions/<sessionId>`.
   */
  sessionDir?: string | undefined;
  client: MaritacaClient;
  hand: Hand;
  /** `false` em headless (`ninho run`): risco alto é negado direto. */
  interactive: boolean;
  approvalPrompt?: ApprovalPromptFn | undefined;
  maxSteps?: number | undefined;
  serviceTier?: ServiceTier | undefined;
  callbacks?: LoopCallbacks | undefined;
  /** Retoma a sessão existente no disco (transcript + cofre). */
  resume?: boolean | undefined;
  /**
   * Serviço de tools nativas Maritaca (web_search, data_ocean, OCR, imagens).
   * Quando presente (e `disableBridge` não estiver ativo), a sessão sobe um
   * `BridgeServer` local e injeta `NINHO_BRIDGE_URL/TOKEN` + `bin/` no PATH
   * dos comandos de shell — sem nunca expor a API key ao subprocesso.
   */
  nativeTools?: NativeToolsService | undefined;
  /** Desliga a ponte explicitamente (testes offline / modo sem rede). */
  disableBridge?: boolean | undefined;
  /** Soberania BR-SP (exibida no /status e aplicada em client/tools). */
  brSp?: boolean | undefined;
  /** Trilha de auditoria BR-SP (caminho exibido no /status). */
  auditLogger?: BrSpAuditLogger | undefined;
  /** Hooks programáticos extras (além dos declarativos em `config.hooks`). */
  hooks?: readonly Hook[] | undefined;
}

export interface TurnResult {
  finalText: string;
  telemetry: TurnTelemetry;
  meterLine: string;
  /** Passos de API consumidos neste turno (1 = resposta direta sem tools). */
  steps: number;
  /** Edições de transcript aceitas neste turno. */
  transcriptEdits: number;
  /** Rollbacks de transcript neste turno. */
  rollbacks: number;
  /** Comandos executados (aprovados) neste turno. */
  commandsExecuted: number;
  /** Comandos negados pela política neste turno. */
  commandsDenied: number;
  /** Tools locais guided executadas (read_file/edit_file/search_files). */
  toolsExecuted: number;
  /** Packs ObservationPack criados por compactação neste turno. */
  compactedOutputs: number;
  /** Tentativas de parada (on_stop `continue`) consumidas neste turno. */
  stopRetries: number;
}

interface ShellArgs {
  command: string;
  timeout_s?: number | undefined;
}

function parseShellArgs(raw: string): { ok: true; args: ShellArgs } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `Argumentos da tool shell não são JSON válido: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Argumentos da tool shell devem ser um objeto JSON {command, timeout_s}.' };
  }
  const obj = parsed as Record<string, unknown>;
  const command = obj['command'];
  if (typeof command !== 'string' || command.length === 0) {
    return { ok: false, error: "Campo 'command' ausente ou não textual nos argumentos da tool shell." };
  }
  const timeoutRaw = obj['timeout_s'];
  let timeoutS: number | undefined;
  if (typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw)) {
    timeoutS = timeoutRaw;
  } else if (typeof timeoutRaw === 'string' && timeoutRaw.trim() !== '') {
    const parsedTimeout = Number(timeoutRaw);
    if (Number.isFinite(parsedTimeout)) timeoutS = parsedTimeout;
  }
  return { ok: true, args: { command, ...(timeoutS !== undefined ? { timeout_s: timeoutS } : {}) } };
}

/** Normaliza o `usage` da Responses API para o contrato interno. */
function usageFromResponse(response: MaritacaResponse): TokenUsage {
  const usage = (response as { usage?: unknown }).usage;
  if (usage === null || usage === undefined || typeof usage !== 'object') {
    return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  }
  const u = usage as {
    input_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens?: number;
    output_tokens_details?: { reasoning_tokens?: number };
    total_tokens?: number;
  };
  return {
    input_tokens: u.input_tokens ?? 0,
    ...(u.input_tokens_details !== undefined ? { input_tokens_details: u.input_tokens_details } : {}),
    output_tokens: u.output_tokens ?? 0,
    ...(u.output_tokens_details !== undefined ? { output_tokens_details: u.output_tokens_details } : {}),
    total_tokens: u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Itens de output que entram no array canônico (o que vai para a API no
 * turno seguinte). Itens `reasoning` cifrados passam antes pelo cofre
 * (`projectItem` guarda o blob; o canônico mantém o item com `content: []`,
 * obrigatório para o S5 — texto nesse campo retorna `400`).
 */
function canonicalItemsFromOutput(
  output: readonly ResponseOutputItem[],
  vault: ReasoningVault,
): ResponseInputItem[] {
  const items: ResponseInputItem[] = [];
  for (const item of output) {
    if (!isRecord(item)) continue;
    const type = item['type'];
    if (type === 'reasoning') {
      vault.projectItem(item as ResponseOutputItem); // guarda o blob cifrado
      const id = typeof item['id'] === 'string' ? item['id'] : '';
      if (id === '' || !vault.has(id)) continue; // sem blob → não reenviar
      // `summary: []` na ENTRADA: reenviar o texto de resumo quebra o cache
      // de prefixo da Maritaca (o resumo legível fica no reasoning_ref do
      // transcript em disco). `content: []` é obrigatório para o S5.
      const canonical = {
        type: 'reasoning',
        id,
        encrypted_content: vault.getEncryptedContent(id) ?? '',
        summary: [] as ReasoningSummaryPart[],
        content: [] as [],
      };
      items.push(canonical as unknown as ResponseInputItem);
      continue;
    }
    if (type === 'message' || type === 'function_call') {
      items.push(item as unknown as ResponseInputItem);
      continue;
    }
    // Tipos desconhecidos são preservados para round-trip sem perda.
    items.push({ type: 'unknown', raw: item });
  }
  return items;
}

const EMPTY_USAGE: TokenUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

/**
 * Handlers placeholder das rotas nativas (`/search`, `/data-ocean`, `/ocr`,
 * `/image`) para sessões sem `NativeToolsService` (ex.: só MCP, sem chave).
 * Devolvem erro claro em vez de derrubar a ponte.
 */
function stubNativeHandlers(): BridgeToolHandlers {
  const unavailable = (operation: BridgeToolResult['operation']): BridgeToolResult => ({
    ok: false,
    operation,
    error: 'tools nativas Maritaca não disponíveis nesta sessão (sem NativeToolsService)',
  });
  return {
    webSearch: async () => unavailable('search'),
    dataOcean: async () => unavailable('data_ocean'),
    ocr: async () => unavailable('ocr'),
    imageGeneration: async () => unavailable('image'),
  };
}

export class AgentSession {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly workspaceDir: string;
  readonly store: SessionStore;
  readonly meter: SessionMeter;
  transcript: Transcript;

  private readonly config: NinhoConfig;
  private readonly vault: ReasoningVault;
  private readonly client: MaritacaClient;
  private readonly hand: Hand;
  private readonly interactive: boolean;
  private readonly approvalPrompt: ApprovalPromptFn | undefined;
  private readonly maxSteps: number;
  private readonly callbacks: LoopCallbacks;
  private readonly serviceTier: ServiceTier | undefined;
  private readonly nativeTools: NativeToolsService | undefined;
  private readonly brSp: boolean;
  private readonly auditLogger: BrSpAuditLogger | undefined;
  private bridge: BridgeServer | undefined;
  /** Bridge MCP (preguiçoso: 0 processos até o primeiro `ninho-mcp`). */
  private readonly mcpBridge: McpBridge | undefined;
  /** Bloco de disclosure progressivo (AGENTS.md + índice de skills), fixo por sessão. */
  private readonly progressiveContext: ProgressiveContext | undefined;
  private readonly hookRunner: HookRunner;

  private model: MaritacaModel;
  private effort: ReasoningEffort;
  private reasoningContext: ReasoningContext;
  private trust: TrustMode;
  /** Override do usuário: um perfil explícito ou `'auto'`. */
  private profileOverride: HarnessProfile | 'auto';
  private turnCount = 0;
  private lastUserRequest = '';

  constructor(options: AgentSessionOptions) {
    this.config = options.config;
    this.workspaceDir = options.workspaceDir;
    this.sessionId = options.sessionId;
    if (options.sessionDir !== undefined) {
      mkdirSync(options.sessionDir, { recursive: true });
      this.sessionDir = options.sessionDir;
    } else {
      this.sessionDir = ensureSessionDir(options.workspaceDir, options.sessionId);
    }
    this.client = options.client;
    this.hand = options.hand;
    this.interactive = options.interactive;
    this.approvalPrompt = options.approvalPrompt;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.callbacks = options.callbacks ?? {};
    this.serviceTier = options.serviceTier;
    this.nativeTools = options.nativeTools;
    this.brSp = options.brSp ?? false;
    this.auditLogger = options.auditLogger;
    this.model = options.config.model;
    // BR-SP: o modelo efetivo é `-br-sp` na SESSÃO INTEIRA (medidor precifica
    // +30% e /status mostra a variante) — mesmo contrato de enforceBrSpModel;
    // o cliente re-aplica o sufixo de forma idempotente.
    if (this.brSp) {
      this.model = resolveEffectiveModel(this.model, true);
    }
    this.effort = options.config.reasoningEffort;
    this.reasoningContext = options.config.reasoningContext;
    this.trust = options.config.trust;
    this.profileOverride = options.config.autoProfile ? 'auto' : options.config.profile;

    this.vault = new ReasoningVault(this.sessionDir);
    this.store = new SessionStore(this.sessionDir);
    this.meter = new SessionMeter({ model: this.model });
    this.transcript = new Transcript(this.sessionDir, this.vault);

    // Hooks: declarativos (config.hooks) + programáticos (options.hooks).
    const declarative = createDeclarativeHooksFromConfig(this.config.hooks ?? [], {
      workspaceDir: this.workspaceDir,
      hand: this.hand,
    });
    this.hookRunner = new HookRunner([...declarative, ...(options.hooks ?? [])]);

    if (options.resume === true) {
      this.resumeFromDisk();
    } else {
      this.vault.load();
    }

    // Disclosure progressiva (AGENTS.md + índice enxuto de skills): construída
    // UMA vez por sessão e anexada ao system prompt de ambos os perfis — os
    // bytes são estáveis entre turnos (requisito do cache de prefixo de 90%).
    this.progressiveContext =
      this.config.skillsEnabled === false
        ? undefined
        : buildProgressiveContextBlock({
            workspaceDir: this.workspaceDir,
            ...(this.config.builtInSkillsDir !== undefined
              ? { builtInSkillsDir: this.config.builtInSkillsDir }
              : {}),
          });

    // Bridge MCP: preguiçoso — NENHUM processo filho nasce aqui, e nenhum
    // nome/schema de tool entra em `instructions`/`tools` (zero bloat no
    // prefixo estático; consulta só via `ninho-mcp list|describe|call`).
    this.mcpBridge =
      Object.keys(this.config.mcpServers).length > 0 ? new McpBridge(this.config.mcpServers) : undefined;

    if (
      (this.nativeTools !== undefined || this.mcpBridge !== undefined) &&
      options.disableBridge !== true
    ) {
      const handlers: BridgeToolHandlers =
        this.nativeTools !== undefined
          ? bridgeHandlersFromService(this.nativeTools)
          : stubNativeHandlers();
      // Rotas de subagentes: custos entram no medidor pai via spawnWorker/
      // verifyResult (o resultado da ponte NÃO repassa custo — evita dupla
      // contabilização no `emitUsage`). Só existem com tools nativas na
      // sessão (exigem apiKey).
      if (this.nativeTools !== undefined) {
        handlers.worker = async (req) => {
          const result = await this.spawnWorker({
            task: req.task,
            ...(req.workerId !== undefined ? { workerId: req.workerId } : {}),
            ...(req.mode !== undefined ? { mode: req.mode } : {}),
          });
          return {
            ok: true,
            operation: 'worker',
            model: result.model,
            summary: result.text.length > 1200 ? `${result.text.slice(0, 1200)}\n… [truncado]` : result.text,
            data: {
              workerId: result.workerId,
              mode: result.mode,
              profile: result.profile,
              steps: result.steps,
              reasoningTrace: result.reasoningTrace,
              sessionDir: result.sessionDir,
              durationMs: result.durationMs,
            },
          };
        };
        handlers.verify = async (req) => {
          const verdict = await this.verifyResult({
            request: req.request,
            ...(req.diff !== undefined ? { diff: req.diff } : {}),
            ...(req.outputs !== undefined ? { outputs: req.outputs } : {}),
            ...(req.workspaceSummary !== undefined ? { workspaceSummary: req.workspaceSummary } : {}),
            ...(req.model !== undefined ? { model: req.model } : {}),
          });
          return {
            ok: true,
            operation: 'verify',
            model: verdict.model,
            summary: verdict.summary,
            data: {
              passed: verdict.passed,
              score: verdict.score,
              issues: verdict.issues,
              suggestions: verdict.suggestions,
              durationMs: verdict.durationMs,
            },
          };
        };
      }
      if (this.mcpBridge !== undefined) {
        handlers.mcp = async (req) => this.handleMcpBridgeRequest(req);
      }
      this.bridge = new BridgeServer({
        handlers,
        onToolUsage: (event) => this.recordBridgeUsage(event),
      });
      this.bridge.start();
    }

    this.store.appendEvent({
      type: 'session_start',
      id: this.sessionId,
      workspaceDir: this.workspaceDir,
      model: this.model,
      profile: this.resolveProfile(),
    });
  }

  /** Recarrega transcript + cofre do disco (sessão anterior). */
  private resumeFromDisk(): void {
    this.vault.load();
    const transcriptPath = this.transcript.path;
    if (existsSync(transcriptPath)) {
      // Seguro contra rollback destrutivo em retomada: guarda cópia antes.
      try {
        copyFileSync(transcriptPath, `${transcriptPath}.bak`);
      } catch {
        // cópia é best-effort
      }
      const result = this.transcript.syncBeforeTurn();
      if (result.rolledBack) {
        throw new Error(
          `Falha ao retomar sessão ${this.sessionId}: ${result.error ?? 'transcript inválido'}`,
        );
      }
    }
  }

  // -- Controles dinâmicos (slash commands) --------------------------------

  get currentModel(): MaritacaModel {
    return this.model;
  }

  get currentEffort(): ReasoningEffort {
    return this.effort;
  }

  get currentContext(): ReasoningContext {
    return this.reasoningContext;
  }

  get currentTrust(): TrustMode {
    return this.trust;
  }

  /** Override do perfil: `'auto'` ou o perfil fixado pelo usuário. */
  get profileMode(): HarnessProfile | 'auto' {
    return this.profileOverride;
  }

  /** Perfil EFETIVO deste momento (auto resolve por modelo/effort). */
  get currentProfile(): HarnessProfile {
    return this.resolveProfile();
  }

  /** Número de hooks ativos (declarativos + programáticos). */
  get hooksCount(): number {
    return this.hookRunner.size;
  }

  /** Verifier independente ligado no fim de cada turno (config.verifyOnStop). */
  get verifyOnStopEnabled(): boolean {
    return this.config.verifyOnStop;
  }

  /** Trilha de auditoria dos hooks (ordem de execução). */
  getHookTrace() {
    return this.hookRunner.getTrace();
  }

  /** Último pedido do usuário (usado pelo verifier `/verify` e verifyOnStop). */
  get lastRequest(): string {
    return this.lastUserRequest;
  }

  private resolveProfile(): HarnessProfile {
    return resolveEffectiveProfile({
      requestedProfile: this.profileOverride,
      model: this.model,
      reasoningEffort: this.effort,
      autoProfile: this.profileOverride === 'auto',
    });
  }

  /**
   * Define o perfil: `'auto'` reativa a seleção por modelo/effort;
   * `freehand`/`guided` fixa explicitamente. Afeta o PRÓXIMO turno.
   */
  setProfile(profile: HarnessProfile | 'auto'): void {
    if (profile === this.profileOverride) return;
    this.profileOverride = profile;
    this.store.appendEvent({ type: 'config_changed', changes: { profile } });
  }

  /** Tier de serviço em uso (`standard` quando não configurado). */
  get currentServiceTier(): ServiceTier {
    return this.serviceTier ?? 'standard';
  }

  /** Soberania BR-SP ativa nesta sessão. */
  get brSpEnabled(): boolean {
    return this.brSp;
  }

  /** Caminho da trilha de auditoria BR-SP (quando ativa). */
  get auditLogPath(): string | undefined {
    return this.auditLogger?.filePath;
  }

  /** true quando a ponte IPC local (`ninho-*`) está no ar. */
  get bridgeActive(): boolean {
    return this.bridge !== undefined;
  }

  /** Nomes dos servidores MCP configurados (ordem alfabética). */
  get mcpServerNames(): string[] {
    return this.mcpBridge?.listServers() ?? [];
  }

  /** Quantidade de servidores MCP configurados. */
  get mcpServerCount(): number {
    return this.mcpServerNames.length;
  }

  /** Servidores MCP com conexão já estabelecida (diagnóstico/status). */
  get mcpConnectedServers(): string[] {
    return this.mcpBridge?.connectedServers() ?? [];
  }

  /** Índice enxuto de skills descobertas (NUNCA inclui corpos). */
  get skillsIndex(): SkillIndexEntry[] {
    return this.progressiveContext?.skills ?? [];
  }

  /** Caminho do AGENTS.md raiz embutido no system prompt (quando existe). */
  get rootAgentsPath(): string | undefined {
    return this.progressiveContext?.rootAgentsPath;
  }

  /** Bloco estático de disclosure progressiva anexado às instructions. */
  get progressiveContextBlock(): string {
    return this.progressiveContext?.block ?? '';
  }

  setModel(model: MaritacaModel): void {
    if (model === this.model) return;
    this.model = model;
    this.meter.switchModel(model);
    this.store.appendEvent({ type: 'config_changed', changes: { model } });
  }

  setEffort(effort: ReasoningEffort): void {
    if (effort === this.effort) return;
    this.effort = effort;
    this.store.appendEvent({ type: 'config_changed', changes: { effort } });
  }

  setContext(context: ReasoningContext): void {
    if (context === this.reasoningContext) return;
    this.reasoningContext = context;
    this.store.appendEvent({ type: 'config_changed', changes: { context } });
  }

  setTrust(trust: TrustMode): void {
    if (trust === this.trust) return;
    this.trust = trust;
    this.store.appendEvent({ type: 'config_changed', changes: { trust } });
  }

  /** Linha `[ninho]` atual (última telemetria registrada). */
  meterLine(): string {
    return this.meter.formatStatusLine();
  }

  /**
   * Encerra recursos da sessão: para o `BridgeServer`, descarta o bridge MCP
   * (nenhum processo de servidor MCP fica órfão) e libera a hand.
   * Idempotente e seguro para chamar em `finally`.
   */
  async dispose(): Promise<void> {
    const bridge = this.bridge;
    this.bridge = undefined;
    if (bridge !== undefined) {
      await bridge.stop();
    }
    if (this.mcpBridge !== undefined) {
      await this.mcpBridge.dispose();
    }
    await this.hand.dispose();
  }

  // -- Ponte IPC local (tools nativas sem expor a API key) ------------------

  /**
   * Rota MCP da ponte (`POST /mcp` → `ninho-mcp list|describe|call`).
   * Conexões aos servidores nascem AQUI (preguiçoso) — nunca no construtor.
   */
  private async handleMcpBridgeRequest(req: BridgeMcpRequest): Promise<BridgeToolResult> {
    const bridge = this.mcpBridge;
    if (bridge === undefined) {
      return { ok: false, operation: 'mcp', error: 'nenhum servidor MCP configurado nesta sessão' };
    }
    try {
      if (req.action === 'list') {
        const tools: McpToolSummary[] = await bridge.listTools(req.server);
        const servers = [...new Set(tools.map((tool) => tool.server))].sort();
        return {
          ok: true,
          operation: 'mcp',
          summary: `${String(tools.length)} tool(s) em ${servers.length > 0 ? servers.join(', ') : 'nenhum servidor'}`,
          data: { action: 'list', tools },
        };
      }
      const server = req.server ?? '';
      const tool = req.tool ?? '';
      if (server.length === 0 || tool.length === 0) {
        return { ok: false, operation: 'mcp', error: `action '${req.action}' exige 'server' e 'tool'` };
      }
      if (req.action === 'describe') {
        const descriptor = await bridge.describeTool(server, tool);
        return {
          ok: true,
          operation: 'mcp',
          summary: `${server}:${descriptor.name} — ${descriptor.description}`,
          data: { action: 'describe', descriptor },
        };
      }
      const call = await bridge.callTool(server, tool, req.args);
      const ok = !call.isError;
      return {
        ok,
        operation: 'mcp',
        summary: call.text,
        data: { action: 'call', call },
        ...(ok ? {} : { error: `tool '${tool}' do servidor '${server}' retornou isError: true` }),
      };
    } catch (error) {
      const message =
        error instanceof McpBridgeError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      return { ok: false, operation: 'mcp', error: message };
    }
  }

  /** Uso de tool nativa via ponte → medidor da sessão + evento no log. */
  private recordBridgeUsage(event: BridgeToolUsageEvent): void {
    const recorded = this.meter.recordToolCost({
      operation: event.operation,
      costBrl: event.costBrl,
      ...(event.model !== undefined ? { model: event.model } : {}),
      ...(event.usage !== undefined ? { usage: event.usage } : {}),
    });
    this.store.appendEvent({
      type: 'tool_usage',
      operation: event.operation,
      costBrl: recorded.costBrl,
      ...(event.model !== undefined ? { model: event.model } : {}),
      ...(event.usage !== undefined ? { usage: event.usage } : {}),
    });
  }

  /**
   * Ambiente extra para `hand.execute`: credenciais efêmeras da ponte
   * (`NINHO_BRIDGE_URL/TOKEN`) + `bin/` dos wrappers `ninho-*` ANTEPENDE ao
   * PATH existente. A chave da API NUNCA entra aqui.
   *
   * No Windows `process.env` costuma usar `Path` (caixa mista): a mesclagem é
   * case-insensitive e reutiliza a chave existente — passar `Path` E `PATH`
   * juntos faz PowerShell/Bun perderem uma das duas.
   */
  private handEnv(): Record<string, string> | undefined {
    if (this.bridge === undefined) return undefined;
    const env: Record<string, string> = { ...this.bridge.getEnv() };
    const binDir = this.bridge.getBinDir();
    const pathKey =
      Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    const current = process.env[pathKey] ?? '';
    env[pathKey] = `${binDir}${path.delimiter}${current}`;
    return env;
  }

  // -- Subagentes (worker + verifier) ---------------------------------------

  /**
   * Delega uma subtarefa a um worker isolado (`S5-nano` guided por padrão,
   * `S5` flex com `mode: 'flex'`). O custo é acumulado no medidor DESTA
   * sessão (operacão `worker`) e um evento `subagent` vai ao log.
   */
  async spawnWorker(
    options: { task: string; workerId?: string | undefined; mode?: WorkerMode | undefined; client?: MaritacaClient | undefined; hand?: Hand | undefined },
  ): Promise<WorkerResult> {
    const shared: WorkerSharedOptions = {
      parentSessionDir: this.sessionDir,
      workspaceDir: this.workspaceDir,
      apiKey: this.config.apiKey,
      baseUrl: this.config.baseUrl,
      brSp: this.brSp,
      trustMode: this.trust,
      interactive: this.interactive,
      ...(this.auditLogger !== undefined ? { auditLogger: this.auditLogger } : {}),
      ...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
      maxSteps: this.maxSteps,
      config: this.config,
      ...(options.client !== undefined ? { client: options.client } : {}),
      ...(options.hand !== undefined ? { hand: options.hand } : {}),
    };
    const taskOptions: WorkerTaskOptions = {
      ...shared,
      task: options.task,
      ...(options.workerId !== undefined ? { workerId: options.workerId } : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
    };
    const result = await runWorker(taskOptions);
    const recorded = this.meter.recordToolCost({
      operation: 'worker',
      model: result.model,
      usage: result.usage,
      costBrl: result.costBrl,
    });
    this.store.appendEvent({
      type: 'subagent',
      role: 'worker',
      id: result.workerId,
      mode: result.mode,
      model: result.model,
      costBrl: recorded.costBrl,
    });
    this.store.appendEvent({
      type: 'tool_usage',
      operation: 'worker',
      model: result.model,
      costBrl: recorded.costBrl,
      usage: result.usage,
    });
    return result;
  }

  /**
   * Delega múltiplos workers independentes em paralelo; custos de todos os
   * workers concluídos entram no medidor desta sessão.
   */
  async spawnWorkersParallel(
    tasks: readonly ParallelWorkerTask[],
    options: { client?: MaritacaClient | undefined; hand?: Hand | undefined } = {},
  ): Promise<ParallelWorkersResult> {
    const outcome = await runWorkersParallel(
      tasks,
      {
        parentSessionDir: this.sessionDir,
        workspaceDir: this.workspaceDir,
        apiKey: this.config.apiKey,
        baseUrl: this.config.baseUrl,
        brSp: this.brSp,
        trustMode: this.trust,
        interactive: this.interactive,
        ...(this.auditLogger !== undefined ? { auditLogger: this.auditLogger } : {}),
        ...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
        maxSteps: this.maxSteps,
        config: this.config,
        ...(options.client !== undefined ? { client: options.client } : {}),
        ...(options.hand !== undefined ? { hand: options.hand } : {}),
      },
    );
    for (const item of outcome.results) {
      if (!item.ok) continue;
      this.store.appendEvent({
        type: 'subagent',
        role: 'worker',
        id: item.result.workerId,
        mode: item.result.mode,
        model: item.result.model,
        costBrl: item.result.costBrl,
      });
    }
    if (outcome.totalCostBrl > 0) {
      this.store.appendEvent({
        type: 'tool_usage',
        operation: 'workers_parallel',
        costBrl: outcome.totalCostBrl,
      });
      this.meter.recordToolCost({ operation: 'workers_parallel', costBrl: outcome.totalCostBrl });
    }
    return outcome;
  }

  /**
   * Roda o Verifier independente (contexto limpo) sobre a entrega atual.
   * Sem `diff`, coleta `git diff` + `git status -s` do workspace via hand.
   * Sem `outputs`, deriva evidência do próprio transcript (última mensagem
   * do assistente + outputs recentes de tools). Custo acumulado no medidor
   * desta sessão (operacão `verify`).
   */
  async verifyResult(options: {
    request: string;
    diff?: string | undefined;
    outputs?: string | undefined;
    workspaceSummary?: string | undefined;
    model?: MaritacaModel | undefined;
    serviceTier?: ServiceTier | undefined;
    client?: MaritacaClient | undefined;
  }): Promise<VerifierVerdict> {
    let diff = options.diff;
    let status: string | undefined;
    if (diff === undefined) {
      const collected = await collectVerificationContext(this.workspaceDir, this.hand);
      diff = collected.diff;
      status = collected.status;
    }
    let outputs = options.outputs;
    if (outputs === undefined) {
      outputs = this.recentEvidenceForVerifier();
    }
    const verifierOptions: VerifierRunOptions = {
      request: options.request,
      ...(diff !== undefined ? { diff } : {}),
      ...(status !== undefined && status.length > 0 ? { status } : {}),
      ...(outputs !== undefined && outputs.length > 0 ? { outputs } : {}),
      ...(options.workspaceSummary !== undefined ? { workspaceSummary: options.workspaceSummary } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.serviceTier !== undefined ? { serviceTier: options.serviceTier } : {}),
      ...(this.serviceTier !== undefined && options.serviceTier === undefined
        ? { serviceTier: this.serviceTier }
        : {}),
      brSp: this.brSp,
      apiKey: this.config.apiKey,
      baseUrl: this.config.baseUrl,
      ...(this.auditLogger !== undefined ? { auditLogger: this.auditLogger } : {}),
      ...(options.client !== undefined ? { client: options.client } : {}),
    };
    const verdict = await runVerifier(verifierOptions);
    const recorded = this.meter.recordToolCost({
      operation: 'verify',
      model: verdict.model,
      ...(verdict.usage !== undefined ? { usage: verdict.usage } : {}),
      costBrl: verdict.costBrl,
    });
    this.store.appendEvent({
      type: 'subagent',
      role: 'verifier',
      id: `verify_${Date.now().toString(36)}`,
      model: verdict.model,
      costBrl: recorded.costBrl,
      passed: verdict.passed,
    });
    this.store.appendEvent({
      type: 'tool_usage',
      operation: 'verify',
      model: verdict.model,
      costBrl: recorded.costBrl,
      ...(verdict.usage !== undefined ? { usage: verdict.usage } : {}),
    });
    return verdict;
  }

  /**
   * Evidência recente do transcript para o verifier (quando o chamador não
   * passa `outputs`): última mensagem do assistente + outputs das últimas
   * tools, limitados em caracteres. Nunca inclui raciocínio.
   */
  private recentEvidenceForVerifier(): string {
    const parts: string[] = [];
    let assistantText = '';
    const toolOutputs: string[] = [];
    const items = this.transcript.items;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item === undefined) continue;
      if (item.type === 'message' && item.role === 'assistant' && assistantText === '') {
        const text = item.content
          .map((part) => (part.type === 'output_text' ? part.text : ''))
          .join('')
          .trim();
        if (text.length > 0) assistantText = text;
        continue;
      }
      if (item.type === 'function_call_output' && toolOutputs.length < 3) {
        toolOutputs.unshift(item.output);
      }
    }
    if (assistantText.length > 0) parts.push(assistantText.slice(0, 1_000));
    for (const output of toolOutputs) {
      parts.push(output.length > 1_500 ? `${output.slice(0, 1_000)}\n…\n${output.slice(-400)}` : output);
    }
    return parts.join('\n---\n');
  }

  // -- Turno ----------------------------------------------------------------

  /** Executa um turno completo com a mensagem do usuário. */
  async runTurn(userText: string): Promise<TurnResult> {
    this.turnCount += 1;
    const turn = this.turnCount;
    this.lastUserRequest = userText;
    this.store.appendEvent({ type: 'turn_start', turn });

    const profile = this.resolveProfile();

    // 1. Mensagem do usuário entra no canônico + projeção em disco.
    // Na 1ª mensagem de uma sessão nova (input[0]), prefixamos o contexto
    // específico da sessão (workspace, transcript, shell) para manter
    // `instructions` 100% estáticas e maximizar o cache de prefixo cross-task.
    const platform = process.platform === 'win32' ? 'windows' : 'posix';
    const isFirstSessionMessage = this.transcript.items.length === 0;
    const messageText = isFirstSessionMessage
      ? formatFirstTurnUserMessage({
          userText,
          workspaceDir: this.workspaceDir,
          transcriptPath: this.transcript.path,
          platform,
        })
      : userText;
    this.transcript.setCanonical([
      ...this.transcript.items,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: messageText }] },
    ]);
    this.transcript.writeProjection();

    // 1b. Hooks `pre_turn` (podem injetar mensagem e/ou pedir compactação).
    const preTurn = await this.hookRunner.runPreTurn({
      stage: 'pre_turn',
      sessionId: this.sessionId,
      workspaceDir: this.workspaceDir,
      turn,
      step: 0,
      model: this.model,
      profile,
      itemCount: this.transcript.items.length,
    });
    if (preTurn.injectMessage !== undefined) {
      this.transcript.setCanonical([
        ...this.transcript.items,
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: preTurn.injectMessage }] },
      ]);
      this.transcript.writeProjection();
    }

    // Perfil efetivo: `guided` usa tools strict + prompt estruturado;
    // `freehand` mantém o contrato original (única tool `shell`).
    // Nenhum caminho específico da sessão entra em `instructions` (prefixo 100% estático).
    const { instructions, tools } =
      profile === 'guided'
        ? {
            instructions: buildGuidedInstructions({
              platform,
              enableNativeTools: this.nativeTools !== undefined,
            }),
            tools: guidedTools(),
          }
        : freehandProfile();

    // Disclosure progressiva (AGENTS.md + índice de skills): construída UMA
    // vez no construtor e anexada como sufixo estático — os bytes são
    // idênticos em TODOS os turnos (nada dinâmico entra aqui).
    const progressiveBlock = this.progressiveContext?.block ?? '';
    const fullInstructions =
      progressiveBlock.length > 0 ? `${instructions}\n\n${progressiveBlock}` : instructions;
    const promptCacheKey = buildPromptCacheKey({
      model: this.model,
      profile,
      instructions: fullInstructions,
      tools,
    });

    const stats = {
      steps: 0,
      transcriptEdits: 0,
      rollbacks: 0,
      commandsExecuted: 0,
      commandsDenied: 0,
      toolsExecuted: 0,
      compactedOutputs: 0,
      stopRetries: 0,
    };
    let finalText = '';
    let stopAttempt = 0;
    let pendingCompact = preTurn.compact === true;

    for (let step = 1; step <= this.maxSteps; step++) {
      // 2a. Sincroniza edição do modelo no transcript.json.
      const sync = this.transcript.syncBeforeTurn();
      if (sync.edited) {
        stats.transcriptEdits += 1;
        this.store.appendEvent({ type: 'transcript_edit', valid: true, rollback: false });
        this.callbacks.onTranscriptEdit?.({ edited: true, rolledBack: false });
      }
      if (sync.rolledBack) {
        stats.rollbacks += 1;
        const detail = sync.error ?? 'edição inválida';
        this.store.appendEvent({ type: 'transcript_edit', valid: false, rollback: true, detail });
        this.callbacks.onTranscriptEdit?.({ edited: false, rolledBack: true, error: detail });
        // Feedback claro para o modelo: a edição dele foi revertida.
        const feedback: ResponseInputItem = {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text:
                `[ninho] Sua edição em transcript.json foi REVERTIDA automaticamente e não será enviada à API. ` +
                `Motivo: ${detail} O transcript voltou ao último estado válido; se quiser podar, remova apenas ` +
                `pares completos function_call/function_call_output e nunca forje conteúdo em reasoning_ref.`,
            },
          ],
        };
        this.transcript.setCanonical([...this.transcript.items, feedback]);
        this.transcript.writeProjection();
        this.callbacks.onRollbackFeedback?.(detail);
      }

      // 2a-bis. Compactação reversível (ObservationPack): por orçamento alto de
      // contexto em lote único no modo `guided` (evita destruir o KV-cache em
      // tarefas normais) ou quando explicitamente solicitada via hook `pre_turn`.
      // NÃO toca em itens `reasoning` nem remove pares `call_id`.
      const lastContextTokens = this.meter.lastTurn?.contextTokens ?? 0;
      const contextLimit = this.meter.lastTurn?.contextLimit ?? getModelSpec(this.model).contextWindow;
      const triggerAutoCompact =
        profile === 'guided' &&
        shouldAutoCompact({
          items: this.transcript.items,
          lastContextTokens,
          contextLimit,
        });
      if (pendingCompact || triggerAutoCompact) {
        pendingCompact = false;
        const compaction = compactTranscriptItems({
          items: this.transcript.items,
          sessionDir: this.sessionDir,
        });
        if (compaction.compactedCount > 0) {
          this.transcript.setCanonical(compaction.items);
          this.transcript.writeProjection();
          stats.compactedOutputs += compaction.compactedCount;
          this.store.appendEvent({
            type: 'compaction',
            compactedCount: compaction.compactedCount,
            savedChars: compaction.savedChars,
          });
        }
      }

      // 2a-ter. Aviso proativo de orçamento restante (Issue #3): entra
      // SOMENTE no transcript (mensagem `user` no tail do canônico, mesmo
      // mecanismo append-only do feedback de rollback) — NUNCA em
      // `instructions`, que permanece 100% estática entre passos (invariante
      // do KV-cache de 90%).
      const budgetWarning = budgetWarningForStep(step, this.maxSteps);
      if (budgetWarning !== undefined) {
        const notice: ResponseInputItem = {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: budgetWarning }],
        };
        this.transcript.setCanonical([...this.transcript.items, notice]);
        this.transcript.writeProjection();
        this.store.appendEvent({
          type: 'budget_warning',
          step,
          maxSteps: this.maxSteps,
          remaining: this.maxSteps - step,
        });
      }

      // 2b. Chamada streaming à API (store: false).
      this.store.appendEvent({
        type: 'api_request',
        model: this.model,
        effort: this.effort,
        inputItemCount: this.transcript.items.length,
        store: false,
      });

      const stepStart = Date.now();
      let result;
      try {
        // Em modo não-interativo / eval, omitimos `reasoning.summary` para
        // reduzir latência por turno sem afetar qualidade ou cache.
        const reasoningConfig: {
          effort: ReasoningEffort;
          summary?: ReasoningSummaryMode | undefined;
          context: ReasoningContext;
        } = {
          effort: this.effort,
          context: this.reasoningContext,
          ...(this.interactive ? { summary: this.config.reasoningSummary } : {}),
        };
        result = await this.client.streamResponse(
          {
            model: this.model,
            input: [...this.transcript.items],
            instructions: fullInstructions,
            tools,
            reasoning: reasoningConfig,
            promptCacheKey,
            // Modelos S5 fortes em `guided` se beneficiam de `parallel_tool_calls: true`;
            // no `S5-nano` omitir mantém o default estável sem degradar score.
            ...(profile === 'guided' && !this.model.toLowerCase().includes('nano')
              ? { parallelToolCalls: true }
              : {}),
            ...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
          },
          {
            onTextDelta: (delta) => this.callbacks.onTextDelta?.(delta),
            onReasoningSummaryDelta: (delta) => this.callbacks.onReasoningSummaryDelta?.(delta),
            onReasoningTextDelta: (delta) => this.callbacks.onReasoningTextDelta?.(delta),
          },
        );
      } catch (error) {
        this.store.appendEvent({
          type: 'api_error',
          error: error instanceof Error ? error.message : String(error),
          attempt: step,
        });
        throw error;
      }
      const stepDurationMs = Date.now() - stepStart;
      stats.steps += 1;

      // 2c. Telemetria + eventos.
      const response = result.response;
      if (response === undefined) {
        throw new Error('Stream encerrado sem evento response.completed.');
      }
      const usage = usageFromResponse(response);
      const telemetry = this.meter.recordTurn({
        usage,
        durationMs: stepDurationMs,
        ...(this.serviceTier !== undefined ? { serviceTier: this.serviceTier } : {}),
      });
      this.store.appendEvent({
        type: 'api_response',
        usage,
        outputItemCount: response.output.length,
      });
      this.callbacks.onStepTelemetry?.(telemetry);

      // 2d. Itens de output → cofre + canônico (reasoning com content: []).
      const outputItems: ResponseOutputItem[] =
        response.output.length > 0 ? (response.output as ResponseOutputItem[]) : result.output;
      const newItems = canonicalItemsFromOutput(outputItems, this.vault);
      if (newItems.length > 0) {
        const reasoningIds = newItems
          .map((item) => item as { type?: string; id?: string })
          .filter((item) => item.type === 'reasoning' && typeof item.id === 'string')
          .map((item) => item.id as string);
        if (reasoningIds.length > 0) {
          this.store.appendEvent({ type: 'reasoning_projected', reasoningIds });
        }
        this.transcript.setCanonical([...this.transcript.items, ...newItems]);
        this.vault.save();
        this.transcript.writeProjection();
      }

      // Raciocínio aberto (S5-nano): o texto chega no item `reasoning`
      // completo (`content[].type === 'reasoning_text'`) — a API Maritaca
      // NUNCA emite `response.reasoning_text.delta` (verificado contra a
      // API real); reenviamos o texto aos callbacks para TUI/subagentes.
      for (const item of outputItems) {
        if (!isRecord(item) || item['type'] !== 'reasoning') continue;
        const content = item['content'];
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          if (
            isRecord(part) &&
            part['type'] === 'reasoning_text' &&
            typeof part['text'] === 'string' &&
            part['text'].length > 0
          ) {
            this.callbacks.onReasoningTextDelta?.(part['text']);
          }
        }
      }

      const calls = outputItems.filter(
        (item): item is { type: 'function_call'; call_id: string; name: string; arguments: string } =>
          isRecord(item) && item['type'] === 'function_call',
      );

      const text = extractOutputText(outputItems);
      if (text.length > 0) finalText = text;

      if (calls.length === 0) {
        // 2e. Sem tools: estágio `on_stop` (hooks + verifier opcional).
        const stop = await this.hookRunner.runOnStop({
          stage: 'on_stop',
          sessionId: this.sessionId,
          workspaceDir: this.workspaceDir,
          turn,
          step,
          finalText,
          stopAttempt,
          maxStopRetries: this.config.maxStopRetries,
        });
        let feedback = stop.action === 'continue' ? (stop.feedback ?? '') : '';
        if (feedback === '' && this.config.verifyOnStop && stopAttempt < this.config.maxStopRetries) {
          // Verifier independente (contexto limpo) sobre a entrega atual.
          // Reusa o client da sessão (mesma key/base URL; nos testes, o mock
          // injetado — nunca um client novo saindo para a rede).
          try {
            const verdict = await this.verifyResult({
              request: this.lastUserRequest,
              outputs: finalText,
              client: this.client,
            });
            if (!verdict.passed) {
              const issues = verdict.issues
                .map((issue) => `- [${issue.severity}] ${issue.file !== undefined ? `${issue.file}: ` : ''}${issue.detail}`)
                .join('\n');
              feedback =
                `[ninho] Verifier independente REPROVOU a entrega (score ${verdict.score}/10).\n` +
                `${verdict.summary}\n` +
                `${issues.length > 0 ? `Problemas:\n${issues}\n` : ''}` +
                `Corrija os problemas apontados e finalize novamente.`;
            }
          } catch {
            // Falha do verifier não derruba o turno (fail-open para o agente).
            this.store.appendEvent({
              type: 'subagent',
              role: 'verifier',
              id: `verify_err_${Date.now().toString(36)}`,
              model: this.model,
              costBrl: 0,
            });
          }
        }
        if (feedback.length > 0) {
          stopAttempt += 1;
          stats.stopRetries += 1;
          this.transcript.setCanonical([
            ...this.transcript.items,
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: feedback }] },
          ]);
          this.transcript.writeProjection();
          continue; // próximo passo: o modelo vê o feedback e corrige
        }
        return this.finishTurn(turn, telemetry, finalText, stats);
      }

      for (const call of calls) {
        const output = await this.executeFunctionCall(call, stats, { turn, step });
        // appendItems (sem writeProjection): o modelo pode ter editado o
        // transcript.json durante a execução do comando — o tail pendente é
        // mesclado com a edição dele no próximo syncBeforeTurn.
        const callOutput: FunctionCallOutputItem = {
          type: 'function_call_output',
          call_id: call.call_id,
          output,
        };
        this.transcript.appendItems([callOutput]);
      }
    }

    // Limite de passos atingido: encerra com aviso explícito.
    const telemetry =
      this.meter.lastTurn ?? this.meter.recordTurn({ usage: EMPTY_USAGE, durationMs: 0 });
    const finalWithNotice =
      (finalText.length > 0 ? `${finalText}\n\n` : '') +
      `[ninho] Limite de ${this.maxSteps} passos atingido antes de uma resposta final sem tool calls.`;
    return this.finishTurn(turn, telemetry, finalWithNotice, stats);
  }

  private finishTurn(
    turn: number,
    telemetry: TurnTelemetry,
    finalText: string,
    stats: {
      steps: number;
      transcriptEdits: number;
      rollbacks: number;
      commandsExecuted: number;
      commandsDenied: number;
      toolsExecuted: number;
      compactedOutputs: number;
      stopRetries: number;
    },
  ): TurnResult {
    // Descarrega o tail pendente no transcript.json em disco.
    this.transcript.writeProjection();
    const meterLine = this.meter.formatStatusLine();
    this.store.appendEvent({ type: 'turn_end', turn, telemetry });
    this.callbacks.onTurnEnd?.(telemetry, meterLine);
    return { finalText, telemetry, meterLine, ...stats };
  }

  /**
   * Executa um `function_call`: hooks `pre_tool` → execução → hooks
   * `post_tool`. No perfil guided, `read_file`/`edit_file`/`search_files`
   * rodam localmente (sandbox do workspace) e `shell` segue pela `Hand`
   * com `evaluatePolicy` (risco/aprovação/timeout de árvore).
   */
  private async executeFunctionCall(
    call: { type: 'function_call'; call_id: string; name: string; arguments: string },
    stats: {
      commandsExecuted: number;
      commandsDenied: number;
      toolsExecuted: number;
    },
    context: { turn: number; step: number },
  ): Promise<string> {
    const GUIDED_LOCAL_TOOLS: ReadonlySet<string> = new Set(['read_file', 'edit_file', 'search_files']);

    // 1. Parse dos argumentos (por tipo de tool).
    let args: Record<string, unknown> = {};
    let parseError: string | undefined;
    if (call.name === 'shell') {
      const parsed = parseShellArgs(call.arguments);
      if (!parsed.ok) {
        parseError = parsed.error;
      } else {
        args = {
          command: parsed.args.command,
          ...(parsed.args.timeout_s !== undefined ? { timeout_s: parsed.args.timeout_s } : {}),
        };
      }
    } else if (GUIDED_LOCAL_TOOLS.has(call.name)) {
      try {
        const raw: unknown = JSON.parse(call.arguments);
        if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
          args = raw as Record<string, unknown>;
        } else {
          parseError = `Argumentos da tool ${call.name} devem ser um objeto JSON.`;
        }
      } catch (error) {
        parseError = `Argumentos da tool ${call.name} não são JSON válido: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    } else {
      stats.commandsDenied += 1;
      return JSON.stringify({
        error: `Ferramenta desconhecida: ${call.name}. Ferramentas disponíveis: shell, read_file, edit_file, search_files.`,
      });
    }
    if (parseError !== undefined) {
      return JSON.stringify({ error: parseError });
    }

    // 2. Hooks `pre_tool`: podem permitir, negar (motivo vira output da tool)
    // ou atualizar args — rodam ANTES de qualquer execução.
    const pre = await this.hookRunner.runPreTool({
      stage: 'pre_tool',
      sessionId: this.sessionId,
      workspaceDir: this.workspaceDir,
      turn: context.turn,
      step: context.step,
      toolName: call.name,
      args,
      targetPath: extractTargetPath(args),
    });
    if (pre.action === 'deny') {
      return `[ninho] bloqueado por hook pre_tool: ${pre.reason}\n${this.meter.formatStatusLine()}`;
    }
    const effectiveArgs = pre.args;

    // 3. Execução.
    let body: string;
    let ok = true;
    let durationMs = 0;
    if (call.name === 'shell') {
      const command = typeof effectiveArgs['command'] === 'string' ? effectiveArgs['command'] : '';
      if (command === '') {
        return JSON.stringify({ error: "Campo 'command' ausente nos argumentos da tool shell." });
      }
      const rawTimeout = effectiveArgs['timeout_s'];
      const timeoutS = clampTimeoutSeconds(
        typeof rawTimeout === 'number' ? rawTimeout : undefined,
        this.config.defaultTimeoutS,
      );

      const policy = await evaluatePolicy({
        command,
        workspaceDir: this.workspaceDir,
        trustMode: this.trust,
        interactive: this.interactive,
        approvalPrompt: this.approvalPrompt,
      });

      this.store.appendEvent({
        type: 'hand_execute',
        callId: call.call_id,
        command,
        timeoutS,
        risk: policy.risk,
        decision: policy.decision,
      });
      this.callbacks.onToolCall?.({ command, timeoutS, risk: policy.risk, decision: policy.decision });

      if (policy.decision !== 'allow') {
        stats.commandsDenied += 1;
        body = JSON.stringify({
          blocked: true,
          risk: policy.risk,
          reasons: policy.reasons,
          message:
            policy.risk === 'high'
              ? 'Comando de risco ALTO bloqueado pela política --trust ask. Proponha uma alternativa mais segura.'
              : 'Comando negado pelo usuário.',
        });
      } else {
        stats.commandsExecuted += 1;
        const env = this.handEnv();
        const result = await this.hand.execute(command, {
          timeoutS,
          cwd: this.workspaceDir,
          onOutput: (chunk) => this.callbacks.onToolOutput?.(chunk),
          ...(env !== undefined ? { env } : {}),
        });
        durationMs = result.durationMs;
        this.store.appendEvent({
          type: 'hand_result',
          callId: call.call_id,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          ...(result.offloadedTo !== undefined ? { offloadedTo: result.offloadedTo } : {}),
        });
        const exitNote = result.timedOut
          ? `\n[ninho] TIMEOUT: processo encerrado após ${timeoutS}s (árvore de processos morta).`
          : '';
        ok = !result.timedOut && result.exitCode === 0;
        body = `exit=${result.exitCode ?? 'null'}${exitNote}\n${result.output}`;
      }
    } else {
      // Tool local guided (read_file/edit_file/search_files) — sandbox do
      // workspace embutida em executeGuidedLocalTool.
      stats.toolsExecuted += 1;
      const toolStart = Date.now();
      const result = executeGuidedLocalTool({
        name: call.name,
        args: effectiveArgs,
        workspaceDir: this.workspaceDir,
        sessionDir: this.sessionDir,
      });
      durationMs = Date.now() - toolStart;
      ok = result.ok;
      body = result.output;
    }

    // 4. Hooks `post_tool`: podem substituir/anexar saída.
    const post = await this.hookRunner.runPostTool({
      stage: 'post_tool',
      sessionId: this.sessionId,
      workspaceDir: this.workspaceDir,
      turn: context.turn,
      step: context.step,
      toolName: call.name,
      args: effectiveArgs,
      targetPath: extractTargetPath(effectiveArgs),
      output: body,
      ok,
      durationMs,
    });

    // Medidor anexado ao output: o modelo vê contexto/cache/custo a cada passo.
    return `${post.output}\n${this.meter.formatStatusLine()}`;
  }
}
