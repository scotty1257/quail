import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Backend, BackendEvent } from '../src/llm/backend';
import { BackendError } from '../src/llm/backend';
import { resetCalibrationCache } from '../src/llm/calibration';
import { LlamaServerBackend } from '../src/llm/llamaserver';
import { OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import type { RemoteModel } from '../src/llm/providers';
import { FakeOllama, type Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/**
 * Every backend adapter must pass this suite: streaming, tool calls, thinking kept apart from content,
 * cancellation, error mapping and metrics. A new server type is an adapter plus a row in `adapters`.
 */
interface Harness {
  name: string;
  start(): Promise<void>;
  close(): void;
  reset(): void;
  setScript(r: Reply[]): void;
  aborted(): number;
  backend(): Backend;
  /** A backend pointed at a closed port. */
  dead(): Backend;
}

const remote = (base: string, kind: RemoteModel['kind']): RemoteModel => ({
  provider: 'fake',
  kind,
  id: 'm',
  baseUrl: `${base}/v1`,
  apiKey: 'k',
  keyHint: '',
  headers: {},
  body: {},
});

function ollamaHarness(): Harness {
  const f = new FakeOllama();
  return {
    name: 'ollama',
    start: async () => void (await f.start()),
    close: () => f.close(),
    reset: () => f.reset(),
    setScript: (r) => (f.script = r),
    aborted: () => f.aborted,
    backend: () => new OllamaBackend(f.host),
    dead: () => new OllamaBackend('http://127.0.0.1:9'),
  };
}

function openaiHarness(flavor: 'llama' | 'openai'): Harness {
  const f = new FakeOpenAI(flavor);
  const make = (base: string) =>
    flavor === 'llama'
      ? new LlamaServerBackend(remote(base, 'llama-server'))
      : new OpenAIBackend(remote(base, 'openai'));
  return {
    name: flavor === 'llama' ? 'llama-server' : 'openai',
    start: async () => void (await f.start()),
    close: () => f.close(),
    reset: () => f.reset(),
    setScript: (r) => (f.script = r),
    aborted: () => f.aborted,
    backend: () => make(f.base),
    dead: () => make('http://127.0.0.1:9'),
  };
}

const adapters = [ollamaHarness(), openaiHarness('llama'), openaiHarness('openai')];

async function run(b: Backend, signal?: AbortSignal, tools = true) {
  const events: BackendEvent[] = [];
  for await (const ev of b.chat({
    model: 'm',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ],
    tools: tools
      ? [
          {
            type: 'function',
            function: {
              name: 'read_file',
              description: 'read',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
          },
        ]
      : undefined,
    signal,
  }))
    events.push(ev);
  const done = events.at(-1) as Extract<BackendEvent, { type: 'done' }>;
  return { events, done };
}

beforeAll(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-contract-'));
  resetCalibrationCache();
});

for (const h of adapters) {
  describe(`backend contract: ${h.name}`, () => {
    beforeAll(() => h.start());
    afterAll(() => h.close());
    beforeEach(() => h.reset());

    it('streams text in order and ends with one done event', async () => {
      h.setScript([{ content: 'one two three' }]);
      const { events, done } = await run(h.backend());
      expect(
        events
          .filter((e) => e.type === 'text')
          .map((e) => (e as { text: string }).text)
          .join(''),
      ).toBe('one two three');
      expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
      expect(done.content).toBe('one two three');
    });

    it('returns native tool calls with parsed arguments in the order the model wrote them', async () => {
      h.setScript([
        { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts', offset: 3, b: true } } }] },
      ]);
      const { done } = await run(h.backend());
      expect(done.toolCalls).toHaveLength(1);
      expect(done.toolCalls[0].function.name).toBe('read_file');
      expect(done.toolCalls[0].function.arguments).toEqual({ path: 'a.ts', offset: 3, b: true });
      expect(Object.keys(done.toolCalls[0].function.arguments)).toEqual(['path', 'offset', 'b']);
    });

    it('keeps thinking separate from content', async () => {
      h.setScript([{ thinking: 'let me think ', content: 'answer' }]);
      const { events, done } = await run(h.backend());
      expect(done.thinking.trim()).toBe('let me think');
      expect(done.content).toBe('answer');
      expect(
        events
          .filter((e) => e.type === 'text')
          .map((e) => (e as { text: string }).text)
          .join(''),
      ).not.toMatch(/think/);
      expect(events.some((e) => e.type === 'thinking')).toBe(true);
    });

    it('cancels: throws AbortError and closes the stream so the server stops decoding', async () => {
      h.setScript([{ content: 'a b c d e f g h i j k l m n o p', delayMs: 30 }]);
      const ac = new AbortController();
      const b = h.backend();
      let texts = 0;
      const go = async () => {
        for await (const ev of b.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }], signal: ac.signal })) {
          if (ev.type === 'text' && ++texts === 2) ac.abort();
        }
      };
      await expect(go()).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise((r) => setTimeout(r, 100));
      expect(h.aborted()).toBe(1);
    });

    it('cancels a request that never answers', async () => {
      h.setScript([{ hang: true }]);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await expect(run(h.backend(), ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('maps errors to kinds', async () => {
      await expect(run(h.dead())).rejects.toMatchObject({ kind: 'unavailable' });
      h.setScript([{ error: { status: 400, message: 'registry.ollama.ai/library/m does not support tools' } }]);
      await expect(run(h.backend())).rejects.toMatchObject({ kind: 'no_tools' });
      h.setScript([{ error: { status: 404, message: "model 'm' not found" } }]);
      await expect(run(h.backend())).rejects.toMatchObject({ kind: 'model_not_found' });
      h.setScript([{ error: { status: 500, message: 'boom' } }]);
      const err = await run(h.backend()).catch((e) => e);
      expect(err).toBeInstanceOf(BackendError);
      expect(err.kind).toBe('server');
    });

    it('reports request metrics, including reuse of a repeated prompt', async () => {
      const b = h.backend();
      h.setScript([{ content: 'a' }, { content: 'b' }]);
      const first = (await run(b)).done.metrics;
      const second = (await run(b)).done.metrics;
      expect(first.backend).toBe(b.name);
      expect(first.promptTokens).toBeGreaterThan(0);
      expect(first.cachedTokens).toBe(0);
      expect(second.cachedTokens).toBeGreaterThan(0);
      expect(second.evaluatedTokens).toBe(second.promptTokens - second.cachedTokens);
      expect(second.wallMs).toBeGreaterThanOrEqual(0);
      expect(second.decodeTokens).toBe(10);
      expect(second.doneReason).toBeTruthy();
    });
  });
}

describe('llama-server extras', () => {
  const f = new FakeOpenAI('llama');
  beforeAll(() => f.start());
  afterAll(() => f.close());

  it('tokenizes, renders prompts and reads /props', async () => {
    const b = new LlamaServerBackend(remote(f.base, 'llama-server'));
    expect(await b.tokenize('ab')).toEqual([97, 98]);
    const p = await b.renderPrompt({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(p).toBe('<|user|>hi<|end|><|assistant|>');
    expect((await b.props())?.default_generation_settings?.n_ctx).toBe(8192);
    expect(await b.templateHash()).toMatch(/^[0-9a-f]{12}$/);
  });

  it('sends thinking as template kwargs and replays reasoning_content when asked', async () => {
    const b = new LlamaServerBackend(remote(f.base, 'llama-server'));
    f.script = [{ content: 'ok' }];
    for await (const _ of b.chat({
      model: 'm',
      think: false,
      replayThinking: true,
      templateKwargs: { preserve_thinking: true },
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', thinking: 'why' },
        { role: 'user', content: 'q2' },
      ],
    }));
    const body = f.requests.at(-1)! as {
      chat_template_kwargs: unknown;
      messages: { reasoning_content?: string }[];
      cache_prompt: boolean;
    };
    expect(body.chat_template_kwargs).toEqual({ preserve_thinking: true, enable_thinking: false });
    expect(body.messages[1].reasoning_content).toBe('why');
    expect(body.cache_prompt).toBe(true);
  });
});

describe("llama-server's router (one server for a folder of models)", () => {
  const f = new FakeOpenAI('llama');
  beforeAll(async () => {
    f.routerModels = [
      { id: 'small', status: 'loaded' },
      { id: 'big', status: 'unloaded' },
    ];
    await f.start();
  });
  afterAll(() => f.close());

  it('names the model on /tokenize, /apply-template and /props, which the router needs to pick a server', async () => {
    const b = new LlamaServerBackend(remote(f.base, 'llama-server'));
    expect(await b.tokenize('ab', 'small')).toEqual([97, 98]);
    // A full name works too: the provider prefix is not part of the router's id.
    expect(await b.tokenize('ab', 'fake/small')).toEqual([97, 98]);
    const p = await b.renderPrompt({ model: 'small', messages: [{ role: 'user', content: 'hi' }] });
    expect(p).toBe('<|user|>hi<|end|><|assistant|>');
    expect(await b.templateHash('small')).toMatch(/^[0-9a-f]{12}$/);
  });

  it('reads /props per model: two models on one router have their own templates', async () => {
    const b = new LlamaServerBackend(remote(f.base, 'llama-server'));
    expect((await b.props('small'))?.chat_template).toBeDefined();
    expect((await b.props('big'))?.chat_template).toBeDefined();
    expect(await b.templateHash('small')).not.toBe(await b.templateHash('big'));
    expect((await b.props())?.chat_template).toBeUndefined(); // the router's own /props: no model, no template
  });

  it('sends the id from the folder as the chat model', async () => {
    const b = new LlamaServerBackend(remote(f.base, 'llama-server'));
    f.script = [{ content: 'ok' }];
    for await (const _ of b.chat({ model: 'small', messages: [{ role: 'user', content: 'q' }] }));
    expect(f.requests.at(-1)).toMatchObject({ model: 'small' });
  });
});

describe('/props that fails', () => {
  it('is asked again next time, not remembered as missing', async () => {
    let calls = 0;
    const server = createServer((_req, res) => {
      calls++;
      if (calls === 1) return res.writeHead(503).end('{"error":{"message":"Loading model"}}');
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"chat_template":"x"}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    try {
      const { port } = server.address() as { port: number };
      const b = new LlamaServerBackend(remote(`http://127.0.0.1:${port}`, 'llama-server'));
      expect(await b.templateHash('m')).toBeUndefined();
      expect(await b.templateHash('m')).toMatch(/^[0-9a-f]{12}$/);
    } finally {
      server.close();
    }
  });
});

describe('llama-server started with --api-key', () => {
  // A server that answers /props like `llama-server --api-key k`: 401 unless the bearer token matches.
  const server = createServer((req, res) => {
    if (req.url !== '/props') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== 'Bearer k') {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"chat_template":"x"}');
  });
  beforeAll(() => new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done())));
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  it('sends the API key with /props so the template hash is available', async () => {
    const { port } = server.address() as { port: number };
    const b = new LlamaServerBackend(remote(`http://127.0.0.1:${port}`, 'llama-server'));
    expect(await b.templateHash()).toBeDefined();
  });
});

describe('ollama without a reported cache count', () => {
  it('estimates reuse from prefill time once the cold rate is known', async () => {
    const f = await new FakeOllama().start();
    f.reportCached = false;
    try {
      const b = new OllamaBackend(f.host);
      const { recordColdPrefill } = await import('../src/llm/calibration');
      recordColdPrefill('m', 1000, 1000); // 1 token/ms, like the fake server
      f.script = [{ content: 'a' }, { content: 'b' }];
      const first = (await run(b)).done.metrics;
      const second = (await run(b)).done.metrics;
      expect(b.caps.cachedTokenCount).toBe(false);
      expect(second.cachedEstimated).toBe(true);
      expect(second.cachedTokens).toBeGreaterThan(first.cachedTokens);
    } finally {
      f.close();
    }
  });
});
