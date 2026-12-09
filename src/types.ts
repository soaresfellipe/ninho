/**
 * Ninho — contratos compartilhados entre `provider/`, `session/`, `hands/`,
 * `runtime/` e `surfaces/`.
 *
 * Este módulo NÃO deve importar nada de outros módulos do projeto: ele é a
 * base da grafos de dependência. Tipos transversais moram aqui e em nenhum
 * outro lugar.
 */

// ---------------------------------------------------------------------------
// Modelos e controles de raciocínio
// ---------------------------------------------------------------------------

/**
 * Modelos da Maritaca AI conhecidos pelo Ninho. O `(string & {})` mantém
 * autocomplete para os modelos fixos sem bloquear modelos novos (ex.: quando
 * a Maritaca lançar um Sabiá 5).
 */
export type MaritacaModel =
  | 'S5'
  | 'S5-br-sp'
  | 'S5-nano'
  | 'sabia-4-thinking'
  | 'sabia-4'
  | 'sabiazinho-4'
  | (string & {});

/** Níveis de esforço de raciocínio aceitos em `reasoning.effort`. */
export type ReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

/**
 * Quanto histórico de raciocínio o modelo recebe por turno.
 * - `all_turns` (padrão): todos os itens `reasoning` do histórico.
 * - `current_turn`: apenas o raciocínio do turno imediatamente anterior.
 */
export type ReasoningContext = 'all_turns' | 'current_turn';

/** Granularidade dos resumos de raciocínio (eventos SSE `reasoning_summary`). */
export type ReasoningSummaryMode = 'concise' | 'detailed' | 'auto';

/** Tier de serviço. `flex` custa 50% menos mas pode enfileirar até 5 min. */
export type ServiceTier = 'standard' | 'flex';

/** Política de execução local. `ask` (padrão) pede confirmação em risco alto. */
export type TrustMode = 'ask' | 'full';

/** Classificação de risco determinística de uma ação (ver `runtime/policy.ts`). */
export type RiskLevel = 'low' | 'medium' | 'high';

/** Perfil do harness (ver PLAN.md §3.1, *Crutch-to-Cage Reversal*). */
export type HarnessProfile = 'freehand' | 'guided';

// ---------------------------------------------------------------------------
// Itens da Responses API
// ---------------------------------------------------------------------------

/**
 * Item de input da Responses API. Cobrimos os tipos que o Ninho produz;
 * itens desconhecidos são preservados como `unknown` para round-trip sem
 * perda (a API valida o resto).
 */
export type ResponseInputItem =
  | MessageItem
  | FunctionCallItem
  | FunctionCallOutputItem
  | ReasoningRefItem
  | { type: 'unknown'; raw: unknown };

/**
 * Item de output da Responses API. O primeiro item pode ser `reasoning`
 * (S5/S5-nano) — NUNCA assuma que `output[0]` é uma mensagem.
 */
export type ResponseOutputItem =
  | ReasoningOutputItem
  | MessageItem
  | FunctionCallItem
  | { type: string; [key: string]: unknown };

/**
 * Item `reasoning` com conteúdo cifrado (S5, S5-br-sp). Invariantes:
 * - `encrypted_content` não pode ser alterado (→ `400 invalid_encrypted_content`);
 * - ao reenviar na entrada, `content` DEVE ser `[]` para `S5`;
 * - `summary` é o array de resumos opcionalmente exibido ao usuário.
 */
export interface ReasoningOutputItem {
  type: 'reasoning';
  id: string;
  /** Blob cifrado opaco. Nunca editar, nunca logar. */
  encrypted_content?: string;
  summary: ReasoningSummaryPart[];
  content?: [];
}

/** Parte de um resumo de raciocínio (`reasoning.summary`). */
export interface ReasoningSummaryPart {
  type: 'summary_text';
  text: string;
}

/**
 * Projeção segura de um item `reasoning` cifrado dentro do `transcript.json`
 * (editável pelo modelo). O blob real vive no `reasoning_vault.json` e é
 * reidratado antes do próximo turno (ver `provider/reasoning-vault.ts`).
 */
