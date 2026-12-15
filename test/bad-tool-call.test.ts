import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { Backend, BackendError, BackendEvent } from '../src/llm/backend';
import { mapOllamaError, OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import type { RemoteModel } from '../src/llm/providers';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/**
 * A model's tool call the server's own parser rejected (Ollama's "XML syntax error … unexpected EOF" ended a
 * qwen3.5:4b eval run after one step): classified, retried once without the seed, then explained.
 */

const XML_EOF = 'XML syntax error on line 8: unexpected EOF';
const ollama = new FakeOllama();
const hosted = new FakeOpenAI('openai');

beforeAll(async () => {
  await Promise.all([ollama.start(), hosted.start()]);
});
afterAll(() => {
  ollama.close();
  hosted.close();
});
beforeEach(() => {
  ollama.reset();
  hosted.reset();
});

const remote = (base: string): RemoteModel => ({
  provider: 'fake',
  kind: 'openai',
  id: 'm',
  baseUrl: `${base}/v1`,
  apiKey: 'k',
  keyHint: 'quail setup fake',
  headers: {},
  body: {},
});

/** Run a backend request to the end, keeping what it yielded before it finished or threw. */
async function drain(b: Backend): Promise<{ events: BackendEvent[]; error?: BackendError }> {
  const events: BackendEvent[] = [];
  try {
    for await (const ev of b.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] })) events.push(ev);
    return { events };
  } catch (error) {
    return { events, error: error as BackendError };
  }
}

describe('classifying a tool call the server could not parse', () => {
  const host = 'http://127.0.0.1:11434';
  const ollamaError = (message: string, status_code?: number) =>
    mapOllamaError(Object.assign(new Error(message), status_code ? { status_code } : {}), host) as BackendError;

  it("recognises Ollama's tool-call parser errors, in the stream or as a 500", () => {
    for (const msg of [
      XML_EOF,
      'error parsing tool call: raw=\'{"name": "read_file", "arguments": {"path"\', err=unexpected end of JSON input',
      'failed to parse JSON: unexpected end of JSON input',
    ]) {
      expect(ollamaError(msg).kind, msg).toBe('bad_tool_call');
      expect(ollamaError(msg, 500).kind, msg).toBe('bad_tool_call');
    }
  });

  it('leaves unrelated server errors and a bad request alone', () => {
    expect(ollamaError('model requires more system memory (12 GiB) than is available (8 GiB)', 500).kind).toBe(
      'server',
    );
    expect(ollamaError('unexpected server error', 500).kind).toBe('server');
    // quail's own request body failing to parse is not the model's tool call.
    expect(ollamaError('failed to parse JSON: invalid character', 400).kind).toBe('bad_request');
  });

  it('comes through the Ollama backend when the error arrives mid-stream', async () => {
    ollama.script = [{ content: 'calling', streamError: XML_EOF }];
    const { error } = await drain(new OllamaBackend(ollama.host));
    expect(error).toMatchObject({ kind: 'bad_tool_call', message: expect.stringContaining(XML_EOF) });
  });

  it("comes through an OpenAI-compatible server (Ollama's /v1) as a 500 or a stream error", async () => {
    hosted.script = [{ error: { status: 500, message: XML_EOF } }];
    expect((await drain(new OpenAIBackend(remote(hosted.base)))).error).toMatchObject({ kind: 'bad_tool_call' });
    hosted.script = [{ content: 'calling', streamError: XML_EOF }];
    expect((await drain(new OpenAIBackend(remote(hosted.base)))).error).toMatchObject({ kind: 'bad_tool_call' });
    hosted.script = [{ error: { status: 500, message: 'model runner crashed' } }];
    expect((await drain(new OpenAIBackend(remote(hosted.base)))).error).toMatchObject({ kind: 'server' });
  });
});

async function session() {
  const { createSession } = await import('../src/modes');
  const cwd = mkdtempSync(join(tmpdir(), 'quail-proj-'));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  return createSession({ config, mode: 'code', cwd, model: 'small' });
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

describe('the agent, when a reply is cut off mid-stream', () => {
  it('retries the step once without the seed, then goes back to it', async () => {
    const s = await session();
    s.seed = 7;
    writeFileSync(join(s.cwd, 'a.txt'), 'a');
    ollama.script = [
      { content: 'let me', truncate: true },
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] },
      { content: 'read it' },
    ];
    await run(s, 'read a.txt');
    const [first, retry, next] = ollama.requests;
    expect(first.options?.seed).toBe(7);
    // The same seed on the same prompt tends to reproduce the same reply, cut off the same way.
    expect(retry.options).not.toHaveProperty('seed');
    expect(next.options?.seed).toBe(7);
  });
});

