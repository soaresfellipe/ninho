// ---------------------------------------------------------------------------
// Política de segurança local: sanitização de env, classificador de risco
// determinístico (`pre-tool`) e aprovação (--trust ask|full). Ver PLAN.md §3.5.
// ---------------------------------------------------------------------------

import path from 'node:path';

import type { ApprovalPromptFn, PolicyDecision, RiskLevel, TrustMode } from '../types.ts';

// ---------------------------------------------------------------------------
// Sanitização do ambiente exposto a subprocessos
// ---------------------------------------------------------------------------

/**
 * Variáveis essenciais para o funcionamento de PowerShell 7, Bun, Git e
 * ferramentas do sistema no Windows e POSIX. Nunca são filtradas (a menos que
 * explicitamente bloqueadas em `extraBlocked`).
 */
export const ESSENTIAL_ENV_KEYS: readonly string[] = [
  // Windows core
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SYSTEMDRIVE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'DRIVERDATA',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'COMPUTERNAME',
  'USERNAME',
  'SESSIONNAME',
  // Perfis e temporários
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  // PowerShell
  'PSMODULEPATH',
  // POSIX
  'PWD',
  'OLDPWD',
  'SHLVL',
  'TERM',
  'LANG',
  'LC_ALL',
  'TZ',
  'EDITOR',
  'VISUAL',
  'MSYSTEM',
  'MINGW_PREFIX',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
];

/**
 * Chaves sempre filtradas do ambiente de subprocessos, mesmo sem bater nos
 * padrões genéricos.
 */
export const ALWAYS_SENSITIVE_ENV_KEYS: readonly string[] = [
  'MARITACA_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'HF_TOKEN',
  'HUGGINGFACE_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'NPM_TOKEN',
  'SLACK_BOT_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'DATABASE_URL',
  'REDIS_URL',
  'MONGODB_URI',
];

/**
 * Padrões que caracterizam chaves de ambiente sensíveis (`*_API_KEY`,
 * `*_SECRET`, `*_TOKEN`, senhas e credenciais em geral).
 */
export const SENSITIVE_ENV_PATTERNS: readonly RegExp[] = [
  /(^|_)(api_?key|secret|token|passwd|password|private_?key|access_?key|client_?secret|credential|credentials)($|_)/i,
];

/**
 * Cópia limpa do ambiente para subprocessos arbitrários: remove chaves de
 * segredos preservando o que PowerShell 7 / Bun / Git precisam no Windows.
 *
 * @param env          Ambiente de origem (padrão: `process.env`).
 * @param extraBlocked Chaves adicionais a remover (comparação sem caixa).
 * @param whitelist    Chaves sensíveis explicitamente permitidas.
 */
