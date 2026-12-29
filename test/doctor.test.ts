import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { doctorMarkdown, doctorReport, runDoctor } from '../src/doctor';
import { serveData } from '../src/engine/data';
import { cmdDoctor } from '../src/interaction/slash/general';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Keys from the developer's shell or saved credentials must not reach a real provider from a test. */
function noHostedKeys() {
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('NOUS_API_KEY', '');
  vi.stubEnv('QUAIL_CONFIG_DIR', '/nonexistent-quail-config');
}

/**
 * The defaults with nothing reachable: Ollama and quail's llama-server on port 9, where nothing listens, so no test
 * reaches a server running on this machine.
 */
function offline() {
  const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9', configIssues: [] };
  config.local.port = 9;
  config.providers = {
    ...config.providers,
    local: { kind: 'llama-server' as const, baseUrl: 'http://127.0.0.1:9/v1' },
  };
  return config;
}

/** offline(), with every role on an Ollama model. */
function onOllama() {
  const config = offline();
  for (const role of ['ask', 'chat', 'code', 'work', 'heavy', 'fast'] as const) config.models[role] = 'qwen3.5:4b';
  return config;
}

describe('doctor', () => {
  it('reports a rejected NVIDIA key with how to fix it', async () => {
    noHostedKeys();
    vi.stubEnv('NVIDIA_API_KEY', 'nvapi-bad');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).startsWith('https://integrate.api.nvidia.com/'))
          return new Response(JSON.stringify({ status: 403, title: 'Forbidden', detail: 'Authorization failed' }), {
            status: 403,
          });
        throw new Error('offline');
      }),
    );
    const config = offline();
    const by = Object.fromEntries(
      (await runDoctor(config, { tty: { isTTY: true, columns: 100 } })).map((c) => [c.name, c]),
    );
    expect(by['NVIDIA NIM']).toMatchObject({ status: 'fail', detail: 'NVIDIA rejected this key' });
    expect(by['NVIDIA NIM'].fix).toContain('quail setup nvidia');
  });

  it('reports an unreachable server and config issues without throwing', async () => {
    noHostedKeys();
    const config = { ...onOllama(), configIssues: [{ path: 'ui.mosue', message: 'unknown setting' }] };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-doctor-proj-'));
    const checks = await runDoctor(config, { tty: { isTTY: true, columns: 100 }, cwd });
    const by = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(by['Node.js'].status).toBe('ok');
    expect(by.Skills).toEqual({ name: 'Skills', status: 'ok', detail: 'none' });
    expect(by.Ollama.status).toBe('fail');
    expect(by.Ollama.fix).toContain('ollama serve');
    expect(by.Terminal.status).toBe('ok');
    const named = {
      name: 'Skills',
      status: 'warn' as const,
      detail: 'a\u001b[2Jb\u202Ec changed\n(d)',
      fix: 'Read \u202Eab',
    };
    expect(doctorReport([named])).toContain('abc changed\n(d)\n');
    expect(doctorReport([named])).toContain('→ Read ab');
    expect(doctorMarkdown([named])).toContain('abc changed\n(d)  \n  → Read ab');
    const text = doctorReport(checks);
    expect(text).toMatch(/✗ Ollama/);
    expect(text).toMatch(/\d+ problems?/);
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { thinkingCheck } from '../src/doctor/models';
import { diskUsage } from '../src/doctor/setup';
import { resetCalibrationCache, updateCalibration } from '../src/llm/calibration';

describe('the terminal check', () => {
  /** The checks a page's Health shows, from the engine it talks to. */
  const onHealth = async (config: ReturnType<typeof offline>) => {
    const ctx = { config, cwdOf: () => undefined, isLive: () => false, surface: () => 'web' as const };
    const served = await serveData(ctx, { kind: 'request', requestId: 'r', method: 'doctor.run', params: {} });
    if (!served.ok) throw new Error(served.error.message);
    return (served.result as { markdown: string }).markdown;
  };

  it('is left out of a page, which needs none, and stays in quail doctor', async () => {
    noHostedKeys();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const piped = await runDoctor(offline(), { tty: { isTTY: false } });
    expect(piped.find((c) => c.name === 'Terminal')?.detail).toContain('stdout is not a terminal');

    expect(await onHealth(offline())).not.toContain('Terminal');
    // /doctor typed in a page's conversation: its host has no terminal either.
    const say = vi.fn();
    const host = { session: () => ({ config: offline(), cwd: tmpdir() }), say };
    await cmdDoctor({ host } as unknown as Parameters<typeof cmdDoctor>[0]);
    expect(say.mock.calls[0][0]).toContain('**Node.js**');
    expect(say.mock.calls[0][0]).not.toContain('Terminal');
  });
});

describe('the project settings check', () => {
  const check = async (settings?: string, page = false) => {
    noHostedKeys();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const cwd = mkdtempSync(join(tmpdir(), 'quail-doctor-proj-'));
    if (settings !== undefined) {
      mkdirSync(join(cwd, '.quail'));
      writeFileSync(join(cwd, '.quail', 'settings.toml'), settings);
    }
    const checks = await runDoctor(offline(), { tty: null, ...(page ? { at: 'app' as const } : { cwd }) });
    return checks.find((c) => c.name === 'Project settings');
  };

  it('says what in the file doesn’t apply, without its values', async () => {
    const found = await check('[permissions]\naskNetworkAfterSecrets = true\n[models]\ncode = "fake"\n');
    expect(found).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(
        /settings\.toml, permissions\.askNetworkAfterSecrets \(line 2\) works only in your own config\.toml.* models \(line 3\) works only/,
      ),
    });
    expect(found?.detail).not.toContain('fake');
  });

  it('is ok for a right file, and left out without one or where no project is open', async () => {
    expect(await check('[permissions]\ndeny = ["read_file(a)"]\n')).toMatchObject({ status: 'ok' });
    expect(await check()).toBeUndefined();
    expect(await check(undefined, true)).toBeUndefined();
  });
});

