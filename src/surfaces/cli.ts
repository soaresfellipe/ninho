/**
 * Ninho — superfície CLI/TUI.
 *
 * Comandos:
 *   ninho                    → REPL interativo com streaming (TUI mínima)
 *   ninho run "<prompt>"     → modo headless (risco alto negado sob --trust ask)
 *   ninho acp                → servidor ACP v1 sobre stdio JSON-RPC (para IDEs)
 *   ninho doctor             → diagnóstico de ambiente (nunca imprime a chave)
 *
 * Flags: --model --effort --context --trust <ask|full> --profile <auto|freehand|guided>
 *        --verify --br-sp --flex --no-flex-fallback --session <id> --cwd <dir>
 *        --max-steps <n> --json
 */

import { createInterface } from 'node:readline/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ensureSessionDir,
  loadConfig,
  redactConfig,
  resolveEffectiveModel,
  type ConfigOverrides,
} from '../config.ts';
import { MaritacaClient } from '../provider/maritaca.ts';
import { NativeToolsService } from '../provider/native-tools.ts';
import { BrSpAuditLogger } from '../provider/audit.ts';
import { createLocalHand } from '../hands/index.ts';
import { AgentSession, DEFAULT_MAX_STEPS } from '../runtime/loop.ts';
import { discoverSkills } from '../extensions/skills.ts';
import { runAcpStdioServer } from './acp.ts';
import type {
  ApprovalPromptFn,
  Hand,
  ReasoningContext,
  ReasoningEffort,
  ReasoningSummaryPart,
  TrustMode,
} from '../types.ts';

export const CLI_HELP = `ninho — agent harness Maritaca AI (Freehand)

Uso:
  ninho                        REPL interativo (streaming de raciocínio + texto)
  ninho run "<prompt>"         executa uma tarefa até o fim (headless) e sai
  ninho acp                    servidor ACP v1 sobre stdio JSON-RPC (IDEs;
                               imprime APENAS linhas JSON-RPC no stdout)
  ninho doctor                 diagnostica o ambiente (bun, shell, config, chave)

Flags:
  --model <nome>        modelo inicial (padrão: S5)
  --effort <nível>      esforço de raciocínio (none|minimal|low|medium|high|xhigh|max)
  --context <modo>      raciocínio no contexto (all_turns|current_turn)
  --trust <modo>        ask (padrão: confirma risco alto) | full
  --profile <modo>      auto (padrão: guided p/ S5-nano, freehand p/ S5) |
                        freehand | guided
  --verify               roda o Verifier independente no fim de cada turno
  --br-sp               usa a variante -br-sp (+30%, inferência no Brasil,
                        trilha de auditoria audit-br-sp.jsonl)
  --flex                service_tier flex (-50%, pode enfileirar)
  --no-flex-fallback    desativa a queda para o tier standard em 429 do Flex
  --session <id>        id da sessão (retoma com o mesmo id)
  --cwd <dir>           diretório de trabalho do agente
  --max-steps <n>       limite de passos por turno (padrão: ${DEFAULT_MAX_STEPS})
  --json                (run) saída final em JSON

No REPL: /effort /model /context /trust /profile /verify /status /help /exit (/quit)`;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export interface ParsedCli {
  command: 'chat' | 'run' | 'doctor' | 'acp';
  prompt?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  context?: string | undefined;
  trust?: string | undefined;
  /** `auto`, `freehand` ou `guided` (flag `--profile`). */
  profile?: string | undefined;
  /** Flag `--verify`: Verifier independente no fim de cada turno. */
  verify?: boolean | undefined;
  brSp?: boolean | undefined;
  flex?: boolean | undefined;
  /** `false` quando `--no-flex-fallback` (padrão: herda do config). */
  flexFallback?: boolean | undefined;
  session?: string | undefined;
  cwd?: string | undefined;
  maxSteps?: number | undefined;
  json?: boolean | undefined;
}

