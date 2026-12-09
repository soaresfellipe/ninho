import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PwshHand } from '../../src/hands/pwsh.ts';

async function poll(probe: () => Promise<boolean>, tries: number, delayMs: number): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (await probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

// A PwshHand é a hand nativa exclusiva do Windows (no POSIX o loop usa
// BashHand): todo o bloco só tem significado com pwsh disponível.
describe.skipIf(process.platform !== 'win32')('PwshHand (PowerShell 7 nativo no Windows)', () => {
  let tmp: string;
  let hand: PwshHand;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'ninho-pwsh-'));
    process.env.MARITACA_API_KEY = 'test-key-never-leak';
    hand = new PwshHand({ workspaceDir: tmp });
  });

  afterAll(async () => {
    delete process.env.MARITACA_API_KEY;
    await rm(tmp, { recursive: true, force: true });
  });

  test('captura stdout com caracteres PT-BR (UTF-8 limpo)', async () => {
    const result = await hand.execute("Write-Output 'ação café coração Sabiá-5 çãõ'");
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('ação café coração Sabiá-5 çãõ');
    expect(result.output).not.toContain('Ã§');
    expect(result.timedOut).toBe(false);
  });

  test('captura stderr combinada e exit code não-zero', async () => {
    const result = await hand.execute("[Console]::Error.WriteLine('erro-stderr-boom'); exit 3");
    expect(result.exitCode).toBe(3);
    expect(result.output).toContain('erro-stderr-boom');
  });

  test('usa cwd do workspace', async () => {
    const result = await hand.execute('Write-Output (Get-Location).Path');
    expect(result.output.trim().toLowerCase()).toBe(tmp.toLowerCase());
  });

  test('não expõe MARITACA_API_KEY no ambiente do subprocesso', async () => {
    const result = await hand.execute('Write-Output "KEY=[$env:MARITACA_API_KEY]"');
    expect(result.output).toContain('KEY=[]');
    expect(result.output).not.toContain('test-key-never-leak');
  });

  test('clamp de timeout não quebra comandos instantâneos', async () => {
    const result = await hand.execute('Write-Output ok', { timeoutS: 0 });
    expect(result.exitCode).toBe(0);
  });

  test('streaming incremental via onOutput', async () => {
    const chunks: string[] = [];
    const result = await hand.execute('Write-Output stream-pt', { onOutput: (chunk) => chunks.push(chunk) });
    expect(result.output).toContain('stream-pt');
    expect(chunks.join('')).toContain('stream-pt');
  });

  test('AbortSignal cancela e mata o processo', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const started = Date.now();
    const result = await hand.execute('Start-Sleep -Seconds 30', { signal: controller.signal });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  test(
    'timeout mata a ÁRVORE de processos (filho Start-Process também morre)',
    async () => {
      const pidFile = path.join(tmp, 'child-pid.txt');

      // O filho grava o próprio PID e dorme; o pai também dorme até o timeout.
      const childScript = `Set-Content -LiteralPath '${pidFile.replace(/'/g, "''")}' -Value $PID; Start-Sleep -Seconds 30`;
      const encoded = Buffer.from(childScript, 'utf16le').toString('base64');
      const parentCommand =
        `$p = Start-Process pwsh -ArgumentList '-NoProfile','-EncodedCommand','${encoded}' -PassThru; ` +
        'Start-Sleep -Seconds 30';

      const started = Date.now();
      const result = await hand.execute(parentCommand, { timeoutS: 5 });
      const elapsed = Date.now() - started;

      expect(result.timedOut).toBe(true);
      expect(elapsed).toBeLessThan(8_000);

      const pidText = await poll(async () => {
        try {
          return (await readFile(pidFile, 'utf8')).trim().length > 0;
        } catch {
          return false;
        }
      }, 20, 250);
      expect(pidText).toBe(true);

      const childPid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
      expect(Number.isFinite(childPid)).toBe(true);

      // O filho deve morrer junto com o pai (taskkill /T /F).
      const childGone = await poll(async () => {
        const check = await hand.execute(
          `if (Get-Process -Id ${childPid} -ErrorAction SilentlyContinue) { 'alive' } else { 'gone' }`,
        );
        return check.output.includes('gone');
      }, 10, 300);
      expect(childGone).toBe(true);
    },
    { timeout: 40_000 },
  );

  test('offload de saída gigante para disco com head + tail + caminho', async () => {
    const bigHand = new PwshHand({ workspaceDir: tmp, sessionDir: tmp, maxOutputChars: 2_000 });
    const result = await bigHand.execute('1..150 | ForEach-Object { "linha-$_-" + ("x" * 60) }');
    expect(result.offloadedTo).toBeDefined();
    expect(result.output.length).toBeLessThanOrEqual(2_300);
    expect(result.output).toContain('linha-1-');
    expect(result.output).toContain('linha-150-');
    expect(result.output).toContain(result.offloadedTo!);

    const full = await readFile(result.offloadedTo!, 'utf8');
    expect(full).toContain('linha-1-');
    expect(full).toContain('linha-150-');
    expect(full.length).toBeGreaterThan(9_000);
    await stat(result.offloadedTo!); // arquivo existe
  });
});
