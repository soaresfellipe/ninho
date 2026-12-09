/**
 * Ninho — configuração.
 *
 * Precedência (menor → maior):
 *   defaults < global (~/.ninho/config.json) < projeto (<cwd>/.ninho/config.json)
 *   < env (MARITACA_*, NINHO_*) < overrides de CLI.
 *
 * Regra de segurança: `apiKey` nunca deve ser serializada em logs, dumps ou
 * telemetria. Use `redactConfig` em qualquer ponto que exponha o config.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import { parseDeclarativeHooks, type DeclarativeHookConfig } from './runtime/hooks.ts';
import { parseMcpServersConfig, type McpServersMap } from './extensions/mcp-bridge.ts';
import type {
  HarnessProfile,
  MaritacaModel,
  ReasoningContext,
  ReasoningEffort,
  ReasoningSummaryMode,
  TrustMode,
} from './types.ts';

export const MARITACA_DEFAULT_BASE_URL = 'https://chat.maritaca.ai/api';

export interface NinhoConfig {
  /** Chave da API Maritaca. NUNCA logar/serializar — ver `redactConfig`. */
  apiKey: string;
  baseUrl: string;
  model: MaritacaModel;
  reasoningEffort: ReasoningEffort;
  reasoningSummary: ReasoningSummaryMode;
  reasoningContext: ReasoningContext;
  trust: TrustMode;
  profile: HarnessProfile;
  /**
   * Seleção automática de perfil (`guided` para S5/S5-nano/sabiazinho-4/sabia-4
   * ou effort `none|minimal|low`; `freehand` para `sabia-4-thinking` e modelos
   * futuros não calibrados). `true` quando o usuário NÃO especificou `--profile`
   * explicitamente; `false` quando `--profile freehand|guided` foi dado (o
   * valor explícito prevalece).
   */
  autoProfile: boolean;
  /** Hooks determinísticos declarativos (`.ninho/config.json`). */
  hooks: DeclarativeHookConfig[];
  /** Roda o Verifier independente no fim de cada turno; falha continua o loop. */
  verifyOnStop: boolean;
  /** Máximo de vezes que um `on_stop: continue` é aceito antes de permitir a parada. */
  maxStopRetries: number;
  /** Timeout padrão de shell em segundos (o modelo pode passar 1..86400). */
  defaultTimeoutS: number;
  /** Limite de caracteres da saída de shell antes de offload para disco. */
  maxOutputChars: number;
  /** Diretório de sessões, relativo ao workspace. */
  sessionsDir: string;
  /** Flex: cai para o tier `standard` ao esgotar as retentativas em 429. */
  flexFallback: boolean;
  /** Flex: retentativas extras após a primeira falha (total = n + 1). */
  flexMaxRetries: number;
  /**
   * Servidores MCP da sessão (`ninho-mcp list|describe|call`). NUNCA entra
   * no prefixo do modelo — zero bloat de schema (PLAN.md §3.6).
   */
  mcpServers: McpServersMap;
  /** Progressive disclosure de AGENTS.md/SKILL.md no system prompt. */
  skillsEnabled: boolean;
  /** Sobrescreve o diretório das skills built-in (padrão: `skills/` do repo). */
  builtInSkillsDir?: string | undefined;
}

export const DEFAULT_CONFIG: NinhoConfig = {
  apiKey: '',
  baseUrl: MARITACA_DEFAULT_BASE_URL,
  model: 'S5',
  reasoningEffort: 'xhigh',
  reasoningSummary: 'auto',
  reasoningContext: 'all_turns',
  trust: 'ask',
  profile: 'guided',
  autoProfile: true,
  hooks: [],
  verifyOnStop: false,
  maxStopRetries: 3,
  defaultTimeoutS: 120,
  maxOutputChars: 16000,
  sessionsDir: '.ninho/sessions',
  flexFallback: true,
  flexMaxRetries: 4,
  mcpServers: {},
  skillsEnabled: true,
};

/** Subconjunto do config aceito nos arquivos `config.json`. */
export type ConfigFile = Partial<
  Pick<
    NinhoConfig,
    | 'apiKey'
    | 'baseUrl'
    | 'model'
    | 'reasoningEffort'
    | 'reasoningSummary'
    | 'reasoningContext'
    | 'trust'
    | 'profile'
    | 'autoProfile'
    | 'hooks'
    | 'verifyOnStop'
    | 'maxStopRetries'
    | 'defaultTimeoutS'
    | 'maxOutputChars'
    | 'sessionsDir'
    | 'flexFallback'
    | 'flexMaxRetries'
    | 'mcpServers'
    | 'skillsEnabled'
    | 'builtInSkillsDir'
  >
