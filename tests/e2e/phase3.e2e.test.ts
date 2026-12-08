/**
 * E2E REAL da Fase 3 contra a API Maritaca — NÃO roda em `bun test` normal.
 *
 * Executar:  NINHO_RUN_E2E=1 bun test tests/e2e/phase3.e2e.test.ts
 * Requer:    MARITACA_API_KEY no ambiente (ou .env, auto-carregado pelo Bun).
 *
 * Cenários (DoD do PLAN.md Fase 3):
 *  1. Agente principal `S5` num workspace TS com bug real (soma que subtrai)
 *     delega a EXPLORAÇÃO a um worker `S5-nano` via `ninho-worker` (diretório
 *     de subagente isolado criado + raciocínio aberto capturado), corrige o
 *     bug, valida com `bun test` e passa a entrega pelo verifier independente
 *     (`ninho-verify`) — veredito estruturado com `passed: true`.
 *  2. Sessão REAL `S5-nano` em modo `guided` (auto-seleção) usando
 *     `search_files`/`read_file`/`edit_file` com `strict: true` — zero erros
 *     400 de schema e raciocínio aberto (`reasoning_text`) visível.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../../src/config.ts';
import { createLocalHand } from '../../src/hands/index.ts';
import { MaritacaClient } from '../../src/provider/maritaca.ts';
import { NativeToolsService } from '../../src/provider/native-tools.ts';
import { AgentSession } from '../../src/runtime/loop.ts';

const RUN_E2E = process.env.NINHO_RUN_E2E === '1';
const API_KEY =
  typeof process.env.MARITACA_API_KEY === 'string' ? process.env.MARITACA_API_KEY : '';
const HAS_KEY = API_KEY.length > 0;

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe.skipIf(!RUN_E2E || !HAS_KEY)('Phase 3 E2E — subagentes + guided (Maritaca real)', () => {
  test(
    'DoD: S5 delega exploração a worker S5-nano (ninho-worker), corrige bug, bun test verde e verifier independente aprova (ninho-verify)',
    async () => {
      const workspace = tempDir('ninho-phase3-e2e-');
      const sessionId = 's_e2e_phase3_dod';

      // Bug real através de arquivos: soma que subtrai.
      writeFileSync(
        join(workspace, 'calc.ts'),
        'export function soma(a: number, b: number): number {\n  return a - b;\n}\n',
        'utf8',
      );
      writeFileSync(
        join(workspace, 'calc.test.ts'),
        `import { describe, expect, test } from 'bun:test';\nimport { soma } from './calc.ts';\n\ndescribe('soma', () => {\n  test('2 + 3 = 5', () => {\n    expect(soma(2, 3)).toBe(5);\n  });\n});\n`,
        'utf8',
      );

      const client = new MaritacaClient({ apiKey: API_KEY, baseUrl: DEFAULT_CONFIG.baseUrl });
      const nativeTools = new NativeToolsService({
        apiKey: API_KEY,
        baseUrl: DEFAULT_CONFIG.baseUrl,
        workspaceDir: workspace,
        sessionDir: join(workspace, '.ninho', 'sessions', sessionId),
        sessionId,
      });

      const session = new AgentSession({
        config: {
          ...DEFAULT_CONFIG,
          apiKey: API_KEY,
          model: 'S5',
          reasoningEffort: 'medium',
          trust: 'full',
        },
        workspaceDir: workspace,
        sessionId,
        client,
        hand: createLocalHand({ workspaceDir: workspace, sessionDir: join(workspace, '.ninho', 'sessions', sessionId) }),
        interactive: false,
        nativeTools,
        maxSteps: 40,
      });

      try {
        const result = await session.runTurn(
          'No workspace há calc.ts com um bug (a função soma subtrai em vez de somar) e calc.test.ts que falha. ' +
            'Siga ESTA ordem obrigatória: ' +
            '(1) rode `ninho-worker "Leia calc.ts e calc.test.ts e explique qual é o bug e como corrigir (responda em 3 linhas)" --id explorador` no shell para delegar a exploração a um subagente; ' +
            '(2) corrija o bug em calc.ts com base na resposta; ' +
            '(3) valide com `bun test calc.test.ts` (deve passar); ' +
            '(4) rode `ninho-verify "Corrigir a funcao soma em calc.ts para que 2+3=5, mantendo calc.test.ts verde"` no shell; ' +
            'Só termine DEPOIS do ninho-verify responder passed: true. Se o verifier apontar problemas, corrija e rode de novo. ' +
            'Reporte ao final: resposta do worker, diff aplicado e veredito do verifier.',
        );

        // (a) A tarefa terminou com o bug corrigido de verdade.
        expect(readFileSync(join(workspace, 'calc.ts'), 'utf8')).toContain('a + b');

        // (b) Subagente worker isolado criado sob a sessão principal.
        const sessionDir = join(workspace, '.ninho', 'sessions', sessionId);
        const subagentsDir = join(sessionDir, 'subagents');
        expect(existsSync(subagentsDir)).toBe(true);
        const workers = readdirSync(subagentsDir);
        expect(workers.length).toBeGreaterThanOrEqual(1);
        const workerDir = join(subagentsDir, workers[0] ?? '');
        expect(existsSync(join(workerDir, 'events.jsonl'))).toBe(true);
        expect(existsSync(join(workerDir, 'transcript.json'))).toBe(true);

        // (c) Eventos de delegação + verificação + custo no medidor do pai.
        // O verifier pode reprovar tentativas intermediárias (material
        // ausente); o modelo deve corrigir e obter passed:true ao final.
        const events = session.store.readEvents();
        const workerEvent = events.find((e) => e.type === 'subagent' && e.role === 'worker');
        expect(workerEvent).toBeTruthy();
        const verifyEvents = events.filter((e) => e.type === 'subagent' && e.role === 'verifier');
        expect(verifyEvents.length).toBeGreaterThanOrEqual(1);
        const lastVerify = verifyEvents.at(-1);
        expect(lastVerify?.type === 'subagent' ? lastVerify.passed : undefined).toBe(true);
        expect(session.meter.totals.costBrl).toBeGreaterThan(0);
        expect(session.meter.totals.toolCalls).toBeGreaterThanOrEqual(2);

        // (d) Relatório do agente menciona o worker e o verifier.
        expect(result.finalText.toLowerCase()).toContain('worker');
      } finally {
        await session.dispose();
      }
    },
    { timeout: 900_000 },
  );

  test(
    'S5-nano em guided (auto): search_files/read_file/edit_file strict sem 400 e raciocínio aberto capturado',
    async () => {
      const workspace = tempDir('ninho-phase3-nano-e2e-');
      writeFileSync(join(workspace, 'glossario.txt'), 'alfa: primeira letra grega\nbeta: segunda letra grega\n', 'utf8');

      const client = new MaritacaClient({ apiKey: API_KEY, baseUrl: DEFAULT_CONFIG.baseUrl });
      const sessionId = 's_e2e_phase3_nano';
      const reasoningChunks: string[] = [];
      const textChunks: string[] = [];

      const session = new AgentSession({
        config: {
          ...DEFAULT_CONFIG,
          apiKey: API_KEY,
          model: 'S5-nano',
          reasoningEffort: 'low',
          trust: 'full',
        },
        workspaceDir: workspace,
        sessionId,
        client,
        hand: createLocalHand({ workspaceDir: workspace, sessionDir: join(workspace, '.ninho', 'sessions', sessionId) }),
        interactive: false,
        disableBridge: true,
        callbacks: {
          onReasoningTextDelta: (delta) => reasoningChunks.push(delta),
          onTextDelta: (delta) => textChunks.push(delta),
        },
      });

      try {
        // Auto: S5-nano + effort low → perfil guided.
        expect(session.currentProfile).toBe('guided');

        const result = await session.runTurn(
          'No workspace há glossario.txt. Use search_files para achar a linha "alfa", depois read_file para ler o arquivo inteiro, ' +
            'e edit_file para trocar "alfa: primeira" por "ALFA-primeira" (apenas essa ocorrência). ' +
            'Confirme relendo o arquivo com read_file e termine com um resumo de uma linha.',
        );

        // Zero 400: o turno completou e a edição REAL aconteceu no disco.
        expect(readFileSync(join(workspace, 'glossario.txt'), 'utf8')).toContain('ALFA-primeira');
        expect(result.toolsExecuted).toBeGreaterThanOrEqual(3);

        // Raciocínio aberto do S5-nano chegou por `reasoning_text`.
        expect(reasoningChunks.join('').length).toBeGreaterThan(0);
        expect(textChunks.join('').length).toBeGreaterThan(0);

        // Nenhum erro de API no log de eventos.
        const events = session.store.readEvents();
        expect(events.some((e) => e.type === 'api_error')).toBe(false);
      } finally {
        await session.dispose();
      }
    },
    { timeout: 600_000 },
  );
});
void mkdirSync;