describe('diskUsage', () => {
  it('adds up files under a directory', () => {
    const d = mkdtempSync(join(tmpdir(), 'qdu-'));
    mkdirSync(join(d, 'a'));
    writeFileSync(join(d, 'a', 'x'), 'x'.repeat(1000));
    writeFileSync(join(d, 'y'), 'y'.repeat(24));
    expect(diskUsage(d)).toBe(1024);
    expect(diskUsage(join(d, 'missing'))).toBe(0);
  });
});

describe('thinking check', () => {
  it('lists the models whose thinking quail keeps fixed, and only those', async () => {
    resetCalibrationCache();
    expect(thinkingCheck()).toBeUndefined();
    const now = new Date().toISOString();
    updateCalibration('gpt-oss:20b', (c) => ({ ...c, thinkToggle: { breaksCache: true, hits: 2, measuredAt: now } }));
    updateCalibration('ornith', (c) => ({ ...c, thinkToggle: { breaksCache: false, hits: 1, measuredAt: now } }));
    expect(thinkingCheck()).toEqual({
      name: 'Thinking',
      status: 'ok',
      detail: 'kept fixed for gpt-oss:20b (its template re-reads the prompt when thinking switches)',
    });
    noHostedKeys();
    const checks = await runDoctor(offline(), { tty: { isTTY: true, columns: 100 } });
    expect(checks.find((c) => c.name === 'Thinking')?.detail).toContain('gpt-oss:20b');
  });
});

describe('the model check', () => {
  it("doesn't hold the process open with its 5 s timer once the server has answered", async () => {
    const { modelChecks } = await import('../src/doctor/models');
    const timers: NodeJS.Timeout[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      const t = real(fn, ms);
      if (ms === 5000) timers.push(t);
      return t;
    }) as typeof setTimeout);
    try {
      await modelChecks(onOllama());
    } finally {
      spy.mockRestore();
    }
    expect(timers.length).toBeGreaterThan(0);
    for (const t of timers) expect(t.hasRef()).toBe(false);
  });

  it('passes a provider on this machine that has no key, and still fails a hosted one', async () => {
    const { modelChecks } = await import('../src/doctor/models');
    const { DEFAULT_PROVIDERS, setProviders } = await import('../src/llm/providers');
    vi.stubEnv('QUAIL_CONFIG_DIR', '/nonexistent-quail-config');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    setProviders({ ...DEFAULT_PROVIDERS, mlx: { baseUrl: 'http://127.0.0.1:8081/v1' } });
    try {
      const config = onOllama();
      config.models.heavy = 'mlx/m';
      config.models.fast = 'openrouter/x/y';
      const checks = await modelChecks(config);
      expect(checks.find((c) => c.name === 'Provider mlx')?.status).toBe('ok');
      expect(checks.find((c) => c.name === 'Provider openrouter')?.status).toBe('fail');
    } finally {
      setProviders(DEFAULT_PROVIDERS);
      vi.unstubAllEnvs();
    }
  });
});