>;

/** Overrides de CLI (flags `--model`, `--effort`, `--trust`, `--profile`, …). */
export type ConfigOverrides = Partial<Omit<NinhoConfig, 'apiKey'>> & { apiKey?: string };

const EFFORTS: ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const CONTEXTS: ReasoningContext[] = ['all_turns', 'current_turn'];
const SUMMARIES: ReasoningSummaryMode[] = ['concise', 'detailed', 'auto'];
const TRUSTS: TrustMode[] = ['ask', 'full'];
const PROFILES: HarnessProfile[] = ['freehand', 'guided'];

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
  for (const v of values) {
    if (v !== undefined) return v;
  }
  return undefined;
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  return undefined;
}

function pickInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  return undefined;
}

/**
 * Lê e valida um arquivo de config JSON. Chaves desconhecidas são ignoradas;
 * valores inválidos são ignorados silenciosamente (a camada de baixo prevalece).
 */
export function parseConfigFile(raw: unknown): ConfigFile {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: ConfigFile = {};
  const apiKey = firstDefined(obj['apiKey'], obj['api_key']);
  if (typeof apiKey === 'string' && apiKey.length > 0) out.apiKey = apiKey;
  if (typeof obj['baseUrl'] === 'string' && obj['baseUrl'].length > 0) out.baseUrl = obj['baseUrl'];
  const model = obj['model'];
  if (typeof model === 'string' && model.length > 0) out.model = model;
  const effort = pickEnum(obj['reasoningEffort'] ?? obj['effort'], EFFORTS);
  if (effort !== undefined) out.reasoningEffort = effort;
  const summary = pickEnum(obj['reasoningSummary'] ?? obj['summary'], SUMMARIES);
  if (summary !== undefined) out.reasoningSummary = summary;
  const context = pickEnum(obj['reasoningContext'] ?? obj['context'], CONTEXTS);
  if (context !== undefined) out.reasoningContext = context;
  const trust = pickEnum(obj['trust'], TRUSTS);
  if (trust !== undefined) out.trust = trust;
  const profile = pickEnum(obj['profile'], PROFILES);
  if (profile !== undefined) out.profile = profile;
  if (typeof obj['autoProfile'] === 'boolean') out.autoProfile = obj['autoProfile'];
  if (Array.isArray(obj['hooks'])) {
    out.hooks = parseDeclarativeHooks(obj['hooks']).hooks;
  }
  if (typeof obj['verifyOnStop'] === 'boolean') out.verifyOnStop = obj['verifyOnStop'];
  const maxStopRetries = pickInt(obj['maxStopRetries'], 0, 100);
  if (maxStopRetries !== undefined) out.maxStopRetries = maxStopRetries;
  const timeout = pickInt(obj['defaultTimeoutS'] ?? obj['timeoutS'], 1, 86400);
  if (timeout !== undefined) out.defaultTimeoutS = timeout;
  const maxChars = pickInt(obj['maxOutputChars'], 1000, 10_000_000);
  if (maxChars !== undefined) out.maxOutputChars = maxChars;
  if (typeof obj['sessionsDir'] === 'string' && obj['sessionsDir'].length > 0) {
    out.sessionsDir = obj['sessionsDir'];
  }
  if (typeof obj['flexFallback'] === 'boolean') out.flexFallback = obj['flexFallback'];
  const flexRetries = pickInt(obj['flexMaxRetries'], 0, 10);
  if (flexRetries !== undefined) out.flexMaxRetries = flexRetries;
  // mcpServers: config inválido é ignorado silenciosamente (convenção do
  // parser — a camada de baixo prevalece), igual às demais chaves.
  if (obj['mcpServers'] !== undefined) {
    try {
      out.mcpServers = parseMcpServersConfig(obj['mcpServers']);
    } catch {
      // ignora mapa inválido
    }
  }
  if (typeof obj['skillsEnabled'] === 'boolean') out.skillsEnabled = obj['skillsEnabled'];
  if (typeof obj['builtInSkillsDir'] === 'string' && obj['builtInSkillsDir'].length > 0) {
    out.builtInSkillsDir = obj['builtInSkillsDir'];
  }
  return out;
}

