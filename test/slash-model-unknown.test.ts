import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import type { OfferedModels } from '../src/interaction/modellist';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { MODEL_NAME_CHECK_MS } from '../src/interaction/slash/model';

/** A host whose model list is `offered`, recording what `/model` says and whether the status line was refreshed. */
function setup(offered: OfferedModels | Error) {
  const config = structuredClone(DEFAULTS);
  const s = { config, mode: 'chat', model: config.models.chat, egress: {} };
  const said: [string, string | undefined][] = [];
  const refresh = vi.fn();
  const host = {
    session: () => s,
    busy: () => false,
    refresh,
    notice: (t: string, tone?: string) => said.push([t, tone]),
    offeredModels: async () => {
      if (offered instanceof Error) throw offered;
      return offered;
    },
  } as unknown as CommandHost;
  return { host, s, said, refresh, before: s.model };
}

describe('/model with a name', () => {
  beforeEach(() => vi.stubEnv('OPENROUTER_API_KEY', ''));

  it('refuses a word no list offers, lists what exists and keeps the current model', async () => {
    const { host, s, said, refresh, before } = setup({ ids: ['ornith-1.5', 'local/tiny'] });
    await runCommand(host, '/model orinth');
    expect(s.model).toBe(before);
    expect(refresh).not.toHaveBeenCalled();
    expect(said).toHaveLength(1);
    expect(said[0][1]).toBe('warn');
    expect(said[0][0]).toContain('No model called "orinth"');
    expect(said[0][0]).toContain('Available: ornith-1.5, local/tiny');
  });

  it('refuses `list` instead of treating it as a model', async () => {
    const { host, s, said, before } = setup({ ids: [] });
    await runCommand(host, '/model list');
    expect(s.model).toBe(before);
    expect(said[0][1]).toBe('warn');
    expect(said[0][0]).toContain('No models are installed or configured');
  });

  it.each(['ornith-1.5', 'local/tiny', 'openrouter/qwen/x'])('switches to the offered model %s', async (name) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { host, s, said } = setup({ ids: ['ornith-1.5', 'local/tiny', 'openrouter/qwen/x'] });
    await runCommand(host, `/model ${name}`);
    expect(s.model).toBe(name);
    expect(said.at(-1)?.[1]).toBe('ok');
  });

  it('switches back to the heavy or a mode default without asking the list', async () => {
    const { host, s } = setup({ ids: [] });
    await runCommand(host, `/model ${DEFAULTS.models.heavy}`);
    expect(s.model).toBe(DEFAULTS.models.heavy);
  });

  it('goes through with a warning when the list could not be read in full', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { host, s, said } = setup({ ids: [], incomplete: true });
    await runCommand(host, '/model openrouter/maybe');
    expect(s.model).toBe('openrouter/maybe');
    expect(said.some(([t, tone]) => tone === 'warn' && /Couldn't check/.test(t))).toBe(true);
  });
});

describe('/model with a name that is a spelling of a listed one', () => {
  beforeEach(() => vi.stubEnv('OPENROUTER_API_KEY', 'sk-test'));

  it('accepts an untagged Ollama name when the :latest one is installed', async () => {
    const { host, s } = setup({ ids: ['qwen3:latest'] });
    await runCommand(host, '/model qwen3');
    expect(s.model).toBe('qwen3');
  });

  it.each(['online', 'nitro', 'floor', 'free'])('accepts an OpenRouter :%s variant of a listed model', async (v) => {
    const { host, s } = setup({ ids: ['openrouter/openai/gpt-4o'] });
    await runCommand(host, `/model openrouter/openai/gpt-4o:${v}`);
    expect(s.model).toBe(`openrouter/openai/gpt-4o:${v}`);
  });

  it('still refuses a name no spelling of which is listed', async () => {
    const { host, s, before } = setup({ ids: ['qwen3:latest', 'openrouter/openai/gpt-4o'] });
    await runCommand(host, '/model qwen4');
    await runCommand(host, '/model openrouter/openai/gpt-5:online');
    expect(s.model).toBe(before);
  });

  it('lets the name through with a warning when the list is slow', async () => {
    vi.useFakeTimers();
    try {
      const { host, s, said } = setup({ ids: [] });
      (host as unknown as { offeredModels: () => Promise<never> }).offeredModels = () => new Promise(() => {});
      const run = runCommand(host, '/model openrouter/slow/model');
      await vi.advanceTimersByTimeAsync(MODEL_NAME_CHECK_MS);
      await run;
      expect(s.model).toBe('openrouter/slow/model');
      expect(said.some(([t, tone]) => tone === 'warn' && /Couldn't check/.test(t))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
