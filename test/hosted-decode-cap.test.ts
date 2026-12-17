import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/**
 * watchdog.maxTokens guards the local model, where a runaway think burns minutes of the Mac's decode time. A hosted
 * model thinks fast and long on purpose: an 8192-token cap cut off its reasoning and ended turns with "hit the
 * 8192-token limit while thinking again — stopped". Hosted requests now go without the cap.
 */

const HOSTED = 'https://hosted.example';
const hosted = new FakeOpenAI('openai');
const local = new FakeOpenAI('llama');

beforeAll(async () => {
  await hosted.start();
  await local.start();
});
afterAll(() => {
  hosted.close();
  local.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  hosted.reset();
  local.reset();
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

async function session(model: string) {
  const { createSession } = await import('../src/modes');
  const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false };
  config.providers = {
    ...config.providers,
    hosted: { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' },
    mylocal: { kind: 'llama-server', baseUrl: `${local.base}/v1` },
  };
  setProviders(config.providers);
  return createSession({ config, mode: 'chat', cwd: mkdtempSync(join(tmpdir(), 'quail-cap-')), model });
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

const chats = (f: FakeOpenAI) => f.requests.filter((r) => Array.isArray(r.messages));

describe('the decode cap', () => {
  it('is not sent to a hosted model', async () => {
    hosted.script = [{ content: 'hello' }];
    await run(await session('hosted/m1'), 'hi');
    expect(chats(hosted)).toHaveLength(1);
    expect(chats(hosted)[0]).not.toHaveProperty('max_tokens');
  });

  it('is still sent to a local model', async () => {
    local.script = [{ content: 'hello' }];
    await run(await session('mylocal/m1'), 'hi');
    expect(chats(local)[0].max_tokens).toBe(DEFAULTS.watchdog.maxTokens);
  });

  it("names the provider's limit, not quail's, when a hosted model runs out while thinking", async () => {
    hosted.script = [
      { thinking: 'hmm', content: '', doneReason: 'length' },
      { thinking: 'hmm', content: '', doneReason: 'length' },
    ];
    const evs = await run(await session('hosted/m1'), 'hi');
    const notices = evs.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text);
    expect(notices.some((t) => /output limit while thinking/.test(t))).toBe(true);
    expect(notices.some((t) => /8192/.test(t))).toBe(false);
  });
});
