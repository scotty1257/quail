import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { Backend, BackendError, BackendEvent } from '../src/llm/backend';
import { OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import type { RemoteModel } from '../src/llm/providers';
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

async function session(patch: Partial<Config> = {}) {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    ...patch,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  return createSession({ config, mode: 'code', cwd, model: 'small' });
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
