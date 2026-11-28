import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { Backend, BackendError, BackendEvent } from '../src/llm/backend';
import { mapOllamaError, OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, type RemoteModel, setProviders } from '../src/llm/providers';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/** Regression tests for the stream fixes AGENT-6/7/8/11. Every server here is a fake on port 0. */

const ollama = new FakeOllama();
const hosted = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');

const savedDataDir = process.env.QUAIL_DATA_DIR;
const savedDb = process.env.QUAIL_DB;
beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-stream-fixes-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await Promise.all([ollama.start(), hosted.start(), llama.start()]);
});
afterAll(() => {
  for (const f of [ollama, hosted, llama]) f.close();
  if (savedDataDir === undefined) delete process.env.QUAIL_DATA_DIR;
  else process.env.QUAIL_DATA_DIR = savedDataDir;
  if (savedDb === undefined) delete process.env.QUAIL_DB;
  else process.env.QUAIL_DB = savedDb;
});
beforeEach(() => {
  for (const f of [ollama, hosted, llama]) f.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
  setProviders(DEFAULT_PROVIDERS);
});

const remote = (base: string, kind: RemoteModel['kind'] = 'openai'): RemoteModel => ({
  provider: 'fake',
  kind,
  id: 'm',
  baseUrl: `${base}/v1`,
  apiKey: 'k',
  keyHint: 'quail setup fake',
  headers: {},
  body: {},
});

/** Run a backend request to the end, keeping every event it yielded before it finished or threw. */
async function drain(b: Backend): Promise<{ events: BackendEvent[]; error?: BackendError }> {
  const events: BackendEvent[] = [];
  try {
    for await (const ev of b.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] })) events.push(ev);
    return { events };
  } catch (error) {
    return { events, error: error as BackendError };
  }
}

async function session(patch: Partial<Config> = {}, model = 'small') {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    ...patch,
    models: { ...DEFAULTS.models, code: model, chat: model, heavy: 'big', fast: model },
  };
  return createSession({ config, mode: 'code', cwd, model });
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