describe("the agent, when the server rejects the model's tool call", () => {
  it('retries the step once, discarding what streamed, with the same prefix and no seed', async () => {
    const s = await session();
    s.seed = 7;
    writeFileSync(join(s.cwd, 'a.txt'), 'a');
    ollama.script = [
      { content: 'let me look', streamError: XML_EOF },
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] },
      { content: 'read it' },
    ];
    const evs = await run(s, 'read a.txt');
    expect(ollama.requests).toHaveLength(3);
    const [first, retry, next] = ollama.requests;
    expect(first.options?.seed).toBe(7);
    // The same seed would likely reproduce the same broken call.
    expect(retry.options).not.toHaveProperty('seed');
    // The step after the retry goes back to the seed.
    expect(next.options?.seed).toBe(7);
    // The prefix (tools and every message) is byte-identical, so the retry reuses the server's cache.
    expect(JSON.stringify(retry.tools)).toBe(JSON.stringify(first.tools));
    expect(JSON.stringify(retry.messages)).toBe(JSON.stringify(first.messages));
    expect(evs.some((e) => e.type === 'notice' && e.discard && /tool call/.test(e.text))).toBe(true);
    expect(s.conversation.view.messages.filter((m) => m.role === 'assistant').map((m) => m.content)).not.toContain(
      'let me look',
    );
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'read it' });
  });

  it('ends the turn after a second failure, saying what happened and what to do', async () => {
    const s = await session();
    ollama.script = [{ streamError: XML_EOF }, { error: { status: 500, message: XML_EOF } }, { content: 'never' }];
    await expect(run(s, 'go')).rejects.toMatchObject({
      kind: 'bad_tool_call',
      message: expect.stringMatching(/tool call.*couldn't read.*twice.*Try again.*\/model/s),
    });
    expect(ollama.requests).toHaveLength(2);
  });

  it('gives a later step of the same turn its own retry', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'a');
    ollama.script = [
      { streamError: XML_EOF },
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] },
      { streamError: XML_EOF },
      { content: 'done' },
    ];
    await run(s, 'read a.txt');
    expect(ollama.requests).toHaveLength(4);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'done' });
  });
});

describe('#87: Ollama stopping its model, or running out of memory for it', () => {
  const host = 'http://127.0.0.1:11434';

  it('says the model process stopped and to pick a smaller model, not to start Ollama', () => {
    const err = mapOllamaError(new Error('llama runner process has terminated: exit status 2'), host) as BackendError;
    expect(err.kind).not.toBe('unavailable');
    expect(err.message).toMatch(/smaller model|num_ctx/);
    expect(err.message).not.toMatch(/Can't reach Ollama/);
  });

  it('treats a runner killed by a signal the same way', () => {
    const err = mapOllamaError(new Error('llama runner process has terminated: signal: killed'), host) as BackendError;
    expect(err.kind).toBe('server');
    expect(err.message).toMatch(/smaller model|num_ctx/);
  });

  it('tells the user to pick a smaller model when the model needs more memory than is free', () => {
    const e = Object.assign(new Error('model requires more system memory (14.2 GiB) than is available (10.1 GiB)'), {
      status_code: 500,
    });
    const err = mapOllamaError(e, host) as BackendError;
    expect(err.kind).toBe('server');
    expect(err.message).toMatch(/\/model/);
    expect(err.message).toMatch(/num_ctx/);
  });

  it('still says "can\'t reach" for a plain "terminated" from fetch', () => {
    const err = mapOllamaError(new TypeError('terminated'), host);
    expect(err).toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/^Can't reach Ollama/) });
  });

  it('still says "can\'t reach" for a refused connection', () => {
    const e = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' }),
    });
    const err = mapOllamaError(e, host);
    expect(err).toMatchObject({ kind: 'unavailable', message: expect.stringMatching(/^Can't reach Ollama/) });
  });
});
