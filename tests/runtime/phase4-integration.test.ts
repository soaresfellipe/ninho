/**
 * Integração OFFLINE da Fase 4: disclosure progressiva (AGENTS.md/SKILL.md),
 * bridge MCP zero-bloat (prova de prefixo idêntico com 24 tools conectadas),
 * round-trip real `ninho-mcp` via PwshHand + BridgeServer e servidor ACP v1
 * real sobre stdio (`bun run src/index.ts acp`).
 *
 * Sem rede: MaritacaClient mockado (SDK openai fake) — o servidor MCP é um
 * subprocesso real (tests/fixtures/mock-mcp-server.ts), encerrado no dispose.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type OpenAI from 'openai';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import { AgentSession, type AgentSessionOptions } from '../../src/runtime/loop.ts';
import { createLocalHand } from '../../src/hands/index.ts';
import type { Hand, ResponseOutputItem, TokenUsage } from '../../src/types.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MOCK_SERVER = join(REPO_ROOT, 'tests', 'fixtures', 'mock-mcp-server.ts');

const dirs: string[] = [];
function tempDir(prefix = 'ninho-phase4-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Mocks (mesmo padrão dos testes da Fase 3)
// ---------------------------------------------------------------------------

interface MockScript {
  output: ResponseOutputItem[];
  usage?: { input: number; cached?: number; output: number; reasoning?: number };
}

function fakeUsage(script: MockScript): TokenUsage {
  const u = script.usage ?? { input: 100, output: 20 };
  return {
    input_tokens: u.input,
    input_tokens_details: { cached_tokens: u.cached ?? 0 },
    output_tokens: u.output,
    output_tokens_details: { reasoning_tokens: u.reasoning ?? 0 },
    total_tokens: u.input + u.output,
  };
}

function mockOpenAI(scripts: MockScript[], captured: Array<Record<string, unknown>>): OpenAI {
  let call = 0;
  const fake = {
    responses: {
      create: async (params: unknown) => {
        const script = scripts[call];
        if (script === undefined) throw new Error(`mockOpenAI: sem script para a chamada ${call}`);
        call += 1;
        captured.push(params as Record<string, unknown>);
        return (async function* stream() {
          for (const item of script.output) {
            yield { type: 'response.output_item.done', item };
          }
          yield {
            type: 'response.completed',
            response: { output: script.output, usage: fakeUsage(script) },
          };
        })();
      },
    },
  };
  return fake as unknown as OpenAI;
}

function messageItem(text: string): ResponseOutputItem {
  return {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  } as unknown as ResponseOutputItem;
}

function shellCall(callId: string, command: string): ResponseOutputItem {
  return {
    type: 'function_call',
    call_id: callId,
    name: 'shell',
    arguments: JSON.stringify({ command, timeout_s: 120 }),
  } as unknown as ResponseOutputItem;
}

/** PwshHand real (executa de verdade no Windows; bash no POSIX). */
function realHand(workspaceDir: string, sessionDir: string): Hand {
  return createLocalHand({
    workspaceDir,
    sessionDir,
    maxOutputChars: 16_000,
    defaultTimeoutS: 120,
  });
}

function makeSession(options: {
  scripts: MockScript[];
  captured: Array<Record<string, unknown>>;
  workspaceDir: string;
  sessionDir: string;
  sessionId: string;
  mcpServers?: AgentSessionOptions['config']['mcpServers'];
  hand?: Hand;
}): AgentSession {
  const config = {
    ...DEFAULT_CONFIG,
    apiKey: 'test-key',
    model: 'S5' as const,
    reasoningEffort: 'xhigh' as const,
    trust: 'full' as const,
    mcpServers: options.mcpServers ?? {},
  };
  return new AgentSession({
    config,
    workspaceDir: options.workspaceDir,
    sessionId: options.sessionId,
    sessionDir: options.sessionDir,
    client: new MaritacaClient({
      apiKey: 'test-key',
      baseUrl: DEFAULT_CONFIG.baseUrl,
      client: mockOpenAI(options.scripts, options.captured),
    }),
    hand: options.hand ?? realHand(options.workspaceDir, options.sessionDir),
    interactive: false,
  });
}

/** Extrai os textos de function_call_output capturados num passo da API. */
function callOutputs(step: Record<string, unknown>): string[] {
  const input = step['input'];
  if (!Array.isArray(input)) return [];
  return input
    .filter((item): item is { type: string; output?: string } =>
      typeof item === 'object' && item !== null && (item as { type?: string }).type === 'function_call_output',
    )
    .map((item) => item.output ?? '');
}