function readConfigFileIfExists(path: string): ConfigFile {
  try {
    return parseConfigFile(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return {};
  }
}

function envToConfig(env: NodeJS.ProcessEnv): ConfigFile {
  const out: ConfigFile = {};
  if (typeof env['MARITACA_API_KEY'] === 'string' && env['MARITACA_API_KEY']!.length > 0) {
    out.apiKey = env['MARITACA_API_KEY']!;
  }
  const baseUrl = env['MARITACA_BASE_URL'];
  if (typeof baseUrl === 'string' && baseUrl.length > 0) out.baseUrl = baseUrl;
  const model = env['NINHO_MODEL'];
  if (typeof model === 'string' && model.length > 0) out.model = model;
  const effort = pickEnum(env['NINHO_EFFORT'], EFFORTS);
  if (effort !== undefined) out.reasoningEffort = effort;
  const trust = pickEnum(env['NINHO_TRUST'], TRUSTS);
  if (trust !== undefined) out.trust = trust;
  const profile = pickEnum(env['NINHO_PROFILE'], PROFILES);
  if (profile !== undefined) out.profile = profile;
  const autoProfile = parseBoolEnv(env['NINHO_AUTO_PROFILE']);
  if (autoProfile !== undefined) out.autoProfile = autoProfile;
  const verifyOnStop = parseBoolEnv(env['NINHO_VERIFY'] ?? env['NINHO_VERIFY_ON_STOP']);
  if (verifyOnStop !== undefined) out.verifyOnStop = verifyOnStop;
  const maxStopRetriesEnv = pickInt(Number(env['NINHO_MAX_STOP_RETRIES']), 0, 100);
  if (
    maxStopRetriesEnv !== undefined &&
    env['NINHO_MAX_STOP_RETRIES'] !== undefined &&
    env['NINHO_MAX_STOP_RETRIES'] !== ''
  ) {
    out.maxStopRetries = maxStopRetriesEnv;
  }
  const flexFallback = parseBoolEnv(env['NINHO_FLEX_FALLBACK']);
  if (flexFallback !== undefined) out.flexFallback = flexFallback;
  const flexRetries = pickInt(Number(env['NINHO_FLEX_MAX_RETRIES']), 0, 10);
  if (flexRetries !== undefined && env['NINHO_FLEX_MAX_RETRIES'] !== undefined && env['NINHO_FLEX_MAX_RETRIES'] !== '') {
    out.flexMaxRetries = flexRetries;
  }
  return out;
}

/** `true`/`1`/`yes` → true; `false`/`0`/`no` → false; resto → undefined. */
function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return undefined;
}

export interface LoadConfigOptions {
  /** Diretório do workspace (procura `<workspace>/.ninho/config.json`). */
  cwd?: string;
  /** Sobrescreve o diretório home nos testes (default: `os.homedir()`). */
  homeDir?: string;
  /** Ambiente a ler (default: `process.env`). */
  env?: NodeJS.ProcessEnv;
  overrides?: ConfigOverrides;
}

/**
 * Monta o config efetivo aplicando a cadeia completa de precedência.
 * Retorna `null` no lugar de `apiKey` quando nenhuma chave foi encontrada
 * — o config resultante é válido, mas não autenticado.
 */
export function loadConfig(options: LoadConfigOptions = {}): NinhoConfig {
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  const globalFile = readConfigFileIfExists(`${home}/.ninho/config.json`);
  const projectFile = readConfigFileIfExists(`${cwd}/.ninho/config.json`);
  const envFile = envToConfig(env);
  const overrides = parseConfigFile(options.overrides) as ConfigFile;

  const merged: ConfigFile = {
    ...globalFile,
    ...projectFile,
    ...envFile,
    ...overrides,
  };

  const explicitProfile = merged.profile !== undefined;
  // `autoProfile` padrão: true quando NINGUÉM especificou um perfil; um
  // perfil explícito (arquivo/env/CLI) desliga a seleção automática — exceto
  // quando o próprio override reativa (`--profile auto`).
  const autoProfile = explicitProfile
    ? (overrides.autoProfile ?? false)
    : (merged.autoProfile ?? true);

  // mcpServers: mesclagem por nome de servidor — o projeto sobrepõe o global
  // apenas no servidor de mesmo nome (não descarta os demais).
  const mcpServers: McpServersMap = {
    ...(globalFile.mcpServers ?? {}),
    ...(projectFile.mcpServers ?? {}),
    ...(merged.mcpServers ?? {}),
  };

  return {
    ...DEFAULT_CONFIG,
    ...merged,
    autoProfile,
    hooks: merged.hooks ?? [],
    verifyOnStop: merged.verifyOnStop ?? DEFAULT_CONFIG.verifyOnStop,
    maxStopRetries: merged.maxStopRetries ?? DEFAULT_CONFIG.maxStopRetries,
    mcpServers,
    skillsEnabled: merged.skillsEnabled ?? DEFAULT_CONFIG.skillsEnabled,
    ...(merged.builtInSkillsDir !== undefined ? { builtInSkillsDir: merged.builtInSkillsDir } : {}),
    apiKey: merged.apiKey ?? '',
  };
}

