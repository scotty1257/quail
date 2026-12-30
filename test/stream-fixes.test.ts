import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import type { Backend, BackendError, BackendEvent } from '../src/llm/backend';
import { chatStream, type StreamEvent } from '../src/llm/client';
import { mapOllamaError, OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, type RemoteModel, setProviders } from '../src/llm/providers';
import { extractToolCalls, ToolCallFilter } from '../src/llm/toolparse';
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

  it('is the same error when it was cut in the middle of a line', async () => {
    for (const fake of [hosted, llama]) {
      fake.script = [{ content: 'half an answer', truncate: true, cutLine: true }];
      const { error } = await drain(new OpenAIBackend(remote(fake.base)));
      expect(error).toMatchObject({ kind: 'truncated', message: expect.stringMatching(/ended before the reply/) });
    }
  });

  it('is complete when either finish_reason or [DONE] ended it, even without a final newline', async () => {
    for (const fake of [hosted, llama])
      for (const sseEnd of ['done-no-newline', 'no-done', 'no-finish'] as const) {
        fake.script = [{ content: 'a whole answer', sseEnd }];
        const { events, error } = await drain(new OpenAIBackend(remote(fake.base)));
        expect(error, `${fake.flavor} ${sseEnd}`).toBeUndefined();
        expect(events.at(-1), `${fake.flavor} ${sseEnd}`).toMatchObject({ type: 'done', content: 'a whole answer' });
      }
  });

  it('is retried once by the agent, and the cut-off text is discarded', async () => {
    const s = await session();
    ollama.script = [{ content: 'half an', truncate: true }, { content: 'the whole answer' }];
    const evs = await run(s, 'go');
    expect(ollama.requests).toHaveLength(2);
    expect(evs.some((e) => e.type === 'notice' && e.discard && /cut off/.test(e.text))).toBe(true);
    expect(s.conversation.view.messages.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual([
      'the whole answer',
    ]);
  });

  it('retries a cut-off at a later step of the same turn too', async () => {
    const s = await session();
    writeFileSync(join(s.cwd, 'a.txt'), 'a');
    writeFileSync(join(s.cwd, 'b.txt'), 'b');
    const read = (path: string) => ({ tool_calls: [{ function: { name: 'read_file', arguments: { path } } }] });
    ollama.script = [
      { content: 'half', truncate: true }, // step 1, retried
      read('a.txt'),
      read('b.txt'), // step 2
      { content: 'half again', truncate: true }, // step 3, retried as well
      { content: 'both read' },
    ];
    const evs = await run(s, 'read both');
    expect(evs.filter((e) => e.type === 'notice' && /cut off/.test(e.text))).toHaveLength(2);
    expect(ollama.requests).toHaveLength(5);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'both read' });
  });

  it('does not end the turn when a compaction reply is cut off: the conversation stays as it was', async () => {
    const s = await session({
      context: { default: 8000 },
      watchdog: { requestSec: 0, maxTokens: 1000 },
      compaction: { trigger: 0.5, target: 0.3, cooldownSteps: 3 },
    });
    s.think = false;
    writeFileSync(join(s.cwd, 'big.txt'), 'lorem ipsum dolor sit amet '.repeat(300));
    const isCompaction = (r: { messages: { content: string }[] }) =>
      r.messages.at(-1)!.content.startsWith('[compaction]');
    ollama.responder = (r) => (isCompaction(r) ? { content: '{"task": "half', truncate: true } : undefined);
    const tool = (name: string, args: Record<string, unknown>) => ({
      tool_calls: [{ function: { name, arguments: args } }],
    });
    ollama.script = [
      tool('read_file', { path: 'big.txt' }),
      tool('grep', { pattern: 'lorem' }),
      tool('grep', { pattern: 'ipsum' }),
      { content: 'done' },
    ];
    const evs = await run(s, 'look at big.txt');
    expect(ollama.requests.some(isCompaction)).toBe(true);
    expect(evs.some((e) => e.type === 'compacted')).toBe(false);
    expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'done' });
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
    const s = await session({ watchdog: { requestSec: 1, maxTokens: 0 } }, 'fake/m');
    const content = 'x'.repeat(400);
    // Eight pieces 200 ms apart: ~1.6 s in all, well past the 1 s stall limit, but never more than 0.2 s between
    // deltas, so a slow test machine has 0.8 s of slack per gap.
    llama.script = [
      { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'out.txt', content } } }], toolDelayMs: 200 },
      { content: 'written' },
    ];
    const evs = await run(s, 'write it');
    expect(evs.filter((e) => e.type === 'notice').map((e) => (e as { text: string }).text)).toEqual([]);
    expect(llama.requests).toHaveLength(2);
    expect(readFileSync(join(s.cwd, 'out.txt'), 'utf8')).toBe(content);
  });
});