export interface ReasoningRefItem {
  type: 'reasoning_ref';
  id: string;
  /** Resumo legível para o modelo decidir o que manter/apagar. */
  summary: string;
}

/** Item de mensagem (usuário, assistente ou sistema). */
export interface MessageItem {
  type: 'message';
  role: 'user' | 'assistant' | 'system' | 'developer';
  content: Array<
    | { type: 'input_text'; text: string }
    | { type: 'output_text'; text: string }
    | { type: 'input_image'; image_url: string }
    | { type: 'input_file'; filename?: string; file_data?: string }
  >;
  id?: string;
}

/** Chamada de ferramenta solicitada pelo modelo. */
export interface FunctionCallItem {
  type: 'function_call';
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
}

/** Resultado de execução de ferramenta devolvido ao modelo. */
export interface FunctionCallOutputItem {
  type: 'function_call_output';
  call_id: string;
  output: string;
}

// ---------------------------------------------------------------------------
// Uso de tokens, custo e telemetria
// ---------------------------------------------------------------------------

/**
 * Uso de tokens reportado pela API. Campos extras são opcionais porque
 * dependem do modelo/feature (tools server-side, OCR).
 */
export interface TokenUsage {
  input_tokens: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens: number;
  output_tokens_details?: { reasoning_tokens?: number };
  total_tokens: number;
  /** Custos de ferramentas server-side (buscas, páginas, imagens, Data Ocean…). */
  tool_execution_details?: ToolExecutionDetails;
  /** Páginas OCRadas em `extraction_effort` (R$ 0,020/pág medium, 0,025 advanced). */
  extraction_details?: ExtractionDetails;
}

/** Detalhes de ferramentas integradas executadas server-side. */
export interface ToolExecutionDetails {
  web_searches?: number;
  pages_read?: number;
  images_generated?: number;
  reference_images?: number;
  data_ocean_gb?: number;
  code_execution_minutes?: number;
}

/** Detalhes de extração OCR por esforço. */
export interface ExtractionDetails {
  pages_medium?: number;
  pages_advanced?: number;
}

/** Decomposição de custo em BRL de um turno (ou acumulado da sessão). */
export interface CostBreakdown {
  /** Moeda fixa: BRL. Campos em reais (não milésimos). */
  currency: 'BRL';
  inputCost: number;
  cachedInputCost: number;
  outputCost: number;
  reasoningCost: number;
  toolCost: number;
  extractionCost: number;
  totalCost: number;
}

/**
 * Telemetria anexada a cada turno e renderizada na linha de status:
 * `[ninho] turno 8 | ctx 34.1k/1M | in 182k (cache 91%) | out 4.2k (reason 3.1k) | R$ 0,024 | 1.4m`
 */