/**
 * Valor de `verifyOnStop` definido EXPLICITAMENTE por `config.json` (global
 * ou projeto) ou env (`NINHO_VERIFY`/`NINHO_VERIFY_ON_STOP`) — `undefined`
 * quando ninguém configurou. Permite à camada de comando (`ninho run`) aplicar
 * um padrão por perfil (Issue #4) sem sobrescrever uma escolha explícita do
 * usuário. Não considera overrides de CLI (a flag `--verify`/`--no-verify`
 * tem precedência própria e mais alta).
 */
export function explicitVerifyOnStop(
  options: Pick<LoadConfigOptions, 'cwd' | 'homeDir' | 'env'> = {},
): boolean | undefined {
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const merged: ConfigFile = {
    ...readConfigFileIfExists(`${home}/.ninho/config.json`),
    ...readConfigFileIfExists(`${cwd}/.ninho/config.json`),
    ...envToConfig(env),
  };
  return merged.verifyOnStop;
}

/** Nome de chave `env`/`header` que carrega segredo (case-insensitive). */
const SECRET_KEY_PATTERN =
  /(?:^|[_-])(?:api_?key|key|secret|token|passwd|password|pwd|private_?key|access_?key|client_?secret|credential|credentials|authorization|auth|cookie|session)(?:$|[_-])/i;

/**
 * Copia o mapa de servidores MCP com valores de `env` e `headers`
 * secret-like substituídos por marcador — parte do contrato de
 * `redactConfig` (nunca serializar segredos).
 */
function redactMcpServers(servers: McpServersMap): McpServersMap {
  const out: McpServersMap = {};
  for (const [name, config] of Object.entries(servers)) {
    if ('command' in config) {
      out[name] = {
        ...config,
        ...(config.env !== undefined
          ? { env: redactStringRecord(config.env) }
          : {}),
      };
    } else {
      out[name] = {
        ...config,
        ...(config.headers !== undefined
          ? { headers: redactStringRecord(config.headers) }
          : {}),
      };
    }
  }
  return out;
}

function redactStringRecord(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = SECRET_KEY_PATTERN.test(key) ? '[REDACTED]' : value;
  }
  return out;
}

/**
 * Copia o config com a `apiKey` substituída por marcador — obrigatório antes
 * de qualquer serialização/log do config. Segredos em `env`/`headers` de
 * `mcpServers` são redatados com o mesmo rigor.
 */
export function redactConfig(config: NinhoConfig): NinhoConfig & { apiKey: string } {
  return {
    ...config,
    apiKey: config.apiKey.length > 0 ? '[REDACTED]' : '',
    mcpServers: redactMcpServers(config.mcpServers),
  };
}

/**
 * Resolve o modelo efetivo dado o sufixo BR-SP: `--br-sp` troca QUALQUER
 * modelo para a variante `-br-sp` (+30%) com inferência 100% no Brasil —
 * mesmo contrato de `enforceBrSpModel` (src/provider/audit.ts), idempotente.
 */
export function resolveEffectiveModel(model: MaritacaModel, brSp: boolean): MaritacaModel {
  if (!brSp) return model;
  if (typeof model !== 'string' || model.endsWith('-br-sp')) return model;
  return `${model}-br-sp`;
}

/**
 * Garante que `.ninho/sessions/<sessionId>` exista dentro do workspace e
 * retorna o caminho absoluto. Nomes de sessão são validados para impedir
 * path traversal.
 */
export function ensureSessionDir(workspaceDir: string, sessionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(sessionId)) {
    throw new Error(`ID de sessão inválido: ${JSON.stringify(sessionId)}`);
  }
  const dir = resolvePath(workspaceDir, '.ninho', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  return dir;
}