export function sanitizeEnv(
  env?: NodeJS.ProcessEnv,
  extraBlocked?: string[],
  whitelist?: string[],
): Record<string, string> {
  const source = env ?? process.env;
  const blocked = new Set((extraBlocked ?? []).map((key) => key.toLowerCase()));
  const allowed = new Set((whitelist ?? []).map((key) => key.toLowerCase()));
  const essential = new Set(ESSENTIAL_ENV_KEYS.map((key) => key.toLowerCase()));
  const always = new Set(ALWAYS_SENSITIVE_ENV_KEYS.map((key) => key.toLowerCase()));

  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (blocked.has(lower)) continue;
    if (allowed.has(lower) || essential.has(lower)) {
      result[key] = value;
      continue;
    }
    if (always.has(lower) || SENSITIVE_ENV_PATTERNS.some((pattern) => pattern.test(key))) continue;
    result[key] = value;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Classificador determinístico de risco (`pre-tool`)
// ---------------------------------------------------------------------------

export interface CommandRisk {
  risk: RiskLevel;
  reasons: string[];
}

/** Padrões de risco alto avaliados sobre o comando completo. */
const HIGH_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  // Remoção destrutiva
  { pattern: /\brm\s+(?:-[a-z]+\s+)*-[a-z]*[rf]/i, reason: 'remoção recursiva/forçada (rm -r/-f)' },
  { pattern: /\b(?:remove-item|ri)\b[^;&|\n]*(?:-recurse|-force)\b/i, reason: 'Remove-Item -Recurse/-Force' },
  { pattern: /\bdel\s+\/[sq]/i, reason: 'del /s (remoção recursiva)' },
  { pattern: /\b(?:rd|rmdir)\s+\/s/i, reason: 'rd/rmdir /s (remoção recursiva)' },
  // Git destrutivo
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: 'git reset --hard' },
  { pattern: /\bgit\s+clean\b[^;&|\n]*-[a-z]*f/i, reason: 'git clean -f' },
  { pattern: /\bgit\s+push\b[^;&|\n]*(?:--force(?:-with-lease)?|\s-f\b)/i, reason: 'git push --force' },
  { pattern: /\bgit\s+checkout\s+(?:--\s+)?\.[\s;&|]*$/im, reason: 'git checkout descartando alterações' },
  { pattern: /\bgit\s+branch\s+-D\b/i, reason: 'git branch -D' },
  // Elevação de privilégio
  { pattern: /\bsudo\b/i, reason: 'elevação de privilégio (sudo)' },
  { pattern: /\brunas\b/i, reason: 'elevação de privilégio (runas)' },
  { pattern: /-verb\s+runas\b/i, reason: 'Start-Process -Verb RunAs' },
  // Perigo de sistema/disco
  { pattern: /\bformat(?:\.com)?\s+(?:\/|[a-z]:)/i, reason: 'formatação de disco (format)' },
  { pattern: /\bdiskpart\b/i, reason: 'manipulação de disco (diskpart)' },
  { pattern: /\b(?:shutdown|stop-computer|restart-computer)\b/i, reason: 'desligamento/reinicio do sistema' },
  { pattern: /\breg(?:\.exe)?\s+delete\b/i, reason: 'remoção no registro do Windows (reg delete)' },
  // Pipe de scripts remotos
  { pattern: /\|\s*(?:sh|bash|zsh|ksh|dash)\b/i, reason: 'execução de script remoto via pipe' },
  { pattern: /\|\s*(?:iex|invoke-expression)\b/i, reason: 'execução de conteúdo remoto via iex' },
];

/** Referências a segredos em variáveis de ambiente (`$env:...`). */
const SENSITIVE_ENV_REF =
  /\$env:\s*[a-z0-9_]*(?:api_?key|secret|token|passwd|password|private_?key|credential)[a-z0-9_]*/i;
/** `%VAR%` estilo cmd.exe com nome sensível. */
const SENSITIVE_ENV_REF_CMD = /%[a-z0-9_]*(?:api_?key|secret|token|passwd|password|credential)[a-z0-9_]*%/i;
/** Enumeração do ambiente (`Get-ChildItem Env:`, `dir env:`, …). */
const ENV_ENUMERATION = /\b(?:get-childitem|gci|dir|ls|get-item|get-content|gc)\s+env:/i;
/** A chave da Maritaca nunca pode aparecer num comando. */
const MARITACA_KEY_REF = /\bmaritaca_api_key\b/i;
/** Caminhos de chaves SSH/credenciais de nuvem. */
const SSH_AWS_PATH =
  /(?:~|%userprofile%|\$env:userprofile|\$home|\$env:home|\$env:homepath|[\/\\])\.(?:ssh|aws)(?:[\/\\]|$)|\bid_rsa\b|\bid_ed25519\b/i;

/** Comandos de escrita/remoção — usados para detectar alvos fora do workspace. */
const WRITE_VERB =
  /\b(?:rm|del|erase|unlink|shred|truncate|rd|rmdir|remove-item|ri|mv|move|move-item|mi|cp|copy|copy-item|cpi|touch|new-item|ni|mkdir|md|set-content|add-content|clear-content|out-file|tee-object|install)\b/i;