/**
 * The heap in use once everything that nothing holds on to is collected. Without that, the filter's short-lived copies
 * of the reply (about 120 MB here) count too, and how many are gone depends on how busy the Mac is.
 */
function heldMemory(): number {
  setFlagsFromString('--expose-gc');
  (runInNewContext('gc') as () => void)();
  return process.memoryUsage().heapUsed;
}

describe('ToolCallFilter over a long reply', () => {
  // Each piece it returned was a slice of the reply so far, which kept that whole copy in memory (92 MB here).
  it('returns pieces that do not hold on to the reply they came from', () => {
    const f = new ToolCallFilter(new Map());
    const line = `${'a line of the answer '.repeat(5)}\n`;
    const before = heldMemory();
    const pieces = Array.from({ length: 1500 }, () => f.push(line));
    const grown = heldMemory() - before;
    expect(pieces.join('')).toBe(line.repeat(1500));
    expect(grown / 1e6).toBeLessThan(40);
  });
});

describe('AGENT-11: a tool call written as text', () => {
  const known = new Set(['read_file']);
  const json = '{"name":"read_file","arguments":{"path":"a.ts"}}';
  const wrapped = {
    '<tool_call>': `<tool_call>\n${json}\n</tool_call>`,
    '<|tool_call|>': `<|tool_call|>[${json}]<|/tool_call|>`,
    '<|tool_call_start|>': `<|tool_call_start|>[${json}]<|tool_call_end|>`,
    '[TOOL_CALLS]': `[TOOL_CALLS][${json}]`,
    'a json fence': `\`\`\`json\n${json}\n\`\`\``,
    'a tool_code fence': `\`\`\`tool_code\n${json}\n\`\`\``,
    'a bare object': json,
    '<tool_calls>': `<tool_calls>\n[${json}]\n</tool_calls>`,
    'type before function': '{"type":"function","function":{"name":"read_file","arguments":{"path":"a.ts"}}}',
    'id before name': '{"id":"call_1","name":"read_file","arguments":{"path":"a.ts"}}',
    'arguments before name': '{"arguments":{"path":"a.ts"},"name":"read_file"}',
  };

  it('leaves none of its wrapper in the answer text', () => {
    for (const [what, call] of Object.entries(wrapped)) {
      // In a plain code block with words after it, a call is an example the answer shows (#354).
      const after = what === 'a json fence' ? '' : '\nThen I will fix it.';
      const r = extractToolCalls(`Let me look.\n${call}${after}`, known);
      expect(r.calls, what).toHaveLength(1);
      expect(r.rest, what).toBe(after ? 'Let me look.\n\nThen I will fix it.' : 'Let me look.');
    }
  });

  /** Stream `text` one character at a time; what was shown before the end, and what was shown in all. */
  function stream(text: string) {
    const f = new ToolCallFilter(known);
    let live = '';
    for (const ch of text) live += f.push(ch);
    return { live, all: live + f.finish(extractToolCalls(text, known).calls.length > 0) };
  }

  it('never streams the wrapper or the JSON, even split into single characters', () => {
    for (const [what, call] of Object.entries(wrapped)) {
      const { live, all } = stream(`Let me look.\n${call}`);
      expect(live, what).toBe('Let me look.\n');
      expect(all, what).toBe('Let me look.\n');
    }
  });

  it('holds back a call wrapped in tool_calls or function_call, and shows the text before it', () => {
    for (const call of [
      '{"tool_calls": [{"name": "read_file", "arguments": {"path": "a.ts"}}]}',
      '{"function_call": {"name": "read_file", "arguments": {"path": "a.ts"}}}',
    ]) {
      const { live, all } = stream(`Let me look.\n${call}`);
      expect(live, call).toBe('Let me look.\n');
      expect(all, call).toBe('Let me look.\n');
    }
  });

  it('holds back a call with a trailing comma or a Python literal, which is recovered and run', () => {
    for (const call of [
      '{"name": "read_file", "arguments": {"path": "a.ts",}}',
      '<tool_call>{"name":"read_file","arguments":{"path":"a.ts","force":True}}</tool_call>',
    ]) {
      const { live, all } = stream(`Let me look.\n${call}`);
      expect(live, call).toBe('Let me look.\n');
      expect(all, call).toBe('Let me look.\n');
    }
  });

  it('streams ordinary text, code blocks and JSON that is not a call', () => {
    const answer = 'Run this:\n```bash\nls -la\n```\nand an array [1, 2] or a set {a, b}.';
    expect(stream(answer).live).toBe(answer);
    const config = 'The config:\n```json\n{"version": "1.0.0"}\n```\n';
    expect(stream(config).all).toBe(config);
  });

  it('shows JSON that looked like a call as soon as it closes, and streams on after it', () => {
    const pkg = 'Your package.json:\n```json\n{"name": "my-app", "version": "1.0.0"}\n```\nThen run npm install now.';
    expect(stream(pkg).live).toBe(pkg); // all of it before the reply ends, not just up to the JSON
    const mention = 'Wrap it in <tool_call> tags, like the docs say.';
    expect(stream(mention).live).toBe(mention);
  });

  it('shows the text after a recovered call even when its wrapper changed the text before it', () => {
    for (const call of [`<tool_calls>[${json}]</tool_calls>`, `<tool_call>${json}</tool_call>`]) {
      const text = `Reading it.\n\n\n\n${call}\nThen I will fix it.`;
      expect(stream(text).all).toBe('Reading it.\n\n\n\nThen I will fix it.');
    }
  });

  it("holds back a call under another harness's name, or with a raw newline in a string (#317)", () => {
    for (const call of [
      '{"name":"Read","arguments":{"path":"a.ts"}}',
      '```json\n{"name":"functions.read_file","arguments":{"path":"a.ts"}}\n```',
      '<tool_call>{"name":"Read_File","path":"a.ts"}</tool_call>',
      '<tool_call>{"name":"read_file","arguments":{"path":"a\n\t.ts"}}</tool_call>',
    ]) {
      const { live, all } = stream(`Let me look.\n${call}`);
      expect(live, call).toBe('Let me look.\n');
      expect(all, call).toBe('Let me look.\n');
    }
  });

  it('holds back such a call right after a code block, with words after it (#317)', () => {
    const block = 'Run this:\n```sh\nnpm test\n```\n';
    const { all } = stream(`${block}{"name":"Read_File","arguments":{"path":"a.ts"}}\nThen I will fix it.`);
    expect(all).toBe(`${block}\nThen I will fix it.`);
  });

  it('streams on past a call that the answer only quotes (#317)', () => {
    const json = '{"name":"Read","arguments":{"path":"a.ts"}}';
    for (const text of [
      `quail runs \`${json}\` as read_file, and so on.`,
      `Another harness sends this:\n\`\`\`json\n${json}\n\`\`\`\nquail runs it as read_file.`,
      `Another harness sends this:\n\`\`\`\n<tool_call>${json}</tool_call>\n\`\`\`\nquail runs it as read_file.`,
    ])
      expect(stream(text).live, text).toBe(text);
  });

  it('keeps an example call and a package.json in the answer through chatStream, and streams on (#354)', async () => {
    const parameters = { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] };
    const tools = [{ type: 'function', function: { name: 'memory', description: 'remember', parameters } }];
    for (const json of [
      '{"name": "memory", "version": "1.0.0"}',
      '{"name": "memory", "arguments": {"action": "search"}}',
    ]) {
      const answer = `Here it is:\n\`\`\`json\n${json}\n\`\`\`\nThen run npm install now.`;
      ollama.script = [{ content: answer }];
      const events: StreamEvent[] = [];
      for await (const ev of chatStream(ollama.host, {
        carries: undefined,
        holdsMoney: false,
        model: 'small',
        messages: [{ role: 'user', content: 'x' }],
        tools,
      }))
        events.push(ev);
      const texts = events.flatMap((e) => (e.type === 'text' ? [e.text] : []));
      expect(texts.join('')).toBe(answer);
      expect(texts.at(-1), 'the words after the block arrive one by one').toBe('now.');
      const { message } = events.at(-1) as Extract<StreamEvent, { type: 'done' }>;
      expect(message).toEqual({ role: 'assistant', content: answer });
    }
  });

  it('streams the text after a JSON block that is not a call through chatStream, word by word', async () => {
    ollama.script = [{ content: 'Your package.json:\n```json\n{"name": "my-app"}\n```\nThen run npm install now.' }];
    const tools = [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: {} } }];
    const texts: string[] = [];
    for await (const ev of chatStream(ollama.host, {
      carries: undefined,
      holdsMoney: false,
      model: 'small',
      messages: [{ role: 'user', content: 'x' }],
      tools,
    }))
      if (ev.type === 'text') texts.push(ev.text);
    // The fake streams a word at a time: held to the end, the words after the block would arrive as one chunk.
    const then = texts.findIndex((t) => t.includes('Then'));
    expect(texts[then]).not.toContain('install');
    expect(texts.slice(then + 1).join('')).toContain('install');
  });

  it('reaches the screen without the call through chatStream, with progress while it is held', async () => {
    ollama.script = [{ content: `Let me look. <tool_call>${json}</tool_call>` }];
    const tools = [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: {} } }];
    const events: StreamEvent[] = [];
    for await (const ev of chatStream(ollama.host, {
      carries: undefined,
      holdsMoney: false,
      model: 'small',
      messages: [{ role: 'user', content: 'x' }],
      tools,
    }))
      events.push(ev);
    const shown = events.map((e) => (e.type === 'text' ? e.text : '')).join('');
    expect(shown).toBe('Let me look. ');
    expect(events.some((e) => e.type === 'progress')).toBe(true);
    const done = events.at(-1) as Extract<StreamEvent, { type: 'done' }>;
    expect(done.message).toMatchObject({ content: 'Let me look.', tool_calls: [{ function: { name: 'read_file' } }] });
  });
});

