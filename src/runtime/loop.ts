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

import { copyFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { ensureSessionDir, resolveEffectiveModel, type NinhoConfig } from '../config.ts';
import { BridgeServer, type BridgeToolUsageEvent } from '../hands/bridge-server.ts';
import { bridgeHandlersFromService, type NativeToolsService } from '../provider/native-tools.ts';
import type { BrSpAuditLogger } from '../provider/audit.ts';
import type {
  ApprovalPromptFn,
  FunctionCallOutputItem,
  Hand,
  MaritacaModel,
  ReasoningContext,
  ReasoningEffort,
  ReasoningSummaryPart,
  ResponseInputItem,
  ResponseOutputItem,
  RiskLevel,
  ServiceTier,
  TokenUsage,
  TrustMode,
  TurnTelemetry,
} from '../types.ts';
import { MaritacaClient, extractOutputText, type MaritacaResponse } from '../provider/maritaca.ts';
import { ReasoningVault } from '../provider/reasoning-vault.ts';
import { SessionMeter } from '../session/meter.ts';
import { SessionStore } from '../session/store.ts';
import { Transcript } from '../session/transcript.ts';
import { evaluatePolicy } from './policy.ts';
import { freehandProfile } from './profiles/freehand.ts';
import { clampTimeoutSeconds } from '../hands/interface.ts';

export const DEFAULT_MAX_STEPS = 40;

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

  private model: MaritacaModel;
  private effort: ReasoningEffort;
  private reasoningContext: ReasoningContext;
  private trust: TrustMode;
  private turnCount = 0;

  constructor(options: AgentSessionOptions) {
    this.config = options.config;
    this.workspaceDir = options.workspaceDir;
    this.sessionId = options.sessionId;
    this.sessionDir = ensureSessionDir(options.workspaceDir, options.sessionId);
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

    this.vault = new ReasoningVault(this.sessionDir);
    this.store = new SessionStore(this.sessionDir);
    this.meter = new SessionMeter({ model: this.model });
    this.transcript = new Transcript(this.sessionDir, this.vault);

    if (options.resume === true) {
      this.resumeFromDisk();
    } else {
      this.vault.load();
    }

    if (this.nativeTools !== undefined && options.disableBridge !== true) {
      this.bridge = new BridgeServer({
        handlers: bridgeHandlersFromService(this.nativeTools),
        onToolUsage: (event) => this.recordBridgeUsage(event),
      });
      this.bridge.start();
    }

    this.store.appendEvent({
      type: 'session_start',
      id: this.sessionId,
      workspaceDir: this.workspaceDir,
      model: this.model,
      profile: 'freehand',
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
   * Encerra recursos da sessão: para o `BridgeServer` e libera a hand.
   * Idempotente e seguro para chamar em `finally`.
   */
  async dispose(): Promise<void> {
    const bridge = this.bridge;
    this.bridge = undefined;
    if (bridge !== undefined) {
      await bridge.stop();
    }
    await this.hand.dispose();
  }

  // -- Ponte IPC local (tools nativas sem expor a API key) ------------------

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

  // -- Turno ----------------------------------------------------------------

  /** Executa um turno completo com a mensagem do usuário. */
  async runTurn(userText: string): Promise<TurnResult> {
    this.turnCount += 1;
    const turn = this.turnCount;
    this.store.appendEvent({ type: 'turn_start', turn });

    // 1. Mensagem do usuário entra no canônico + projeção em disco.
    this.transcript.setCanonical([
      ...this.transcript.items,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] },
    ]);
    this.transcript.writeProjection();

    const { instructions, tools } = freehandProfile(this.sessionDir);
    const stats = {
      steps: 0,
      transcriptEdits: 0,
      rollbacks: 0,
      commandsExecuted: 0,
      commandsDenied: 0,
    };
    let finalText = '';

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
        result = await this.client.streamResponse(
          {
            model: this.model,
            input: [...this.transcript.items],
            instructions,
            tools,
            reasoning: {
              effort: this.effort,
              summary: this.config.reasoningSummary,
              context: this.reasoningContext,
            },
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

      const calls = outputItems.filter(
        (item): item is { type: 'function_call'; call_id: string; name: string; arguments: string } =>
          isRecord(item) && item['type'] === 'function_call',
      );

      const text = extractOutputText(outputItems);
      if (text.length > 0) finalText = text;

      if (calls.length === 0) {
        // 2e. Sem tools: turno encerra.
        return this.finishTurn(turn, telemetry, finalText, stats);
      }

      for (const call of calls) {
        const output = await this.executeFunctionCall(call, stats);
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
    },
  ): TurnResult {
    // Descarrega o tail pendente no transcript.json em disco.
    this.transcript.writeProjection();
    const meterLine = this.meter.formatStatusLine();
    this.store.appendEvent({ type: 'turn_end', turn, telemetry });
    this.callbacks.onTurnEnd?.(telemetry, meterLine);
    return { finalText, telemetry, meterLine, ...stats };
  }

  /** Executa um `function_call` (política → hand → output com medidor). */
  private async executeFunctionCall(
    call: { type: 'function_call'; call_id: string; name: string; arguments: string },
    stats: { commandsExecuted: number; commandsDenied: number },
  ): Promise<string> {
    if (call.name !== 'shell') {
      stats.commandsDenied += 1;
      return JSON.stringify({
        error: `Ferramenta desconhecida: ${call.name}. A única ferramenta disponível é 'shell'.`,
      });
    }

    const parsed = parseShellArgs(call.arguments);
    if (!parsed.ok) {
      return JSON.stringify({ error: parsed.error });
    }
    const { command } = parsed.args;
    const timeoutS = clampTimeoutSeconds(parsed.args.timeout_s, this.config.defaultTimeoutS);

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

    let body: string;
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
      body = `exit=${result.exitCode ?? 'null'}${exitNote}\n${result.output}`;
    }

    // Medidor anexado ao output: o modelo vê contexto/cache/custo a cada passo.
    return `${body}\n${this.meter.formatStatusLine()}`;
  }
}
