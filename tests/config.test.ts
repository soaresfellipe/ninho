import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_CONFIG,
  ensureSessionDir,
  loadConfig,
  parseConfigFile,
  redactConfig,
  resolveEffectiveModel,
} from '../src/config.ts';

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ninho-config-test-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const CLEAN_ENV: NodeJS.ProcessEnv = {};

describe('loadConfig — precedência', () => {
  test('só defaults quando não há global, projeto, env nem overrides', () => {
    const cfg = loadConfig({ cwd: makeTempRoot(), homeDir: makeTempRoot(), env: CLEAN_ENV });
    expect(cfg).toEqual(DEFAULT_CONFIG);
  });

  test('arquivo global sobrepõe defaults', () => {
    const home = makeTempRoot();
    mkdirSync(join(home, '.ninho'));
    writeFileSync(
      join(home, '.ninho', 'config.json'),
      JSON.stringify({ model: 'S5-nano', reasoningEffort: 'medium' }),
    );
    const cfg = loadConfig({ cwd: makeTempRoot(), homeDir: home, env: CLEAN_ENV });
    expect(cfg.model).toBe('S5-nano');
    expect(cfg.reasoningEffort).toBe('medium');
    expect(cfg.trust).toBe(DEFAULT_CONFIG.trust);
  });

  test('arquivo do projeto sobrepõe o global', () => {
    const home = makeTempRoot();
    const cwd = makeTempRoot();
    mkdirSync(join(home, '.ninho'));
    mkdirSync(join(cwd, '.ninho'));
    writeFileSync(join(home, '.ninho', 'config.json'), JSON.stringify({ model: 'S5-nano' }));
    writeFileSync(join(cwd, '.ninho', 'config.json'), JSON.stringify({ model: 'sabiazinho-4' }));
    const cfg = loadConfig({ cwd, homeDir: home, env: CLEAN_ENV });
    expect(cfg.model).toBe('sabiazinho-4');
  });

  test('env sobrepõe arquivos', () => {
    const home = makeTempRoot();
    const cwd = makeTempRoot();
    mkdirSync(join(cwd, '.ninho'));
    writeFileSync(join(cwd, '.ninho', 'config.json'), JSON.stringify({ model: 'S5-nano' }));
    const cfg = loadConfig({
      cwd,
      homeDir: home,
      env: {
        ...CLEAN_ENV,
        MARITACA_API_KEY: 'sk-test-123',
        MARITACA_BASE_URL: 'https://example.invalid/api',
        NINHO_MODEL: 'S5',
        NINHO_EFFORT: 'low',
        NINHO_TRUST: 'full',
        NINHO_PROFILE: 'guided',
      },
    });
    expect(cfg.apiKey).toBe('sk-test-123');
    expect(cfg.baseUrl).toBe('https://example.invalid/api');
    expect(cfg.model).toBe('S5');
    expect(cfg.reasoningEffort).toBe('low');
    expect(cfg.trust).toBe('full');
    expect(cfg.profile).toBe('guided');
  });

  test('overrides de CLI sobrepõem tudo', () => {
    const cwd = makeTempRoot();
    mkdirSync(join(cwd, '.ninho'));
    writeFileSync(join(cwd, '.ninho', 'config.json'), JSON.stringify({ model: 'S5-nano' }));
    const cfg = loadConfig({
      cwd,
      homeDir: makeTempRoot(),
      env: { ...CLEAN_ENV, NINHO_MODEL: 'S5' },
      overrides: { model: 'sabia-4-thinking', reasoningEffort: 'max' },
    });
    expect(cfg.model).toBe('sabia-4-thinking');
    expect(cfg.reasoningEffort).toBe('max');
  });

  test('arquivo de config corrompido é ignorado, não derruba o carregamento', () => {
    const cwd = makeTempRoot();
    mkdirSync(join(cwd, '.ninho'));
    writeFileSync(join(cwd, '.ninho', 'config.json'), '{ isto não é json ]');
    const cfg = loadConfig({ cwd, homeDir: makeTempRoot(), env: CLEAN_ENV });
    expect(cfg.model).toBe(DEFAULT_CONFIG.model);
  });
});

describe('parseConfigFile — validação', () => {
  test('rejeita valores inválidos mantendo só o que é seguro', () => {
    const parsed = parseConfigFile({
      model: 42,
      reasoningEffort: 'ultra',
      trust: 'yolo',
      defaultTimeoutS: 999_999,
      maxOutputChars: 10,
      apiKey: 'sk-real-key',
      unknownKey: 'ignored',
    });
    expect(parsed.model).toBeUndefined();
    expect(parsed.reasoningEffort).toBeUndefined();
    expect(parsed.trust).toBeUndefined();
    expect(parsed.defaultTimeoutS).toBeUndefined();
    expect(parsed.maxOutputChars).toBeUndefined();
    expect(parsed.apiKey).toBe('sk-real-key');
  });

  test('JSON não-objeto resulta em config vazio', () => {
    expect(parseConfigFile('["array"]')).toEqual({});
    expect(parseConfigFile(null)).toEqual({});
    expect(parseConfigFile(7)).toEqual({});
  });
});