/** A streamed reply of tool-call deltas, ended the way a server ends one: finish_reason 'tool_calls', then [DONE]. */
function streamedToolCalls(deltas: object[]): Response {
  const chunks = deltas.map((delta) => ({ choices: [{ delta }] }));
  chunks.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' } as never] });
  const body = chunks.map((j) => `data: ${JSON.stringify(j)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function toolCallsFrom(deltas: object[]) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(streamedToolCalls(deltas));
  const { events, error } = await drain(new OpenAIBackend(remote('http://127.0.0.1:9')));
  expect(error).toBeUndefined();
  return events.at(-1);
}

describe('#45: streamed tool calls keep their arguments', () => {
  it('joins argument pieces that arrive without an index to the call they continue', async () => {
    const done = await toolCallsFrom([
      { tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '' } }] },
      { tool_calls: [{ function: { arguments: '{"path":' } }] },
      { tool_calls: [{ function: { arguments: '"a.ts"}' } }] },
    ]);
    expect(done).toMatchObject({
      type: 'done',
      toolCalls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
    });
  });

  it('starts a new call when a delta without an index brings a new id, keeping both calls in order', async () => {
    const done = await toolCallsFrom([
      { tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
      { tool_calls: [{ id: 'c2', function: { name: 'grep', arguments: '{"pattern":"x"}' } }] },
    ]);
    expect(done).toMatchObject({
      type: 'done',
      toolCalls: [
        { function: { name: 'read_file', arguments: { path: 'a' } } },
        { function: { name: 'grep', arguments: { pattern: 'x' } } },
      ],
    });
  });

  it('does not repeat a name that a server sends again on every delta', async () => {
    const done = await toolCallsFrom([
      { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{"path":' } }] },
      { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '"a.ts"}' } }] },
    ]);
    expect(done).toMatchObject({
      type: 'done',
      toolCalls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
    });
  });

  it('keeps two calls apart that a server streams under one index, each with its own id (#362)', async () => {
    const done = await toolCallsFrom([
      { tool_calls: [{ index: 0, id: 'a', function: { name: 'list_dir', arguments: '{"path":' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '"src"}' } }] },
      { tool_calls: [{ index: 0, id: 'b', function: { name: 'read_file', arguments: '' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"path":"a' } }] },
      { tool_calls: [{ index: 0, id: 'b', function: { arguments: '.ts"}' } }] },
      { tool_calls: [{ index: 1, id: 'c', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }] },
    ]);
    expect(done).toMatchObject({
      type: 'done',
      toolCalls: [
        { function: { name: 'list_dir', arguments: { path: 'src' } } },
        { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
        { function: { name: 'read_file', arguments: { path: 'b.ts' } } },
      ],
    });
  });

  it('keeps two calls apart that a server streams under one index without any id (#490)', async () => {
    const piece = (args: string, name?: string) => ({
      tool_calls: [{ index: 0, function: { name, arguments: args } }],
    });
    const both = {
      toolCalls: [
        { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
        { function: { name: 'read_file', arguments: { path: 'b.ts' } } },
      ],
    };
    expect(
      await toolCallsFrom([piece('{"path":', 'read_file'), piece('"a.ts"}'), piece('{"path":"b.ts"}', 'read_file')]),
    ).toMatchObject(both);
    // One that names the tool on every piece, and once more at the end.
    const named = ['{"path":', '"a.ts"}', '{"path":"b', '.ts"}', ''].map((args) => piece(args, 'read_file'));
    const done = await toolCallsFrom(named);
    expect(done).toMatchObject(both);
    expect((done as { toolCalls: unknown[] }).toolCalls).toHaveLength(2);
  });

  it('makes one call of one that a server without ids sends again, or names last (#490)', async () => {
    const piece = (args: string, name?: string) => ({
      tool_calls: [{ index: 0, function: { name, arguments: args } }],
    });
    const whole = '{"path":"a.ts"}';
    for (const pieces of [
      [piece(whole, 'read_file'), piece(whole, 'read_file')],
      [piece(whole, 'read_file'), piece('\n', 'read_file')],
      [piece(whole), piece('', 'read_file')],
    ]) {
      const { toolCalls } = (await toolCallsFrom(pieces)) as { toolCalls: unknown[] };
      expect(toolCalls).toEqual([{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }]);
    }
  });

  it('keeps one call whole when its pieces bring new ids but no name, or its id comes late (#362)', async () => {
    for (const ids of [
      ['a', 'b', 'c'],
      [undefined, 'a', 'a'],
    ]) {
      const done = await toolCallsFrom([
        { tool_calls: [{ index: 0, id: ids[0], function: { name: 'read_file', arguments: '{"path":' } }] },
        { tool_calls: [{ index: 0, id: ids[1], function: { arguments: '"a.' } }] },
        { tool_calls: [{ index: 0, id: ids[2], function: { arguments: 'ts"}' } }] },
      ]);
      expect(done).toMatchObject({
        type: 'done',
        toolCalls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
      });
    }
  });

  it.each([
    ['with an index', 0],
    ['without one', undefined],
  ])('keeps a call whole when every piece brings a new id and the full name, %s (#490)', async (_how, index) => {
    let id = 0;
    const piece = (args: string, name = 'read_file') => ({
      tool_calls: [{ index, id: `id-${id++}`, function: { name, arguments: args } }],
    });
    const readA = ['', '{"path":', '"a}', '.ts"', '}'].map((args) => piece(args));
    const a = { function: { name: 'read_file', arguments: { path: 'a}.ts' } } };
    expect(await toolCallsFrom(readA)).toMatchObject({ toolCalls: [a] });
    // One more piece with nothing in it is no second call.
    expect(await toolCallsFrom([...readA, piece('')])).toMatchObject({ toolCalls: [a] });
    // Once the arguments are whole, the next piece starts another call, of the same tool or not.
    const readB = ['', '{"path":"b', '.ts"}'].map((args) => piece(args));
    const b = { function: { name: 'read_file', arguments: { path: 'b.ts' } } };
    const list = ['{"path":', '"src"}'].map((args) => piece(args, 'list_dir'));
    const src = { function: { name: 'list_dir', arguments: { path: 'src' } } };
    expect(await toolCallsFrom([...readA, ...readB, ...list])).toMatchObject({ toolCalls: [a, b, src] });
  });

  it('keeps two calls of one tool with no arguments apart, each under its own index (#490)', async () => {
    const now = (index: number) => ({
      tool_calls: [{ index, id: `c${index}`, function: { name: 'now', arguments: '' } }],
    });
    const call = { function: { name: 'now', arguments: {} } };
    expect(await toolCallsFrom([now(0), now(1)])).toMatchObject({ toolCalls: [call, call] });
  });

  it('reads arguments whose string holds a raw newline or tab, in any split (#317)', async () => {
    const done = await toolCallsFrom([
      {
        tool_calls: [
          { index: 0, id: 'a', function: { name: 'write_file', arguments: '{"path":"a.py","content":"if x:\n' } },
        ],
      },
      { tool_calls: [{ index: 0, function: { arguments: '\tprint(x)\n"' } }] },
    ]);
    expect(done).toMatchObject({
      type: 'done',
      toolCalls: [{ function: { name: 'write_file', arguments: { path: 'a.py', content: 'if x:\n\tprint(x)\n' } } }],
    });
  });

  it('still assembles two interleaved calls that carry an index', async () => {
    const done = await toolCallsFrom([
      { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"path":"a' } }] },
      { tool_calls: [{ index: 1, id: 'b', function: { name: 'grep', arguments: '{"pattern":' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] },
      { tool_calls: [{ index: 1, function: { arguments: '"x"}' } }] },
    ]);
    expect(done).toMatchObject({
      type: 'done',
      toolCalls: [
        { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
        { function: { name: 'grep', arguments: { pattern: 'x' } } },
      ],
    });
  });
});
