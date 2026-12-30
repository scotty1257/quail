import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { type ChatOptions, chatStream } from '../src/llm/client';
import { DEFAULT_PROVIDERS, type Provider, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/** What a request says of its conversation, so that a hosted model's cache is found again, and who is told nothing. */

const CLAUDE = 'openrouter/anthropic/claude-sonnet-5.5';
const KEY = '1f0c2b7e-0000-4000-8000-00000000c2b0';
const messages = [
  { role: 'system', content: 'You are quail.' },
  { role: 'user', content: 'hi' },
];

afterEach(() => {
  vi.unstubAllGlobals();
  setProviders(DEFAULT_PROVIDERS);
});

/** The one chat request `o` makes, byte for byte. `provider` replaces settings of the named providers. */
async function sentBody(o: Partial<ChatOptions>, providers: Record<string, Partial<Provider>> = {}): Promise<string> {
  const openrouter = { ...DEFAULT_PROVIDERS.openrouter, apiKey: 'test-key', ...providers.openrouter };
  const llama: Provider = { kind: 'llama-server', baseUrl: 'http://llama.test/v1' };
  const vllm: Provider = { baseUrl: 'http://vllm.test/v1', apiKey: 'test-key' };
  setProviders({ ...DEFAULT_PROVIDERS, openrouter, llama, vllm });
  const bodies: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/chat') {
      bodies.push(String(init?.body));
      return new Response(`${JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true })}\n`);
    }
    if (!path.endsWith('/chat/completions')) return new Response('{}', { status: 404 });
    bodies.push(String(init?.body));
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const { signal } = new AbortController();
  for await (const _ of chatStream('http://ollama.test', {
    model: CLAUDE,
    messages,
    carries: undefined,
    holdsMoney: false,
    signal,
    ...o,
  }));
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

/** What quail sent before it knew of caches, for a request with nothing but a model and messages. */
const plain = (model: string, more = '') =>
  `{"model":"${model}","messages":[{"role":"system","content":"You are quail."},{"role":"user","content":"hi"}],"stream":true,"stream_options":{"include_usage":true}${more}}`;

describe('a request of a conversation, through OpenRouter', () => {
  it('names the conversation and asks Claude to cache it', async () => {
    const cached = `,"session_id":"${KEY}","cache_control":{"type":"ephemeral"}`;
    expect(await sentBody({ cacheKey: KEY })).toBe(plain('anthropic/claude-sonnet-5.5', cached));
  });

  it("asks it of the alias for a family's newest model too", async () => {
    const body = JSON.parse(await sentBody({ model: 'openrouter/~anthropic/claude-opus-latest', cacheKey: KEY }));
    expect(body).toMatchObject({ session_id: KEY, cache_control: { type: 'ephemeral' } });
  });

  it.each(['deepseek/deepseek-v4', 'someone/not-anthropic/claude'])(
    'only names the conversation to %s, which caches by itself or not at all',
    async (id) => {
      const body = await sentBody({ model: `openrouter/${id}`, cacheKey: KEY });
      expect(body).toBe(plain(id, `,"session_id":"${KEY}"`));
    },
  );

  it("leaves the owner's own cache_control alone", async () => {
    const cache_control = { type: 'ephemeral', ttl: '1h' };
    const body = JSON.parse(await sentBody({ cacheKey: KEY }, { openrouter: { body: { cache_control } } }));
    expect(body).toMatchObject({ session_id: KEY, cache_control });
  });

  it('asks Claude for no cache when the answer has a format, which no cache of the conversation fits', async () => {
    const format = { type: 'object' };
    const asked =
      ',"response_format":{"type":"json_schema","json_schema":{"name":"output","schema":{"type":"object"}}}';
    const body = await sentBody({ cacheKey: KEY, format });
    expect(body).toBe(plain('anthropic/claude-sonnet-5.5', `${asked},"session_id":"${KEY}"`));
  });
});

describe('a request that says nothing of a cache', () => {
  it('is what it was, for one that belongs to no conversation', async () => {
    expect(await sentBody({})).toBe(plain('anthropic/claude-sonnet-5.5'));
  });

  it('is what it was, to another provider and to llama-server', async () => {
    const vllm = 'vllm/anthropic/claude-sonnet-5.5';
    expect(await sentBody({ model: vllm, cacheKey: KEY })).toBe(plain('anthropic/claude-sonnet-5.5'));
    const llama = await sentBody({ model: 'llama/anthropic/claude', cacheKey: KEY });
    expect(llama).toBe(plain('anthropic/claude', ',"cache_prompt":true,"return_progress":true'));
  });

  it('is what it was, to Ollama', async () => {
    const body = await sentBody({ model: 'ornith:35b', cacheKey: KEY });
    expect(body).toBe(
      '{"model":"ornith:35b","messages":[{"role":"system","content":"You are quail."},{"role":"user","content":"hi"}],"stream":true,"options":{}}',
    );
  });
});

describe('a chat with a hosted model', () => {
  const router = new FakeOpenAI('openai');
  beforeAll(() => router.start());
  afterAll(() => router.close());
  beforeEach(() => {
    router.reset();
    setProviders({ ...DEFAULT_PROVIDERS, openrouter: { baseUrl: `${router.base}/v1`, apiKey: 'test-key' } });
  });

  async function chat(): Promise<Session> {
    const { createSession } = await import('../src/modes');
    const config: Config = { ...structuredClone(DEFAULTS), grounding: 'off', checkpoints: false };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cache-key-'));
    return createSession({ config, mode: 'chat', cwd, model: CLAUDE });
  }
  async function say(s: Session, text: string): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    const run = s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' });
    for await (const e of run) events.push(e);
    return events;
  }
  const keys = () => router.requests.map((r) => r.session_id);

  it('sends one key for all of a conversation, and another after /clear', async () => {
    const s = await chat();
    const first = s.id;
    await say(s, 'hello');
    await say(s, 'and again');
    s.clear();
    await say(s, 'something else');
    expect(s.id).not.toBe(first);
    expect(keys()).toEqual([first, first, s.id]);
    expect(router.requests.every((r) => r.cache_control)).toBe(true);
  });

  it('names the conversation when it asks for a report or a summary, but stores nothing that nobody reads', async () => {
    const s = await chat();
    const facts = { task: 'greet', constraints: [], decisions: [], files: [], progress: 'greeted' };
    await say(s, 'hello '.repeat(1000));
    await say(s, 'and again');
    router.script = [
      { content: '{"conclusion":"greeted","evidence":[],"files":[]}' },
      { content: JSON.stringify(facts) },
    ];
    expect((await s.report())?.conclusion).toBe('greeted');
    expect(await s.compact(undefined, { budget: 1000 })).toBe('compacted');
    await say(s, 'and once more');
    expect(router.requests.map((r) => !!r.response_format)).toEqual([false, false, true, true, false]);
    expect(router.requests.map((r) => !!r.cache_control)).toEqual([true, true, false, false, true]);
    expect(new Set(keys())).toEqual(new Set([s.id]));
  });
});