describe('AGENT-7: a stream that ends before the reply finished', () => {
  it('is an error on Ollama, not a finished answer', async () => {
    ollama.script = [{ content: 'half an answer', truncate: true }];
    const { events, error } = await drain(new OllamaBackend(ollama.host));
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(error).toMatchObject({ kind: 'truncated', message: expect.stringMatching(/ended before the reply/) });
  });

  it('is an error on an OpenAI-compatible server (no finish_reason and no [DONE])', async () => {
    for (const fake of [hosted, llama]) {
      fake.script = [{ content: 'half an answer', truncate: true }];
      const { events, error } = await drain(new OpenAIBackend(remote(fake.base)));
      expect(events.some((e) => e.type === 'done')).toBe(false);
      expect(error).toMatchObject({ kind: 'truncated' });
    }
  });

  it('is retried once by the agent, and the cut-off text is discarded', async () => {
    const s = await session();
    ollama.script = [{ content: 'half an', truncate: true }, { content: 'the whole answer' }];
    const evs = await run(s, 'go');
    expect(ollama.requests).toHaveLength(2);
    expect(evs.some((e) => e.type === 'notice' && e.discard && /cut off/.test(e.text))).toBe(true);
    expect(s.messages.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual(['the whole answer']);
  });

  it('stops after a second cut-off reply instead of retrying forever', async () => {
    const s = await session();
    ollama.script = [
      { content: 'half', truncate: true },
      { content: 'half again', truncate: true },
    ];
    await expect(run(s, 'go')).rejects.toMatchObject({ kind: 'truncated' });
    expect(ollama.requests).toHaveLength(2);
  });
});

/** What Node's fetch (undici) throws on a timeout: a generic message, with the reason only in `cause`. */
const undiciError = (message: string, code: string) =>
  Object.assign(new TypeError(message), { cause: Object.assign(new Error(code), { code }) });

/** A port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  const { port } = srv.address() as { port: number };
  await new Promise((ok) => srv.close(ok));
  return port;
}

describe('AGENT-8: a request that timed out', () => {
  it('says it timed out on Ollama, instead of "can\'t reach Ollama"', () => {
    const host = 'http://127.0.0.1:11434';
    for (const e of [
      undiciError('fetch failed', 'UND_ERR_HEADERS_TIMEOUT'),
      undiciError('terminated', 'UND_ERR_BODY_TIMEOUT'),
    ]) {
      const err = mapOllamaError(e, host) as BackendError;
      expect(err.kind).toBe('timeout');
      expect(err.message).toMatch(/timed out: it took the request but sent nothing for 5 minutes/);
      expect(err.message).not.toMatch(/Can't reach/);
    }
  });

  it('names the address setting when the connection itself timed out', () => {
    const err = mapOllamaError(undiciError('fetch failed', 'UND_ERR_CONNECT_TIMEOUT'), 'http://10.0.0.9:11434');
    expect(err).toMatchObject({
      kind: 'timeout',
      message: expect.stringMatching(/^Timed out connecting to Ollama at http:\/\/10\.0\.0\.9:11434.*OLLAMA_HOST/),
    });
  });

  it('still says "can\'t reach" for a refused connection', async () => {
    const { error } = await drain(new OllamaBackend(`http://127.0.0.1:${await closedPort()}`));
    expect(error).toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/^Can't reach Ollama/) });
  });

  it('says it timed out on an OpenAI-compatible server, before or during the reply', async () => {
    const b = new OpenAIBackend(remote('http://10.0.0.9:8080'));
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(undiciError('fetch failed', 'UND_ERR_CONNECT_TIMEOUT'));
    expect((await drain(b)).error).toMatchObject({
      kind: 'timeout',
      message: expect.stringMatching(/^Timed out connecting to fake .*baseUrl under \[providers\.fake\]/),
    });

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(undiciError('fetch failed', 'UND_ERR_HEADERS_TIMEOUT'));
    expect((await drain(b)).error).toMatchObject({ kind: 'timeout', message: expect.stringMatching(/timed out/) });

    // The body stalls after the first chunk: a timeout, not a reply that was cut off.
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        c.error(undiciError('terminated', 'UND_ERR_BODY_TIMEOUT'));
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status: 200 }));
    expect((await drain(b)).error).toMatchObject({ kind: 'timeout' });
  });

  it('still says "can\'t reach" when an OpenAI-compatible server refuses the connection', async () => {
    const { error } = await drain(new OpenAIBackend(remote(`http://127.0.0.1:${await closedPort()}`)));
    expect(error).toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/^Can't reach fake/) });
  });
});

describe('AGENT-6: a long tool call streaming in', () => {
  it('reports progress for each tool-call delta', async () => {
    hosted.script = [
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }], toolDelayMs: 1 },
    ];
    const { events } = await drain(new OpenAIBackend(remote(hosted.base)));
    expect(events.filter((e) => e.type === 'progress')).toHaveLength(8);
    expect(events.at(-1)).toMatchObject({ type: 'done', toolCalls: [{ function: { arguments: { path: 'a.txt' } } }] });
  });

  it('is not cut off by the watchdog while its arguments keep arriving', async () => {
    setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${llama.base}/v1`, apiKey: 'k' } });
    const s = await session({ watchdog: { requestSec: 0.3, maxTokens: 0 } }, 'fake/m');
    const content = 'x'.repeat(400);
    // Eight pieces 150 ms apart: ~1 s in all, far past the 0.3 s stall limit, but never 0.3 s without a delta.
    llama.script = [
      { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'out.txt', content } } }], toolDelayMs: 150 },
      { content: 'written' },
    ];
    const evs = await run(s, 'write it');
    expect(evs.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text)).toEqual([]);
    expect(llama.requests).toHaveLength(2);
    expect(readFileSync(join(s.cwd, 'out.txt'), 'utf8')).toBe(content);
  });
});