/** Espera `pred()` virar true (processos externos são assíncronos). */
async function waitFor(pred: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timeout aguardando ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------

describe('Fase 4 — zero-bloat MCP + skills + ACP', () => {
  test('prova do prefixo zero-bloat: 24 tools MCP conectadas adicionam 0 byte a instructions/tools', async () => {
    const workspace = tempDir();
    // MESMO sessionDir para as duas sessões: o caminho do transcript é a única
    // interpolação de sessão no prompt freehand — igualando-o, os bytes das
    // instructions precisam ser IDÊNTICOS (é exatamente a prova do DoD).
    const sessionDir = join(workspace, '.ninho', 'sessions', 's_proof');
    mkdirSync(sessionDir, { recursive: true });

    const capturedA: Array<Record<string, unknown>> = [];
    const capturedB: Array<Record<string, unknown>> = [];

    const sessionA = makeSession({
      scripts: [{ output: [messageItem('ok a')] }],
      captured: capturedA,
      workspaceDir: workspace,
      sessionDir,
      sessionId: 's_proof_a',
    });
    const sessionB = makeSession({
      scripts: [{ output: [messageItem('ok b')] }],
      captured: capturedB,
      workspaceDir: workspace,
      sessionDir,
      sessionId: 's_proof_b',
      mcpServers: {
        mock24: { transport: 'stdio', command: 'bun', args: ['run', MOCK_SERVER] },
      },
    });

    // Nenhum processo MCP nasce até o primeiro uso (preguiçoso).
    expect(sessionB.mcpConnectedServers).toEqual([]);

    await sessionA.runTurn('olá A');
    await sessionB.runTurn('olá B');

    const stepA = capturedA[0]!;
    const stepB = capturedB[0]!;
    expect(stepA).toBeDefined();
    expect(stepB).toBeDefined();

    // ZERO BLOAT: mesmo com 24 tools conectadas, o prefixo estático é
    // byte-idêntico (0 token extra em instructions E tools).
    expect(stepB['instructions']).toBe(stepA['instructions']);
    expect(JSON.stringify(stepB['tools'])).toBe(JSON.stringify(stepA['tools']));
    // Nada do servidor MCP vaza para o prompt.
    expect(String(stepB['instructions'])).not.toContain('mock24');
    expect(JSON.stringify(stepB['tools'])).not.toContain('mock24');
    // Nenhuma schema de tool MCP apareceu como tool da API.
    const toolNames = (stepB['tools'] as Array<{ name?: string }>).map((t) => t.name);
    expect(toolNames).toEqual(['edit_file', 'read_file', 'search_files', 'shell']);

    expect(sessionB.mcpServerCount).toBe(1);
    // Ainda preguiçoso: a chamada de API não conectou nenhum servidor MCP.
    expect(sessionB.mcpConnectedServers).toEqual([]);

    await sessionA.dispose();
    await sessionB.dispose();
  }, 60_000);

  test('round-trip real: ninho-mcp list/describe/call via PwshHand + BridgeServer; dispose mata o servidor MCP', async () => {
    const workspace = tempDir();
    const sessionDir = join(workspace, '.ninho', 'sessions', 's_mcp');
    const pidFile = join(tempDir('ninho-phase4-pid-'), 'mock.pid');

    const captured: Array<Record<string, unknown>> = [];
    // NOTA (Windows/pwsh): a camada `pwsh -Command` + wrapper `.cmd` remove
    // aspas duplas "nus" do comando; aspas escapadas (`\"`) atravessam e o
    // `ninho-mcp` reconstitui o JSON (parseToolArgs faz a recuperação).
    const callCommand = `ninho-mcp call mock24 echo '{\\"message\\":\\"olá mcp\\"}'`;
    const session = makeSession({
      scripts: [
        { output: [shellCall('c1', 'ninho-mcp list mock24')] },
        { output: [shellCall('c2', 'ninho-mcp describe mock24 echo')] },
        { output: [shellCall('c3', callCommand)] },
        { output: [messageItem('concluído')] },
      ],
      captured,
      workspaceDir: workspace,
      sessionDir,
      sessionId: 's_mcp',
      mcpServers: {
        mock24: {
          transport: 'stdio',
          command: 'bun',
          args: ['run', MOCK_SERVER],
          env: { MCP_MOCK_PIDFILE: pidFile },
        },
      },
    });

    const result = await session.runTurn('liste, descreva e chame as tools MCP');
    expect(result.commandsExecuted).toBe(3);

    // (1) list: as 24 tools aparecem — sem nunca terem entrado no prefixo.
    const listOutput = callOutputs(captured[1]!).join('\n');
    expect(listOutput).toContain('24 tool(s)');
    expect(listOutput).toContain('mock24:echo');
    expect(listOutput).toContain('mock24:base64_encode');
    expect(listOutput).toContain('mock24:word_count');

    // (2) describe: schema da tool `echo` (saída humana imprime o schema).
    const describeOutput = callOutputs(captured[2]!).join('\n');
    expect(describeOutput).toContain('mock24:echo');
    expect(describeOutput).toContain('"type": "object"');
    expect(describeOutput).toContain('"message"');

    // (3) call: round-trip PT-BR UTF-8.
    const callOutput = callOutputs(captured[3]!).join('\n');
    expect(callOutput).toContain('mock24:echo');
    expect(callOutput).toContain('olá mcp');

    // O servidor MCP de fato nasceu (lazy) durante o primeiro `list`.
    await waitFor(() => existsSync(pidFile), 'pidfile do servidor MCP mock');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    await waitFor(() => session.mcpConnectedServers.includes('mock24'), 'conexão MCP');
    expect(pidAlive(pid)).toBe(true);

    // dispose() NÃO deixa processo MCP órfão.
    await session.dispose();
    await waitFor(() => !pidAlive(pid), 'encerramento do processo MCP no dispose', 10_000);
    expect(pidAlive(pid)).toBe(false);
  }, 120_000);

  test('disclosure progressiva: AGENTS.md raiz + skills no instructions, corpos NUNCA', async () => {
    const workspace = tempDir();
    writeFileSync(
      join(workspace, 'AGENTS.md'),
      '# Regras do projeto\n\nSempre responda em PT-BR e rode `bun test` antes de entregar.\n',
    );
    const skillDir = join(workspace, '.ninho', 'skills', 'demo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: demo\ndescription: Skill de demonstração com sentinela única.\n---\n\nSENTINELA-SECRETA-DO-CORPO: este texto NÃO pode entrar no prefixo.\n`,
    );

    const captured: Array<Record<string, unknown>> = [];
    const sessionDir = join(workspace, '.ninho', 'sessions', 's_skills');
    const session = makeSession({
      scripts: [{ output: [messageItem('ok')] }],
      captured,
      workspaceDir: workspace,
      sessionDir,
      sessionId: 's_skills',
    });

    await session.runTurn('olá');
    const instructions = String((captured[0] ?? {})['instructions'] ?? '');
    // AGENTS.md raiz embutido (conteúdo, não só índice).
    expect(instructions).toContain('Sempre responda em PT-BR');
    // Índice de skills: nome + descrição de 1 linha, inclusive as built-in.
    expect(instructions).toContain('demo');
    expect(instructions).toContain('Skill de demonstração com sentinela única');
    expect(instructions).toContain('coding-windows');
    expect(instructions).toContain('documentos-br');
    expect(instructions).toContain('dados-brasil');
    // Progressive disclosure: o CORPO da skill não entra no prefixo.
    expect(instructions).not.toContain('SENTINELA-SECRETA-DO-CORPO');

    expect(session.skillsIndex.map((s) => s.name)).toContain('demo');
    await session.dispose();
  }, 30_000);

  test('skillsEnabled=false remove o bloco de disclosure das instructions', async () => {
    const workspace = tempDir();
    writeFileSync(join(workspace, 'AGENTS.md'), '# Regras\n\nMarcador-único-de-agents.\n');
    const captured: Array<Record<string, unknown>> = [];
    const sessionDirOff = join(workspace, '.ninho', 'sessions', 's_off');
    const sessionOff = new AgentSession({
      config: {
        ...DEFAULT_CONFIG,
        apiKey: 'test-key',
        model: 'S5',
        reasoningEffort: 'xhigh',
        trust: 'full',
        mcpServers: {},
        skillsEnabled: false,
      },
      workspaceDir: workspace,
      sessionId: 's_noskills_off',
      sessionDir: sessionDirOff,
      client: new MaritacaClient({
        apiKey: 'test-key',
        baseUrl: DEFAULT_CONFIG.baseUrl,
        client: mockOpenAI([{ output: [messageItem('ok')] }], captured),
      }),
      hand: realHand(workspace, sessionDirOff),
      interactive: false,
    });

    await sessionOff.runTurn('olá');
    const instructions = String((captured[0] ?? {})['instructions'] ?? '');
    expect(instructions).not.toContain('Marcador-único-de-agents');
    expect(sessionOff.skillsIndex).toEqual([]);
    expect(sessionOff.progressiveContextBlock).toBe('');
    await sessionOff.dispose();
  }, 30_000);
});

// ---------------------------------------------------------------------------
// `ninho acp` — subprocesso stdio REAL
// ---------------------------------------------------------------------------

interface JsonRpcLine {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function sendAcp(proc: ChildProcess, msg: Record<string, unknown>): void {
  proc.stdin!.write(`${JSON.stringify(msg)}\n`);
}

describe('Fase 4 — servidor ACP v1 real (stdio subprocess)', () => {
  test('initialize → session/new → session/status → shutdown: só linhas JSON-RPC no stdout e saída limpa', async () => {
    const workspace = tempDir('ninho-phase4-acp-');
    const proc = spawn(process.execPath, ['run', join(REPO_ROOT, 'src', 'index.ts'), 'acp'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Chave vazia: nenhuma chamada de API acontece neste teste de protocolo.
      env: { ...process.env, MARITACA_API_KEY: '' },
    });

    const stdoutLines: string[] = [];
    let stdoutBuf = '';
    proc.stdout!.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      let idx = stdoutBuf.indexOf('\n');
      while (idx >= 0) {
        stdoutLines.push(stdoutBuf.slice(0, idx));
        stdoutBuf = stdoutBuf.slice(idx + 1);
        idx = stdoutBuf.indexOf('\n');
      }
    });
    const stderrChunks: string[] = [];
    proc.stderr!.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));

    sendAcp(proc, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 'phase4-test', version: '0.0.1' } },
    });

    // Espera o resultado do initialize antes de continuar (protocolo sequencial).
    const waitForId = async (id: number, what: string, timeoutMs = 30_000): Promise<JsonRpcLine> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = stdoutLines
          .map((line) => {
            try {
              return JSON.parse(line) as JsonRpcLine;
            } catch {
              return undefined;
            }
          })
          .find((line) => line !== undefined && line.id === id && ('result' in line || 'error' in line));
        if (found !== undefined) return found;
        if (Date.now() > deadline) {
          throw new Error(
            `timeout aguardando ${what}. stdout até agora: ${stdoutLines.join(' | ').slice(0, 500)}`,
          );
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    const init = await waitForId(1, 'initialize');
    expect(init.result?.['protocolVersion']).toBe(1);
    expect((init.result?.['agentInfo'] as Record<string, unknown>)?.['name']).toBe('ninho');

    sendAcp(proc, {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: workspace, model: 'S5' },
    });
    const created = await waitForId(2, 'session/new');
    const sessionId = created.result?.['sessionId'];
    expect(typeof sessionId).toBe('string');
    expect((sessionId as string).length).toBeGreaterThan(0);

    sendAcp(proc, { jsonrpc: '2.0', id: 3, method: 'session/status', params: { sessionId } });
    const status = await waitForId(3, 'session/status');
    expect(status.result?.['model']).toBe('S5');
    expect((status.result?.['meter'] as Record<string, unknown>)?.['statusLine']).toBeDefined();

    sendAcp(proc, { jsonrpc: '2.0', id: 4, method: 'shutdown', params: {} });
    const done = await waitForId(4, 'shutdown');
    expect(done.result?.['ok']).toBe(true);
    proc.stdin!.end();

    const exitCode: number | null = await new Promise((resolveExit) => {
      proc.on('close', (code) => resolveExit(code));
    });
    expect(exitCode).toBe(0);

    // CADA linha do stdout é JSON-RPC 2.0 válido — ZERO byte estranho.
    const parsedLines = stdoutLines.map((line) => {
      expect(line.trim().length).toBeGreaterThan(0);
      const parsed = JSON.parse(line) as JsonRpcLine; // lança se não for JSON
      expect(parsed.jsonrpc).toBe('2.0');
      return parsed;
    });
    const respondedIds = new Set(parsedLines.filter((l) => l.id !== undefined).map((l) => l.id));
    expect(respondedIds).toEqual(new Set([1, 2, 3, 4]));
    void stderrChunks; // logs de diagnóstico podem ir ao stderr — não ao stdout
  }, 120_000);
});