export function parseCliArgs(argv: readonly string[]): ParsedCli {
  const parsed: ParsedCli = { command: 'chat' };
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const value = (): string | undefined => {
      const v = argv[i + 1];
      if (v === undefined) throw new CliUsageError(`Flag ${arg} exige um valor.`);
      i += 1;
      return v;
    };
    switch (arg) {
      case '--model':
        parsed.model = value();
        break;
      case '--effort':
        parsed.effort = value();
        break;
      case '--context':
        parsed.context = value();
        break;
      case '--trust':
        parsed.trust = value();
        break;
      case '--profile':
        parsed.profile = value();
        break;
      case '--verify':
        parsed.verify = true;
        break;
      case '--br-sp':
        parsed.brSp = true;
        break;
      case '--flex':
        parsed.flex = true;
        break;
      case '--no-flex-fallback':
        parsed.flexFallback = false;
        break;
      case '--session':
        parsed.session = value();
        break;
      case '--cwd':
        parsed.cwd = value();
        break;
      case '--max-steps': {
        const raw = value();
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) {
          throw new CliUsageError(`--max-steps deve ser um inteiro >= 1 (recebido: ${raw}).`);
        }
        parsed.maxSteps = n;
        break;
      }
      case '--json':
        parsed.json = true;
        break;
      case '--help':
      case '-h':
        throw new CliUsageError(CLI_HELP);
      default:
        if (arg.startsWith('-')) {
          throw new CliUsageError(`Flag desconhecida: ${arg}. Use --help para ver as opções.`);
        }
        positionals.push(arg);
        break;
    }
  }

  const first = positionals[0];
  if (first === undefined || first === '') {
    parsed.command = 'chat';
    return parsed;
  }
  if (first === 'run') {
    const prompt = positionals.slice(1).join(' ').trim();
    if (prompt.length === 0) {
      throw new CliUsageError('Uso: ninho run "<prompt>"');
    }
    parsed.command = 'run';
    parsed.prompt = prompt;
    return parsed;
  }
  if (first === 'doctor') {
    parsed.command = 'doctor';
    return parsed;
  }
  if (first === 'acp') {
    parsed.command = 'acp';
    return parsed;
  }
  throw new CliUsageError(
    `Comando desconhecido: ${first}. Use "ninho", "ninho run", "ninho acp" ou "ninho doctor".`,
  );
}

// ---------------------------------------------------------------------------
// Slash commands (REPL)
// ---------------------------------------------------------------------------

export const EFFORT_CHOICES: readonly ReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
export const CONTEXT_CHOICES: readonly ReasoningContext[] = ['all_turns', 'current_turn'];
export const TRUST_CHOICES: readonly TrustMode[] = ['ask', 'full'];

export const SLASH_COMMANDS = ['/effort', '/model', '/context', '/trust', '/profile', '/verify', '/status', '/help', '/exit', '/quit'];

const PROFILE_CHOICES: readonly string[] = ['auto', 'freehand', 'guided'];