export interface TurnTelemetry {
  turn: number;
  model: MaritacaModel;
  /** Tokens de contexto no início do turno (input + cache). */
  contextTokens: number;
  /** Janela máxima de contexto do modelo (1M para S5, 256K para S5-nano…). */
  contextLimit: number;
  usage: TokenUsage;
  cost: CostBreakdown;
  /** Fração 0..1 de cache hit do turno (cached_tokens / input_tokens). */
  cacheHitRatio: number;
  /** Tier aplicado (flex/noturno afetam o preço dos tokens não cacheados). */
  tier: ServiceTier;
  nightDiscount: boolean;
  brSp: boolean;
  /** Duração do turno em ms. */
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Hands (executores de shell)
// ---------------------------------------------------------------------------

/** Um executor local (pwsh no Windows, bash no POSIX). Ver `hands/`. */
export interface Hand {
  /** Identificador estável do executor (`pwsh`, `bash`). */
  readonly name: string;
  execute(command: string, options?: HandExecuteOptions): Promise<HandExecuteResult>;
  dispose(): Promise<void>;
}

export interface HandExecuteOptions {
  /** Timeout em segundos, controlado pelo modelo (1..86400, padrão do config). */
  timeoutS?: number;
  /** Diretório de execução (padrão: workspace da sessão). */
  cwd?: string;
  /** Variáveis adicionais já sanitizadas (sem segredos). */
  env?: Record<string, string>;
  /** Callback de saída incremental para streaming na TUI. */
  onOutput?: (chunk: string) => void;
  /** Sinaliza cancelamento cooperativo (kill da árvore de processos). */
  signal?: AbortSignal;
}

export interface HandExecuteResult {
  exitCode: number | null;
  /** stdout + stderr combinados, decodificados como UTF-8. */
  output: string;
  /** true se o timeout (ou cancelamento) matou a árvore de processos. */
  timedOut: boolean;
  /** Duração total em ms. */
  durationMs: number;
  /**
   * Quando a saída bruta passou de `maxOutputChars`, ela é descarregada em
   * `.ninho/sessions/<id>/outputs/<call_id>.log` e este campo aponta o caminho.
   */
  offloadedTo?: string;
}

// ---------------------------------------------------------------------------
// Tools (formato de função da Responses API)
// ---------------------------------------------------------------------------

/** Definição de ferramenta no formato de função da Responses API. */
export interface ToolDefinition {
  type: 'function';
  name: string;
  description: string;
  /** JSON Schema dos parâmetros. */
  parameters: Record<string, unknown>;
  /** `strict: true` é obrigatório para determinismo (temperature é ignorada). */
  strict?: boolean;
}

// ---------------------------------------------------------------------------
// Event log (JSONL append-only)
// ---------------------------------------------------------------------------

/**
 * Evento do log de sessão em `.ninho/sessions/<id>/events.jsonl`.
 * Fonte de verdade à prova de crash; `transcript.json` é apenas projeção.
 */
export type SessionEvent =
  | { type: 'session_start'; id: string; workspaceDir: string; model: MaritacaModel; profile: HarnessProfile; at: string }
  | { type: 'config_changed'; changes: Partial<{ model: MaritacaModel; effort: ReasoningEffort; context: ReasoningContext; trust: TrustMode; tier: ServiceTier; profile: HarnessProfile | 'auto' }>; at: string }
  | { type: 'turn_start'; turn: number; at: string }
  | { type: 'api_request'; model: MaritacaModel; effort: ReasoningEffort; inputItemCount: number; store: false; at: string }
  | { type: 'api_response'; usage: TokenUsage; outputItemCount: number; at: string }
  | { type: 'api_error'; error: string; attempt: number; at: string }
  | { type: 'reasoning_projected'; reasoningIds: string[]; at: string }
  | { type: 'transcript_edit'; valid: boolean; rollback: boolean; detail?: string; at: string }
  | { type: 'hand_execute'; callId: string; command: string; timeoutS: number; risk: RiskLevel; decision: PolicyDecision; at: string }
  | { type: 'hand_result'; callId: string; exitCode: number | null; timedOut: boolean; offloadedTo?: string; durationMs: number; at: string }
  | { type: 'tool_usage'; operation: string; model?: string; costBrl: number; usage?: TokenUsage; cached?: boolean; at: string }
  | { type: 'compaction'; compactedCount: number; savedChars: number; at: string }
  | { type: 'budget_warning'; step: number; maxSteps: number; remaining: number; at: string }
  | { type: 'subagent'; role: 'worker' | 'verifier'; id: string; mode?: string; model: string; costBrl: number; passed?: boolean; at: string }
  | { type: 'turn_end'; turn: number; telemetry: TurnTelemetry; at: string }
  | { type: 'session_end'; reason: 'user' | 'crash' | 'complete'; at: string };

// ---------------------------------------------------------------------------
// Política de segurança
// ---------------------------------------------------------------------------

/** Decisão do classificador `pre-tool` para um comando. */
export type PolicyDecision = 'allow' | 'ask' | 'deny';

/**
 * Prompt de aprovação exibida ao usuário quando a política decide `ask`.
 * Resolve com a decisão do usuário (`allow` executa, `deny` bloqueia).
 */
export type ApprovalPromptFn = (
  request: { command: string; risk: RiskLevel; reason: string },
) => Promise<PolicyDecision>;