describe('flexFallback / flexMaxRetries — config, env e overrides', () => {
  test('defaults: fallback true, 4 retentativas', () => {
    const cfg = loadConfig({ cwd: makeTempRoot(), homeDir: makeTempRoot(), env: CLEAN_ENV });
    expect(cfg.flexFallback).toBe(true);
    expect(cfg.flexMaxRetries).toBe(4);
  });

  test('arquivo de config aceita flexFallback e flexMaxRetries', () => {
    const cwd = makeTempRoot();
    mkdirSync(join(cwd, '.ninho'));
    writeFileSync(
      join(cwd, '.ninho', 'config.json'),
      JSON.stringify({ flexFallback: false, flexMaxRetries: 2 }),
    );
    const cfg = loadConfig({ cwd, homeDir: makeTempRoot(), env: CLEAN_ENV });
    expect(cfg.flexFallback).toBe(false);
    expect(cfg.flexMaxRetries).toBe(2);
  });

  test('env NINHO_FLEX_FALLBACK sobrepõe arquivo', () => {
    const cwd = makeTempRoot();
    mkdirSync(join(cwd, '.ninho'));
    writeFileSync(join(cwd, '.ninho', 'config.json'), JSON.stringify({ flexFallback: true }));
    const cfg = loadConfig({
      cwd,
      homeDir: makeTempRoot(),
      env: { ...CLEAN_ENV, NINHO_FLEX_FALLBACK: 'false', NINHO_FLEX_MAX_RETRIES: '6' },
    });
    expect(cfg.flexFallback).toBe(false);
    expect(cfg.flexMaxRetries).toBe(6);
  });

  test('valores inválidos são ignorados (defaults prevalecem)', () => {
    const cfg = loadConfig({
      cwd: makeTempRoot(),
      homeDir: makeTempRoot(),
      env: { ...CLEAN_ENV, NINHO_FLEX_FALLBACK: 'talvez', NINHO_FLEX_MAX_RETRIES: '99' },
    });
    expect(cfg.flexFallback).toBe(true);
    expect(cfg.flexMaxRetries).toBe(4);
  });

  test('overrides de CLI têm precedência máxima', () => {
    const cfg = loadConfig({
      cwd: makeTempRoot(),
      homeDir: makeTempRoot(),
      env: { ...CLEAN_ENV, NINHO_FLEX_FALLBACK: 'true' },
      overrides: { flexFallback: false, flexMaxRetries: 0 },
    });
    expect(cfg.flexFallback).toBe(false);
    expect(cfg.flexMaxRetries).toBe(0);
  });
});

describe('redactConfig', () => {
  test('substitui a apiKey e preserva o restante', () => {
    const cfg = loadConfig({
      cwd: makeTempRoot(),
      homeDir: makeTempRoot(),
      env: { ...CLEAN_ENV, MARITACA_API_KEY: 'sk-super-secret' },
    });
    const redacted = redactConfig(cfg);
    expect(redacted.apiKey).toBe('[REDACTED]');
    expect(JSON.stringify(redacted)).not.toContain('sk-super-secret');
    expect(redacted.model).toBe(cfg.model);
    expect(redacted.baseUrl).toBe(cfg.baseUrl);
    expect(redacted.reasoningEffort).toBe(cfg.reasoningEffort);
  });

  test('config sem chave serializa sem placeholder falsificado', () => {
    const cfg = loadConfig({ cwd: makeTempRoot(), homeDir: makeTempRoot(), env: CLEAN_ENV });
    const redacted = redactConfig(cfg);
    expect(redacted.apiKey).toBe('');
    expect(JSON.stringify(redacted)).not.toContain('[REDACTED]');
  });
});

describe('resolveEffectiveModel — BR-SP', () => {
  test('aplica sufixo -br-sp nos modelos com variante', () => {
    expect(resolveEffectiveModel('S5', true)).toBe('S5-br-sp');
    expect(resolveEffectiveModel('S5-nano', true)).toBe('S5-nano-br-sp');
    expect(resolveEffectiveModel('sabia-4-thinking', true)).toBe('sabia-4-thinking-br-sp');
  });

  test('alinhado com enforceBrSpModel: TODA a família recebe o sufixo', () => {
    expect(resolveEffectiveModel('sabia-4', true)).toBe('sabia-4-br-sp');
    expect(resolveEffectiveModel('sabiazinho-4', true)).toBe('sabiazinho-4-br-sp');
  });

  test('não duplica sufixo', () => {
    expect(resolveEffectiveModel('S5-br-sp', true)).toBe('S5-br-sp');
    expect(resolveEffectiveModel('sabia-4-br-sp', true)).toBe('sabia-4-br-sp');
  });

  test('sem --br-sp o modelo passa intacto', () => {
    expect(resolveEffectiveModel('S5', false)).toBe('S5');
    expect(resolveEffectiveModel('S5-br-sp', false)).toBe('S5-br-sp');
  });
});