/** Aplica um comando slash; `{ handled: false }` quando a linha é prompt normal. */
export function applySlashCommand(
  session: AgentSession,
  line: string,
): { handled: boolean; output?: string | undefined } {
  const trimmed = line.trim();
  if (!trimmed.startsWith('/')) return { handled: false };

  const [rawCmd, ...rest] = trimmed.split(/\s+/);
  const cmd = rawCmd ?? '';
  const arg = rest.join(' ').trim();

  switch (cmd) {
    case '/effort': {
      if (arg === '') {
        return { handled: true, output: `effort atual: ${session.currentEffort}. Opções: ${EFFORT_CHOICES.join(', ')}` };
      }
      if (!(EFFORT_CHOICES as readonly string[]).includes(arg)) {
        return { handled: true, output: `effort inválido: ${arg}. Opções: ${EFFORT_CHOICES.join(', ')}` };
      }
      session.setEffort(arg as ReasoningEffort);
      return { handled: true, output: `effort alterado para ${session.currentEffort}.` };
    }
    case '/model': {
      if (arg === '') {
        return { handled: true, output: `model atual: ${session.currentModel}. Uso: /model S5-nano` };
      }
      session.setModel(arg);
      return { handled: true, output: `model alterado para ${session.currentModel}.` };
    }
    case '/context': {
      if (arg === '') {
        return { handled: true, output: `context atual: ${session.currentContext}. Opções: ${CONTEXT_CHOICES.join(', ')}` };
      }
      if (!(CONTEXT_CHOICES as readonly string[]).includes(arg)) {
        return { handled: true, output: `context inválido: ${arg}. Opções: ${CONTEXT_CHOICES.join(', ')}` };
      }
      session.setContext(arg as ReasoningContext);
      return { handled: true, output: `context alterado para ${session.currentContext}.` };
    }
    case '/trust': {
      if (arg === '') {
        return { handled: true, output: `trust atual: ${session.currentTrust}. Opções: ${TRUST_CHOICES.join(', ')}` };
      }
      if (!(TRUST_CHOICES as readonly string[]).includes(arg)) {
        return { handled: true, output: `trust inválido: ${arg}. Opções: ${TRUST_CHOICES.join(', ')}` };
      }
      session.setTrust(arg as TrustMode);
      return { handled: true, output: `trust alterado para ${session.currentTrust}.` };
    }
    case '/profile': {
      if (arg === '') {
        return {
          handled: true,
          output: `perfil atual: ${session.currentProfile}${session.profileMode === 'auto' ? ' (auto por modelo/effort)' : ` (fixado: ${session.profileMode})`}. Uso: /profile <auto|freehand|guided>`,
        };
      }
      if (!PROFILE_CHOICES.includes(arg)) {
        return { handled: true, output: `perfil inválido: ${arg}. Opções: ${PROFILE_CHOICES.join(', ')}` };
      }
      session.setProfile(arg as 'auto' | 'freehand' | 'guided');
      return {
        handled: true,
        output: `perfil alterado para ${session.currentProfile}${session.profileMode === 'auto' ? ' (auto)' : ' (fixado)'}.`,
      };
    }
    case '/verify': {
      // Assíncrono: tratado pelo REPL (runChat) — só ecoa o uso aqui.
      return {
        handled: true,
        output:
          session.lastRequest.length === 0
            ? 'Nada para verificar ainda: envie uma tarefa primeiro.'
            : '__VERIFY__',
      };
    }
    case '/status': {
      const totals = session.meter.totals;
      const audit = session.auditLogPath;
      const profileLabel =
        session.profileMode === 'auto'
          ? `${session.currentProfile} (auto)`
          : `${session.currentProfile} (fixado)`;
      return {
        handled: true,
        output:
          `model=${session.currentModel} effort=${session.currentEffort} context=${session.currentContext} ` +
          `trust=${session.currentTrust} tier=${session.currentServiceTier} perfil=${profileLabel} ` +
          `hooks=${session.hooksCount} verifyOnStop=${session.verifyOnStopEnabled ? 'sim' : 'não'} ` +
          `br-sp=${session.brSpEnabled ? `sim (auditoria: ${audit ?? '—'})` : 'não'} ` +
          `bridge=${session.bridgeActive ? 'ativa' : 'inativa'} ` +
          `skills=${session.skillsIndex.length} ` +
          `mcp=${session.mcpServerCount}${session.mcpServerCount > 0 ? ` (${session.mcpConnectedServers.length} conectado(s))` : ''} ` +
          `turnos=${totals.turns} custo=R$ ${totals.costBrl.toFixed(4)} ` +
          `tools=R$ ${totals.toolCostBrl.toFixed(4)} (${totals.toolCalls} chamadas) ` +
          `in=${totals.inputTokens} out=${totals.outputTokens}\n${session.meterLine()}`,
      };
    }
    case '/help':
      return { handled: true, output: `Comandos: ${SLASH_COMMANDS.join(' ')}` };
    case '/exit':
    case '/quit':
      return { handled: true, output: '__EXIT__' };
    default:
      return {
        handled: true,
        output: `Comando desconhecido: ${cmd}. Comandos: ${SLASH_COMMANDS.join(' ')}`,
      };
  }
}

// ---------------------------------------------------------------------------
// Doctor
// ---------------------------------------------------------------------------

export interface DoctorChecks {
  bunVersion: string | null;
  shellName: string;
  shellPath: string | null;
  globalConfigExists: boolean;
  projectConfigExists: boolean;
  apiKeyConfigured: boolean;
  baseUrl: string;
  model: string;
  effort: string;
  trust: string;
  profile: string;
  brSp: boolean;
  serviceTier: string;
  flexFallback: boolean;
  flexMaxRetries: number;
  bridgeBinDir: string | null;
  /** Skills descobertas (built-in + workspace + .ninho/skills). */
  skillsDiscovered: number;
  /** Servidores MCP configurados (nunca entram no prefixo do modelo). */
  mcpServersConfigured: number;
  /** Disclosure progressiva de AGENTS.md/SKILL.md ativa. */
  skillsEnabled: boolean;
}