/** Verbos/leituras claramente seguras (por segmento, pós-split). */
const LOW_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^(?:ls|dir|gci|get-childitem)\b/i,
  /^(?:cat|type|gc|get-content|head|tail|less|more)\b/i,
  /^(?:pwd|get-location)\b/i,
  /^(?:echo|write-output|write-host|printf)\b/i,
  /^(?:rg|grep|ag)\b/i,
  /^(?:select-string|sls|findstr)\b/i,
  /^wc\b/i,
  /^(?:which|where(?:\.exe)?|get-command|gcm)\b/i,
  /^node\s+(?:--?v|--version)\b/i,
  /^(?:node|bun|pwsh|bash|git|bunx)\s+--version\b/i,
  /^bun\s+(?:--?v|--version)\b/i,
  /^bun\s+test\b/i,
  /^bunx\s+tsc(?:\.cmd)?\s+--noemits?\b/i,
  /^pwsh\s+(?:--?v|--version)\b/i,
  /^git\s+(?:status|diff|log|branch|show|rev-parse|remote)\b/i,
  // Tools nativas da ponte: leitura/pesquisa (sem `--out` fora do workspace;
  // `ninho-image` NÃO entra — grava arquivo de imagem, risco `medium`).
  /^ninho-(?:search|ocr|data-ocean)\b/i,
  // Subagentes: `ninho-verify` é avaliação read-only; `ninho-worker` delega
  // subtarefa em sessão filha que herda a MESMA política de risco do pai
  // (comandos do filho passam de novo por este classificador).
  /^ninho-verify\b/i,
  /^ninho-worker\b/i,
  // Bridge MCP sob demanda: `list`/`describe` são somente leitura (risco
  // `low`). `ninho-mcp call` NÃO entra — executa tool externa arbitrária
  // (risco `medium` por padrão). Redirecionamento/encadeamento destrutivo
  // continua derrubando para `high`/`medium` nas regras gerais.
  /^ninho-mcp\s+(?:list|describe)\b/i,
];

/** `env` solto imprime todo o ambiente; `printenv` idem. */
const BARE_ENV_CMD = /^env$/i;
const PRINTENV_CMD = /^printenv(?:\s|$)/i;

