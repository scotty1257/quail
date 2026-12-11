import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { doctorReport, runDoctor } from '../src/doctor';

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
    const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9', configIssues: [] };
    const by = Object.fromEntries(
      (await runDoctor(config, { tty: { isTTY: true, columns: 100 } })).map((c) => [c.name, c]),
    );
    expect(by['NVIDIA NIM']).toMatchObject({ status: 'fail', detail: 'NVIDIA rejected this key' });
    expect(by['NVIDIA NIM'].fix).toContain('quail setup nvidia');
  });

  it('reports an unreachable server and config issues without throwing', async () => {
    noHostedKeys();
    const config = {
      ...structuredClone(DEFAULTS),
      host: 'http://127.0.0.1:9',
      configIssues: [{ path: 'ui.mosue', message: 'unknown setting' }],
    };
    const checks = await runDoctor(config, { tty: { isTTY: true, columns: 100 } });
    const by = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(by['Node.js'].status).toBe('ok');
    expect(by.Ollama.status).toBe('fail');
    expect(by.Ollama.fix).toContain('ollama serve');
    expect(by.Terminal.status).toBe('ok');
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
    const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9', configIssues: [] };
    const checks = await runDoctor(config, { tty: { isTTY: true, columns: 100 } });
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
      await modelChecks({ ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9', configIssues: [] });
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
      const config = { ...structuredClone(DEFAULTS), host: 'http://127.0.0.1:9', configIssues: [] };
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