/** Relatório determinístico do doctor (testável sem ambiente real). */
export function buildDoctorReport(checks: DoctorChecks): string {
  const lines: string[] = [];
  lines.push(`bun: ${checks.bunVersion ?? 'AUSENTE (requer Bun 1.4+)'}`);
  lines.push(
    `shell (${checks.shellName}): ${checks.shellPath ?? 'NÃO ENCONTRADO no PATH'}`,
  );
  lines.push(`config global (~/.ninho/config.json): ${checks.globalConfigExists ? 'presente' : 'ausente'}`);
  lines.push(`config projeto (<cwd>/.ninho/config.json): ${checks.projectConfigExists ? 'presente' : 'ausente'}`);
  lines.push(`MARITACA_API_KEY configurada: ${checks.apiKeyConfigured ? 'sim' : 'NÃO (defina no ambiente ou .env)'}`);
  lines.push(`modelo efetivo: ${checks.model} | effort: ${checks.effort} | trust: ${checks.trust} | perfil: ${checks.profile}`);
  lines.push(`br-sp: ${checks.brSp ? `sim (auditoria audit-br-sp.jsonl)` : 'não'} | tier: ${checks.serviceTier} | flex fallback: ${checks.flexFallback ? `sim (${checks.flexMaxRetries} retentativas)` : 'desativado'}`);
  lines.push(`tools nativas (bin/ninho-*): ${checks.bridgeBinDir ?? 'NÃO ENCONTRADO'}`);
  lines.push(
    `skills: ${checks.skillsEnabled ? `${String(checks.skillsDiscovered)} descoberta(s)` : 'desativadas (skillsEnabled=false)'} | servidores MCP: ${String(checks.mcpServersConfigured)} (via ninho-mcp, zero bloat no prefixo)`,
  );
  lines.push(`baseUrl: ${checks.baseUrl}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Execução
// ---------------------------------------------------------------------------

export interface RunCliDeps {
  /** Cliente injetado (testes offline); default: MaritacaClient real. */
  client?: MaritacaClient | undefined;
  /** Hand injetada (testes offline); default: pwsh/bash local. */
  hand?: Hand | undefined;
  /** Serviço de tools nativas injetado (testes offline). */
  nativeTools?: NativeToolsService | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  cwd?: string | undefined;
  homeDir?: string | undefined;
  out?: NodeJS.WritableStream | undefined;
  err?: NodeJS.WritableStream | undefined;
  /** Interatividade forçada (testes); default: stdin é TTY. */
  interactive?: boolean | undefined;
}

function write(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text);
}

/** Diretório `bin/` dos wrappers ninho-* (null quando não encontrado). */
function pathToBridges(): string | null {
  const binDir = join(import.meta.dir, '..', '..', 'bin');
  return existsSync(join(binDir, 'ninho-tool.ts')) ? binDir : null;
}

function generateSessionId(): string {
  const now = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `s_${now}_${rand}`;
}

const DIM = '\u001b[2m';
const RESET = '\u001b[0m';
const CYAN = '\u001b[36m';

async function createSession(
  parsed: ParsedCli,
  deps: RunCliDeps,
  approvalPrompt?: ApprovalPromptFn | undefined,
): Promise<AgentSession> {
  const cwd = resolve(deps.cwd ?? parsed.cwd ?? process.cwd());
  const overrides: ConfigOverrides = {
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    ...(parsed.effort !== undefined ? { reasoningEffort: parsed.effort as ReasoningEffort } : {}),
    ...(parsed.context !== undefined ? { reasoningContext: parsed.context as ReasoningContext } : {}),
    ...(parsed.trust !== undefined ? { trust: parsed.trust as TrustMode } : {}),
    ...(parsed.flexFallback !== undefined ? { flexFallback: parsed.flexFallback } : {}),
    ...(parsed.verify === true ? { verifyOnStop: true } : {}),
  };
  if (parsed.profile !== undefined) {
    if (parsed.profile === 'auto') {
      overrides.autoProfile = true;
    } else if (parsed.profile === 'freehand' || parsed.profile === 'guided') {
      overrides.profile = parsed.profile;
      overrides.autoProfile = false;
    } else {
      throw new CliUsageError(`--profile inválido: ${parsed.profile}. Opções: auto, freehand, guided.`);
    }
  }
  const config = loadConfig({ cwd, ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}), ...(deps.env !== undefined ? { env: deps.env } : {}), overrides });
  const brSp = parsed.brSp === true;
  const model = String(resolveEffectiveModel(config.model, brSp));
  const effectiveConfig = { ...config, model };
  const interactive = deps.interactive ?? process.stdin.isTTY === true;
  const serviceTier = parsed.flex === true ? ('flex' as const) : undefined;
  const sessionId = parsed.session ?? generateSessionId();
  const sessionDir = ensureSessionDir(cwd, sessionId);

  // Trilha de auditoria BR-SP (metadados de soberania; nunca a API key).
  const auditLogger = brSp ? new BrSpAuditLogger(sessionDir, sessionId) : undefined;

  const client =
    deps.client ??
    new MaritacaClient({
      apiKey: effectiveConfig.apiKey,
      baseUrl: effectiveConfig.baseUrl,
      brSp,
      flexFallback: effectiveConfig.flexFallback,
      flexMaxRetries: effectiveConfig.flexMaxRetries,
      ...(auditLogger !== undefined ? { auditLogger } : {}),
    });

  // Tools nativas Maritaca servidas pela ponte IPC local (a API key fica no
  // processo do Ninho; o shell só recebe NINHO_BRIDGE_URL/TOKEN efêmeros).
  const nativeTools =
    deps.nativeTools ??
    (effectiveConfig.apiKey.length > 0
      ? new NativeToolsService({
          apiKey: effectiveConfig.apiKey,
          baseUrl: effectiveConfig.baseUrl,
          workspaceDir: cwd,
          sessionDir,
          sessionId,
          brSp,
          ...(serviceTier !== undefined ? { serviceTier } : {}),
          flexFallback: effectiveConfig.flexFallback,
          flexMaxRetries: effectiveConfig.flexMaxRetries,
          ...(auditLogger !== undefined ? { auditLogger } : {}),
        })
      : undefined);

  const session = new AgentSession({
    config: effectiveConfig,
    workspaceDir: cwd,
    sessionId,
    client,
    hand:
      deps.hand ??
      createLocalHand({
        workspaceDir: cwd,
        sessionDir,
        maxOutputChars: effectiveConfig.maxOutputChars,
        defaultTimeoutS: effectiveConfig.defaultTimeoutS,
      }),
    interactive,
    approvalPrompt,
    maxSteps: parsed.maxSteps,
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    nativeTools,
    ...(auditLogger !== undefined ? { auditLogger } : {}),
    brSp,
    callbacks: {
      onTextDelta: (delta) => write(deps.out ?? process.stdout, delta),
      onReasoningSummaryDelta: (delta) =>
        write(deps.out ?? process.stdout, `${DIM}${delta}${RESET}`),
      onToolCall: (info) => {
        if (info.decision === 'deny') {
          write(
            deps.err ?? process.stderr,
            `\n${CYAN}[ninho] bloqueado (${info.risk})${RESET}: ${info.command}\n`,
          );
        } else {
          write(deps.out ?? process.stdout, `\n${CYAN}[ninho] $ ${info.command}${RESET}\n`);
        }
      },
      onTurnEnd: (_telemetry, meterLine) => {
        write(deps.out ?? process.stdout, `\n${meterLine}\n`);
      },
    },
  });
  return session;
}

/** REPL interativo. */
async function runChat(parsed: ParsedCli, deps: RunCliDeps): Promise<number> {
  const out = deps.out ?? process.stdout;
  const rl = createInterface({ input: process.stdin });

  const approvalPrompt: ApprovalPromptFn = async (request) => {
    write(
      out,
      `\nAprovar comando de risco ${request.risk.toUpperCase()}?\n  ${request.command}\nMotivo: ${request.reason}\n[y/N] `,
    );
    const answer = (await rl.question('')).trim().toLowerCase();
    return answer === 'y' || answer === 'yes' ? 'allow' : 'deny';
  };

  const session = await createSession(parsed, deps, approvalPrompt);
  write(
    out,
    `ninho — sessão ${session.sessionId} (${session.currentModel}, effort ${session.currentEffort}, trust ${session.currentTrust}, perfil ${session.profileMode === 'auto' ? `${session.currentProfile}/auto` : session.profileMode})\n/effort /model /context /trust /profile /verify /status /help /exit — digite a tarefa e Enter.\n\n`,
  );

  try {
    for (;;) {
      write(out, 'ninho> ');
      const line = (await rl.question('')).trim();
      if (line.length === 0) continue;
      const slash = applySlashCommand(session, line);
      if (slash.handled) {
        if (slash.output === '__EXIT__') break;
        if (slash.output === '__VERIFY__') {
          const note = line.trim().slice('/verify'.length).trim();
          write(out, `${DIM}[ninho] rodando verifier independente...${RESET}\n`);
          try {
            const verdict = await session.verifyResult({
              request: session.lastRequest,
              ...(note.length > 0 ? { workspaceSummary: note } : {}),
            });
            const issues = verdict.issues
              .map((issue) => `- [${issue.severity}] ${issue.file !== undefined ? `${issue.file}: ` : ''}${issue.detail}`)
              .join('\n');
            write(
              out,
              `[ninho] verifier (${verdict.model}): ${verdict.passed ? 'APROVADO' : 'REPROVADO'} | score ${verdict.score}/10 | R$ ${verdict.costBrl.toFixed(4)}\n${verdict.summary}\n` +
                `${issues.length > 0 ? `Problemas:\n${issues}\n` : ''}` +
                `${verdict.suggestions.length > 0 ? `Sugestões:\n${verdict.suggestions.map((s) => `- ${s}`).join('\n')}\n` : ''}`,
            );
          } catch (error) {
            write(out, `[ninho] verifier falhou: ${error instanceof Error ? error.message : String(error)}\n`);
          }
          continue;
        }
        write(out, `${slash.output}\n`);
        continue;
      }
      try {
        await session.runTurn(line);
      } catch (error) {
        write(out, `[ninho] erro no turno: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  } finally {
    rl.close();
    session.store.appendEvent({ type: 'session_end', reason: 'user' });
    await session.dispose();
  }
  return 0;
}