function splitSegments(command: string): string[] {
  return command
    .split(/\r?\n|&&|\|\||;|\|/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function isInsideWorkspace(candidate: string, workspaceDir: string): boolean {
  const base = path.resolve(workspaceDir).toLowerCase();
  const target = path.resolve(candidate).toLowerCase();
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Flag `--out` das tools nativas `ninho-*` (destino de escrita explícito). */
const OUT_FLAG = /--out(?:\s*[=]|\s+)\s*([^\s;&|]+)/gi;

/**
 * Extrai alvos de escrita (tokens de caminho e destino de redirecionamento
 * `>`/`>>`) e devolve os que apontam para fora do workspace. A flag `--out`
 * das tools `ninho-*` também conta como alvo de escrita.
 */
function findOutsideWriteTargets(command: string, workspaceDir: string): string[] {
  if (!WRITE_VERB.test(command) && !/(?:^|[^&])>{1,2}/.test(command) && !/--out\b/i.test(command)) {
    return [];
  }

  const tokens = command
    .split(/[\s"';,()]+/)
    .map((token) => token.replace(/[)\],]+$/, ''))
    .filter((token) => token.length > 0);

  // Destinos de redirecionamento (`echo x > caminho`), ignorando `2>&1`.
  for (const match of command.matchAll(/(?<![>&])>{1,2}\s*([^\s;&|]+)/g)) {
    const target = match[1];
    if (target !== undefined) tokens.push(target);
  }
  // Destino explícito de `--out` (ninho-ocr/ninho-image/ninho-search/…).
  for (const match of command.matchAll(OUT_FLAG)) {
    const target = match[1];
    if (target !== undefined) tokens.push(target);
  }

  const outside: string[] = [];
  for (const token of tokens) {
    if (/^(?:\$env:|%)(?:windir|systemroot|programfiles|programdata|systemdrive)(?:%|\b)/i.test(token)) {
      outside.push(token);
      continue;
    }
    if (/^\\\\/.test(token)) {
      outside.push(token); // caminho UNC
      continue;
    }
    if (/^\/(?:etc|usr|bin|sbin|var|boot|opt|lib|dev|proc|sys)(?:\/|$)/i.test(token)) {
      outside.push(token);
      continue;
    }
    if (/^[a-z]:[\\/]/i.test(token)) {
      if (!isInsideWorkspace(token, workspaceDir)) outside.push(token);
      continue;
    }
    if (/^\.\.(?:[\\/]|$)/.test(token)) {
      if (!isInsideWorkspace(path.resolve(workspaceDir, token), workspaceDir)) outside.push(token);
      continue;
    }
  }
  return outside;
}

/**
 * Classificador determinístico `pre-tool`: devolve o risco do comando e os
 * motivos. Nunca executa nada; apenas classifica.
 */
export function classifyCommandRisk(command: string, workspaceDir: string): CommandRisk {
  const cmd = command.trim();
  if (cmd.length === 0) return { risk: 'low', reasons: ['comando vazio'] };

  const reasons: string[] = [];
  const seenReasons = new Set<string>();
  const segments = splitSegments(cmd);
  // Padrões avaliados sobre o comando completo E sobre cada segmento, para
  // pegar encadeamentos (`echo hi && rm -rf /`, `a; git checkout .`).
  for (const candidate of [cmd, ...segments]) {
    for (const { pattern, reason } of HIGH_PATTERNS) {
      if (pattern.test(candidate) && !seenReasons.has(reason)) {
        seenReasons.add(reason);
        reasons.push(reason);
      }
    }
  }
  if (SENSITIVE_ENV_REF.test(cmd)) reasons.push('acesso a variável de ambiente sensível ($env:)');
  if (SENSITIVE_ENV_REF_CMD.test(cmd)) reasons.push('acesso a variável de ambiente sensível (%VAR%)');
  if (ENV_ENUMERATION.test(cmd)) reasons.push('enumeração do ambiente (Env:)');
  if (MARITACA_KEY_REF.test(cmd)) reasons.push('referência à MARITACA_API_KEY');
  if (SSH_AWS_PATH.test(cmd)) reasons.push('acesso a chaves SSH/credenciais de nuvem');

  for (const token of cmd.split(/[\s"';,()]+/)) {
    const base = token.replace(/^['"]|['",;)]+$/g, '');
    if (base.startsWith('.env')) {
      reasons.push('acesso ao arquivo de segredos .env');
      break;
    }
  }

  for (const segment of segments) {
    if (BARE_ENV_CMD.test(segment)) {
      reasons.push('impressão do ambiente (env)');
      break;
    }
    if (PRINTENV_CMD.test(segment)) {
      reasons.push('impressão do ambiente (printenv)');
      break;
    }
  }

  const outsideTargets = findOutsideWriteTargets(cmd, workspaceDir);
  if (outsideTargets.length > 0) {
    reasons.push(`escrita/remoção fora do workspace: ${outsideTargets.join(', ')}`);
  }

  if (reasons.length > 0) return { risk: 'high', reasons };

  // Redirecionamento de saída (`>`, `>>`; ignora `2>&1`) transforma leitura em
  // escrita — nunca é `low`.
  const REDIRECT_PATTERN = /(?<![>&])>{1,2}/;
  if (
    segments.length > 0 &&
    !REDIRECT_PATTERN.test(cmd) &&
    segments.every((segment) => LOW_SEGMENT_PATTERNS.some((p) => p.test(segment)))
  ) {
    return { risk: 'low', reasons: ['comando somente leitura dentro do workspace'] };
  }

  return {
    risk: 'medium',
    reasons: ['escrita/modificação dentro do workspace ou comando não reconhecido como somente leitura'],
  };
}

// ---------------------------------------------------------------------------
// Avaliação da política (--trust ask | full)
// ---------------------------------------------------------------------------

export interface EvaluatePolicyParams {
  command: string;
  workspaceDir: string;
  trustMode: TrustMode;
  interactive: boolean;
  approvalPrompt?: ApprovalPromptFn | undefined;
}

export interface EvaluatePolicyResult {
  decision: PolicyDecision;
  risk: RiskLevel;
  reasons: string[];
}

/**
 * Avalia a política para um comando. Em `full` tudo é permitido (risco e
 * motivos continuam retornados para log). Em `ask`, `low`/`medium` executam
 * direto e `high` exige aprovação interativa — em modo headless, `high` é
 * sempre negado.
 */
export async function evaluatePolicy(params: EvaluatePolicyParams): Promise<EvaluatePolicyResult> {
  const { risk, reasons } = classifyCommandRisk(params.command, params.workspaceDir);

  if (params.trustMode === 'full') return { decision: 'allow', risk, reasons };
  if (risk !== 'high') return { decision: 'allow', risk, reasons };

  if (!params.interactive || !params.approvalPrompt) {
    return { decision: 'deny', risk, reasons };
  }

  const decision = await params.approvalPrompt({
    command: params.command,
    risk,
    reason: reasons.join('; '),
  });
  return { decision: decision === 'allow' ? 'allow' : 'deny', risk, reasons };
}