describe('ensureSessionDir', () => {
  test('cria .ninho/sessions/<id> dentro do workspace e retorna caminho absoluto', () => {
    const workspace = makeTempRoot();
    const dir = ensureSessionDir(workspace, 'sess-abc_123');
    expect(dir.startsWith(workspace)).toBe(true);
    expect(dir.endsWith(join('.ninho', 'sessions', 'sess-abc_123'))).toBe(true);
    expect(existsSync(dir)).toBe(true);
  });

  test('rejeita path traversal e nomes inválidos', () => {
    const workspace = makeTempRoot();
    expect(() => ensureSessionDir(workspace, '../escape')).toThrow();
    expect(() => ensureSessionDir(workspace, 'a/b')).toThrow();
    expect(() => ensureSessionDir(workspace, '')).toThrow();
  });
});

// -- Fase 4: mcpServers / skillsEnabled / builtInSkillsDir --------------------

describe('config — mcpServers e skills', () => {
  test('defaults: mcpServers vazio, skillsEnabled true, sem builtInSkillsDir', () => {
    const cfg = loadConfig({ cwd: makeTempRoot(), homeDir: makeTempRoot(), env: CLEAN_ENV });
    expect(cfg.mcpServers).toEqual({});
    expect(cfg.skillsEnabled).toBe(true);
    expect(cfg.builtInSkillsDir).toBeUndefined();
  });

  test('parseConfigFile aceita mcpServers/skillsEnabled/builtInSkillsDir e ignora mapa inválido', () => {
    const parsed = parseConfigFile({
      mcpServers: {
        echo: { transport: 'stdio', command: 'bun', args: ['run', 'srv.ts'], env: { TOKEN: 'x' } },
        http: { transport: 'http', url: 'https://mcp.example/sse', headers: { Authorization: 'Bearer t' } },
      },
      skillsEnabled: false,
      builtInSkillsDir: '/custom/skills',
    });
    expect(Object.keys(parsed.mcpServers ?? {}).sort()).toEqual(['echo', 'http']);
    expect(parsed.skillsEnabled).toBe(false);
    expect(parsed.builtInSkillsDir).toBe('/custom/skills');

    const invalid = parseConfigFile({ mcpServers: { ruim: { transport: 'stdio' } } });
    expect(invalid.mcpServers).toBeUndefined();
  });

  test('mesclagem por servidor: projeto sobrepõe só o servidor de mesmo nome', () => {
    const home = makeTempRoot();
    const cwd = makeTempRoot();
    mkdirSync(join(home, '.ninho'));
    mkdirSync(join(cwd, '.ninho'));
    writeFileSync(
      join(home, '.ninho', 'config.json'),
      JSON.stringify({
        mcpServers: {
          shared: { transport: 'stdio', command: 'global-cmd' },
          soGlobal: { transport: 'stdio', command: 'so-global' },
        },
      }),
    );
    writeFileSync(
      join(cwd, '.ninho', 'config.json'),
      JSON.stringify({
        mcpServers: {
          shared: { transport: 'stdio', command: 'projeto-cmd', args: ['--x'] },
          soProjeto: { transport: 'http', url: 'http://127.0.0.1:9/mcp' },
        },
      }),
    );
    const cfg = loadConfig({ cwd, homeDir: home, env: CLEAN_ENV });
    expect(Object.keys(cfg.mcpServers).sort()).toEqual(['shared', 'soGlobal', 'soProjeto']);
    const shared = cfg.mcpServers['shared'];
    expect(shared && 'command' in shared ? shared.command : undefined).toBe('projeto-cmd');
  });

  test('redactConfig redai env/headers secret-like dentro de mcpServers', () => {
    const cfg = loadConfig({
      cwd: makeTempRoot(),
      homeDir: makeTempRoot(),
      env: CLEAN_ENV,
      overrides: {
        mcpServers: {
          stdio1: {
            transport: 'stdio',
            command: 'cmd',
            env: { API_KEY: 'sk-um', GH_TOKEN: 'ghp-x', NORMAL: 'visível' },
          },
          http1: {
            transport: 'http',
            url: 'https://mcp.example/sse',
            headers: { Authorization: 'Bearer secreto', Accept: 'application/json' },
          },
        },
      },
    });
    const redacted = redactConfig(cfg);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain('sk-um');
    expect(serialized).not.toContain('ghp-x');
    expect(serialized).not.toContain('Bearer secreto');
    const stdio = redacted.mcpServers['stdio1'];
    expect(stdio && 'env' in stdio && stdio.env ? stdio.env['API_KEY'] : undefined).toBe('[REDACTED]');
    expect(stdio && 'env' in stdio && stdio.env ? stdio.env['GH_TOKEN'] : undefined).toBe('[REDACTED]');
    expect(stdio && 'env' in stdio && stdio.env ? stdio.env['NORMAL'] : undefined).toBe('visível');
    const http = redacted.mcpServers['http1'];
    expect(
      http && 'headers' in http && http.headers ? http.headers['Authorization'] : undefined,
    ).toBe('[REDACTED]');
    expect(http && 'headers' in http && http.headers ? http.headers['Accept'] : undefined).toBe(
      'application/json',
    );
  });
});