/** Modo headless: uma tarefa até o fim. */
async function runHeadless(parsed: ParsedCli, deps: RunCliDeps): Promise<number> {
  const out = deps.out ?? process.stdout;
  const err = deps.err ?? process.stderr;
  const session = await createSession(parsed, { ...deps, interactive: false });
  const prompt = parsed.prompt ?? '';

  try {
    const result = await session.runTurn(prompt);
    if (parsed.json === true) {
      const summaryReasoning = (session.transcript.items as unknown[])
        .filter((item) => (item as { type?: string }).type === 'reasoning')
        .flatMap((item) => (item as { summary?: ReasoningSummaryPart[] }).summary ?? [])
        .map((part) => (typeof part.text === 'string' ? part.text : ''))
        .filter((t) => t.length > 0)
        .at(-1);
      write(
        out,
        `${JSON.stringify(
          {
            sessionId: session.sessionId,
            finalText: result.finalText,
            steps: result.steps,
            usage: result.telemetry.usage,
            cost: result.telemetry.cost,
            meterLine: result.meterLine,
            ...(summaryReasoning !== undefined ? { lastReasoningSummary: summaryReasoning } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      write(out, `\n${result.finalText}\n${result.meterLine}\n`);
    }
    session.store.appendEvent({ type: 'session_end', reason: 'complete' });
    await session.dispose();
    return 0;
  } catch (error) {
    write(err, `[ninho] erro: ${error instanceof Error ? error.message : String(error)}\n`);
    session.store.appendEvent({ type: 'session_end', reason: 'crash' });
    await session.dispose();
    return 1;
  }
}

/**
 * Servidor ACP v1 sobre stdio (`ninho acp`): o stdout carrega EXCLUSIVAMENTE
 * linhas JSON-RPC 2.0 — nenhum banner, log ou telemetria pode passar por ele
 * (logs de diagnóstico do servidor vão ao stderr).
 */
async function runAcp(parsed: ParsedCli, deps: RunCliDeps): Promise<number> {
  const cwd = resolve(deps.cwd ?? parsed.cwd ?? process.cwd());
  const overrides: ConfigOverrides = {};
  if (parsed.model !== undefined) overrides.model = parsed.model;
  if (parsed.effort !== undefined) overrides.reasoningEffort = parsed.effort as ReasoningEffort;
  if (parsed.context !== undefined) overrides.reasoningContext = parsed.context as ReasoningContext;
  if (parsed.trust !== undefined) overrides.trust = parsed.trust as TrustMode;
  if (parsed.flexFallback !== undefined) overrides.flexFallback = parsed.flexFallback;
  if (parsed.verify === true) overrides.verifyOnStop = true;
  if (parsed.profile !== undefined) {
    if (parsed.profile === 'auto') {
      overrides.autoProfile = true;
    } else if (parsed.profile === 'freehand' || parsed.profile === 'guided') {
      overrides.profile = parsed.profile;
      overrides.autoProfile = false;
    } else {
      throw new CliUsageError(`--profile inválido: ${parsed.profile}. Opções: auto, freehand, guided.`);
    }
  }
  const config = loadConfig({
    cwd,
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    overrides,
  });
  const effectiveConfig = { ...config, model: String(resolveEffectiveModel(config.model, parsed.brSp === true)) };
  await runAcpStdioServer({ baseConfig: effectiveConfig, cwd });
  return 0;
}

/** Diagnóstico de ambiente. */
async function runDoctor(parsed: ParsedCli, deps: RunCliDeps): Promise<number> {
  const out = deps.out ?? process.stdout;
  const cwd = resolve(deps.cwd ?? parsed.cwd ?? process.cwd());
  const home = deps.homeDir ?? homedir();
  const env = deps.env ?? process.env;

  const bunVersion = typeof Bun !== 'undefined' ? Bun.version : null;
  const shellName = process.platform === 'win32' ? 'pwsh' : 'bash';
  const shellPath = typeof Bun !== 'undefined' && typeof Bun.which === 'function' ? Bun.which(shellName) : null;

  const config = loadConfig({
    cwd,
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
  });
  const model = String(resolveEffectiveModel(config.model, parsed.brSp === true));

  const report = buildDoctorReport({
    bunVersion,
    shellName,
    shellPath,
    globalConfigExists: existsSync(join(home, '.ninho', 'config.json')),
    projectConfigExists: existsSync(join(cwd, '.ninho', 'config.json')),
    apiKeyConfigured: config.apiKey.length > 0,
    baseUrl: config.baseUrl,
    model,
    effort: config.reasoningEffort,
    trust: config.trust,
    profile: config.autoProfile ? 'auto' : config.profile,
    brSp: parsed.brSp === true,
    serviceTier: parsed.flex === true ? 'flex' : 'standard',
    flexFallback: config.flexFallback,
    flexMaxRetries: config.flexMaxRetries,
    bridgeBinDir: typeof Bun !== 'undefined' ? pathToBridges() : null,
    skillsDiscovered: config.skillsEnabled
      ? discoverSkills({
          workspaceDir: cwd,
          ...(config.builtInSkillsDir !== undefined ? { builtInSkillsDir: config.builtInSkillsDir } : {}),
        }).length
      : 0,
    mcpServersConfigured: Object.keys(config.mcpServers).length,
    skillsEnabled: config.skillsEnabled,
  });
  write(out, `${report}\n`);
  // Segurança: a chave NUNCA é impressa — apenas o booleano acima.
  void redactConfig(config);
  void env;
  return 0;
}

/** Ponto de entrada da CLI. Retorna o código de saída do processo. */
export async function runCli(argv: readonly string[], deps: RunCliDeps = {}): Promise<number> {
  let parsed: ParsedCli;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof CliUsageError ? error.message : String(error);
    write(deps.err ?? process.stderr, `${message}\n`);
    return error instanceof CliUsageError && error.message === CLI_HELP ? 0 : 2;
  }

  try {
    switch (parsed.command) {
      case 'doctor':
        return await runDoctor(parsed, deps);
      case 'run':
        return await runHeadless(parsed, deps);
      case 'acp':
        return await runAcp(parsed, deps);
      case 'chat':
      default:
        return await runChat(parsed, deps);
    }
  } catch (error) {
    write(deps.err ?? process.stderr, `[ninho] erro fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