describe("the check on quail's own llama-server", () => {
  /** A stand-in llama-server: /health answers `status`. */
  async function healthServer(status: number) {
    const { createServer } = await import('node:http');
    const server = createServer((_req, res) => {
      res.statusCode = status;
      res.end(status === 200 ? '{"status":"ok"}' : '{"error":{"message":"Loading model"}}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { server, port: (server.address() as { port: number }).port };
  }

  /** The defaults with [local] on `port` and its models folder, holding the default model, in a temp folder (created when `exists`). */
  function localConfig(port: number, exists = true) {
    const models = join(mkdtempSync(join(tmpdir(), 'quail-gguf-')), 'models');
    if (exists) {
      mkdirSync(join(models, 'ornith-35b-gguf'), { recursive: true });
      writeFileSync(join(models, 'ornith-35b-gguf', 'Ornith-1.5-35B-Q4_K_M.gguf'), 'x'.repeat(2000));
      writeFileSync(join(models, 'Other-9B.gguf'), 'x'.repeat(1000));
    }
    const config = offline();
    config.local = { ...config.local, port, models };
    config.providers = { ...config.providers, local: { kind: 'llama-server', baseUrl: `http://127.0.0.1:${port}/v1` } };
    return config;
  }

  it('passes a running server, its binary and its models folder, listing the models, naming the roles', async () => {
    const { localChecks } = await import('../src/doctor/local');
    const { server, port } = await healthServer(200);
    try {
      const by = Object.fromEntries(
        (await localChecks(localConfig(port), { findBin: () => '/opt/bin/llama-server' })).map((c) => [c.name, c]),
      );
      expect(by['llama-server']).toMatchObject({ status: 'ok', detail: '/opt/bin/llama-server' });
      expect(by['Local models']).toMatchObject({
        status: 'ok',
        detail: expect.stringMatching(/models · ornith-35b-gguf, Other-9B/),
      });
      expect(by['Local server']).toMatchObject({ status: 'ok', detail: expect.stringMatching(/running.*code/) });
    } finally {
      server.close();
    }
  });

  it('is fine with a stopped server that quail will start, and with one still loading', async () => {
    const { localChecks } = await import('../src/doctor/local');
    const stopped = await localChecks(localConfig(9), { findBin: () => '/opt/bin/llama-server' });
    expect(stopped.find((c) => c.name === 'Local server')).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('quail starts it'),
    });
    const { server, port } = await healthServer(503);
    try {
      const loading = await localChecks(localConfig(port), { findBin: () => '/opt/bin/llama-server' });
      expect(loading.find((c) => c.name === 'Local server')?.detail).toContain('loading');
    } finally {
      server.close();
    }
  });

  it('fails a missing binary or models folder with the fix, and a stopped server quail may not start', async () => {
    const { localChecks } = await import('../src/doctor/local');
    const by = Object.fromEntries(
      (await localChecks(localConfig(9, false), { findBin: () => undefined })).map((c) => [c.name, c]),
    );
    expect(by['llama-server']).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('brew install llama.cpp'),
    });
    expect(by['Local models']).toMatchObject({ status: 'fail', fix: expect.stringContaining('[local] models') });
    const manual = localConfig(9);
    manual.local.start = false;
    const checks = await localChecks(manual, { findBin: () => undefined });
    // Not starting it, quail needs neither the binary nor the file: only the server.
    expect(checks.map((c) => c.name)).toEqual(['Local server']);
    expect(checks[0]).toMatchObject({ status: 'fail', fix: expect.stringContaining('[local] start = true') });
  });

  it("fails a role whose local/… model isn't in the folder, naming the ones that are", async () => {
    const { localChecks } = await import('../src/doctor/local');
    const config = localConfig(9);
    config.models.fast = 'local/ornith-9b-gguf';
    const by = Object.fromEntries(
      (await localChecks(config, { findBin: () => '/opt/bin/llama-server' })).map((c) => [c.name, c]),
    );
    expect(by['Local models']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('fast: local/ornith-9b-gguf'),
      fix: expect.stringContaining('ornith-35b-gguf, Other-9B'),
    });
  });

  it('says which local models can see images, from the projector in their folder', async () => {
    const { localChecks } = await import('../src/doctor/local');
    const config = localConfig(9);
    writeFileSync(join(config.local.models, 'ornith-35b-gguf', 'mmproj-Ornith-1.5-35B-BF16.gguf'), 'x');
    const by = Object.fromEntries(
      (await localChecks(config, { findBin: () => '/opt/bin/llama-server' })).map((c) => [c.name, c]),
    );
    expect(by['Local models']).toMatchObject({
      status: 'ok',
      detail: expect.stringMatching(/ornith-35b-gguf \(vision\), Other-9B$/),
    });
  });

  it('warns when the running server started before a projector was added, saying to restart it', async () => {
    const { localChecks } = await import('../src/doctor/local');
    const { FakeOpenAI } = await import('./fake-openai');
    const f = new FakeOpenAI('llama');
    f.routerModels = [{ id: 'ornith-35b-gguf', status: 'loaded' }];
    await f.start();
    try {
      const config = localConfig(Number(new URL(f.base).port));
      writeFileSync(join(config.local.models, 'ornith-35b-gguf', 'mmproj-F16.gguf'), 'x');
      const by = Object.fromEntries(
        (await localChecks(config, { findBin: () => '/opt/bin/llama-server' })).map((c) => [c.name, c]),
      );
      expect(by['Local models']).toMatchObject({
        status: 'warn',
        detail: expect.stringContaining('ornith-35b-gguf (loaded)'),
        fix: expect.stringMatching(/^ornith-35b-gguf has a vision projector .*restart llama-server/),
      });
      f.routerModels = [{ id: 'ornith-35b-gguf', status: 'loaded', vision: true }];
      const after = await localChecks(config, { findBin: () => '/opt/bin/llama-server' });
      expect(after.find((c) => c.name === 'Local models')).toMatchObject({
        status: 'ok',
        detail: expect.stringContaining('ornith-35b-gguf (loaded, vision)'),
      });
    } finally {
      f.close();
    }
  });

  it('names every model whose projector the running server missed, in the plural', async () => {
    const { localChecks } = await import('../src/doctor/local');
    const { FakeOpenAI } = await import('./fake-openai');
    const f = new FakeOpenAI('llama');
    f.routerModels = [
      { id: 'ornith-35b-gguf', status: 'loaded' },
      { id: 'ornith-9b-gguf', status: 'unloaded' },
    ];
    await f.start();
    try {
      const config = localConfig(Number(new URL(f.base).port));
      writeFileSync(join(config.local.models, 'ornith-35b-gguf', 'mmproj-F16.gguf'), 'x');
      mkdirSync(join(config.local.models, 'ornith-9b-gguf'));
      writeFileSync(join(config.local.models, 'ornith-9b-gguf', 'Ornith-9B.gguf'), 'x');
      writeFileSync(join(config.local.models, 'ornith-9b-gguf', 'mmproj-F16.gguf'), 'x');
      const checks = await localChecks(config, { findBin: () => '/opt/bin/llama-server' });
      expect(checks.find((c) => c.name === 'Local models')?.fix).toMatch(
        /^ornith-35b-gguf and ornith-9b-gguf have vision projectors the running server didn't load/,
      );
    } finally {
      f.close();
    }
  });

  it('fails a single-model llama-server on the port, saying to stop it', async () => {
    const { localChecks } = await import('../src/doctor/local');
    const { FakeOpenAI } = await import('./fake-openai');
    const f = new FakeOpenAI('llama');
    f.singleModel = '/models/Ornith-1.5-35B-Q4_K_M.gguf';
    await f.start();
    try {
      const port = Number(new URL(f.base).port);
      const by = Object.fromEntries(
        (await localChecks(localConfig(port), { findBin: () => '/opt/bin/llama-server' })).map((c) => [c.name, c]),
      );
      expect(by['Local server']).toMatchObject({
        status: 'fail',
        detail: expect.stringContaining('serves one model (/models/Ornith-1.5-35B-Q4_K_M.gguf)'),
        fix: expect.stringContaining('pkill llama-server'),
      });
      expect(by['Local models']).toBeUndefined();
    } finally {
      f.close();
    }
  });

  it('checks nothing local when no role uses it, and leaves Ollama out when no role uses that', async () => {
    const { localChecks } = await import('../src/doctor/local');
    expect(await localChecks(onOllama())).toEqual([]);
    noHostedKeys();
    const checks = await runDoctor(offline(), { tty: { isTTY: true, columns: 100 } });
    expect(checks.map((c) => c.name)).not.toContain('Ollama');
    expect(checks.map((c) => c.name)).toContain('Local server');
    expect(checks.map((c) => c.name)).not.toContain('Provider local');
  });
});
