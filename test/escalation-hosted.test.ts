import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, isHosted, setProviders } from '../src/llm/providers';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/**
 * A hosted model whose turn keeps failing is never handed to a local heavy model: the author picked the hosted model
 * on purpose (quail web has no local model at all), and a local "heavier" one is a step down from it, not up.
 */

const HOSTED = 'https://hosted.example';
const ollama = new FakeOllama();
const hosted = new FakeOpenAI('openai');

beforeAll(async () => {
  await ollama.start();
  await hosted.start();
});
afterAll(() => {
  ollama.close();
  hosted.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  ollama.reset();
  hosted.script = [];
  hosted.requests = [];
  setProviders({ ...DEFAULT_PROVIDERS, hosted: { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' } });
  // The hosted provider's address goes to the fake server on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return real(url.startsWith(HOSTED) ? hosted.base + url.slice(HOSTED.length) : input, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function config(heavy: string): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 2,
    // These tests are about the handover; a consult (the default) is test/consult.test.ts's.
    escalation: 'handover',
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'hosted/m1', chat: 'hosted/m1', heavy, fast: 'hosted/m1' },
  };
}

async function session(heavy: string) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-hosted-'));
  return createSession({ config: config(heavy), mode: 'code', cwd, model: 'hosted/m1' });
}

async function collect(gen: AsyncGenerator<AgentEvent>) {
  const evs: AgentEvent[] = [];
  for await (const e of gen) evs.push(e);
  return evs;
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const failing = [call('read_file', { path: 'missing1.txt' }), call('read_file', { path: 'missing2.txt' })];
const run = (s: Awaited<ReturnType<typeof session>>) =>
  collect(s.run('look around', { signal: new AbortController().signal, approve: async () => 'yes' as const }));
const models = () => hosted.requests.map((r) => r.model);

describe('escalation from a hosted model', () => {
  it('tells hosted models from local ones', () => {
    expect(isHosted('hosted/m1')).toBe(true);
    expect(isHosted('big')).toBe(false);
    expect(isHosted('local/ornith-35b-gguf')).toBe(false);
  });

  it('never hands a failing turn to a local heavy model', async () => {
    const s = await session('big');
    expect(s.mayEscalateTo('big')).toBe(false);
    expect(s.mayEscalateTo('hosted/m2')).toBe(true);
    hosted.script = [...failing, { content: 'done' }];
    const evs = await run(s);
    expect(evs.some((e) => e.type === 'escalated')).toBe(false);
    expect(ollama.requests).toHaveLength(0);
    expect(models()).toEqual(['m1', 'm1', 'm1']);
  });

  it('never retries an empty reply on a local heavy model', async () => {
    const s = await session('big');
    hosted.script = [{ content: '' }];
    const evs = await run(s);
    expect(evs.some((e) => e.type === 'escalated')).toBe(false);
    expect(ollama.requests).toHaveLength(0);
    const notice = evs.find((e): e is Extract<AgentEvent, { type: 'notice' }> => e.type === 'notice');
    expect(notice?.text).toBe(
      'hosted/m1 sent an empty reply. Send your message again, or try another model with /model.',
    );
  });

  it('still hands a failing turn to a hosted heavy model', async () => {
    const s = await session('hosted/m2');
    hosted.script = [...failing, { content: 'done' }];
    const evs = await run(s);
    expect(evs.find((e) => e.type === 'escalated')).toMatchObject({ from: 'hosted/m1', to: 'hosted/m2' });
    expect(models()).toEqual(['m1', 'm1', 'm2']);
  });
});
