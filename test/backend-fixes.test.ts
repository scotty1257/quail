import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS, requestCtx } from '../src/config';
import { saveKey } from '../src/config/credentials';
import type { BackendError } from '../src/llm/backend';
import { resetCalibrationCache } from '../src/llm/calibration';
import { chatStream, type StreamEvent, warmup } from '../src/llm/client';
import { OpenAIBackend } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, type RemoteModel, setProviders } from '../src/llm/providers';

/** Regression tests for the backend fixes AGENT-2/3/4. Every server here is a local stub on port 0. */

type Handler = (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void;

const servers: Server[] = [];

async function stub(handler: Handler): Promise<{ base: string; requests: Record<string, unknown>[] }> {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ ...body, url: req.url, authorization: req.headers.authorization });
      handler(body, req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const sseLine = (j: object | string) => `data: ${typeof j === 'string' ? j : JSON.stringify(j)}\n\n`;

/** A complete OpenAI-style streamed reply. */
function sseReply(res: ServerResponse, text: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(sseLine({ choices: [{ delta: { content: text } }] }));
  res.write(sseLine({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
  res.end(sseLine('[DONE]'));
}

const jsonError = (res: ServerResponse, status: number, message: string) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message } }));

const remote = (base: string): RemoteModel => ({
  provider: 'stub',
  kind: 'openai',
  id: 'm',
  baseUrl: `${base}/v1`,
  apiKey: 'k',
  keyHint: 'quail setup stub',
  headers: {},
  body: {},
});

const tools = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'read',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
];

/** Run a generator to the end, keeping every event it yielded before it finished or threw. */
async function drain<T>(gen: AsyncGenerator<T>): Promise<{ events: T[]; error?: unknown }> {
  const events: T[] = [];
  try {
    for await (const ev of gen) events.push(ev);
    return { events };
  } catch (error) {
    return { events, error };
  }
}

const doneOf = (events: StreamEvent[]) =>
  events.find((e) => e.type === 'done') as Extract<StreamEvent, { type: 'done' }>;

// Set for the whole file (vi.stubEnv would be undone by the afterEach below), and put back afterwards.
const savedDataDir = process.env.QUAIL_DATA_DIR;
beforeAll(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-backend-fixes-'));
  resetCalibrationCache();
});
afterAll(() => {
  if (savedDataDir === undefined) delete process.env.QUAIL_DATA_DIR;
  else process.env.QUAIL_DATA_DIR = savedDataDir;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setProviders(DEFAULT_PROVIDERS);
});

afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

describe('AGENT-2: a key saved mid-session', () => {
  it('reaches the next request without a restart, and a rotated key replaces the old one', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-keys-')));
    vi.stubEnv('STUB_API_KEY', '');
    const s = await stub((_b, req, res) =>
      req.headers.authorization === 'Bearer sk-new' ? sseReply(res, 'ok') : jsonError(res, 401, 'bad key'),
    );
    setProviders({ ...DEFAULT_PROVIDERS, stub: { baseUrl: `${s.base}/v1`, apiKeyEnv: 'STUB_API_KEY' } });
    const ask = () =>
      drain(
        chatStream('http://unused', {
          model: 'stub/m',
          messages: [{ role: 'user', content: 'hi' }],
          carries: undefined,
          holdsMoney: false,
        }),
      );

    // Picked before connecting: no key at all.
    expect((await ask()).error).toMatchObject({ kind: 'auth' });

    // /connect saves a key (the same saveKey call the UI makes); a wrong one is sent and rejected…
    saveKey('stub', 'sk-old');
    expect((await ask()).error).toMatchObject({ kind: 'auth', status: 401 });
    expect(s.requests.at(-1)?.authorization).toBe('Bearer sk-old');

    // …and rotating it takes effect on the very next request.
    saveKey('stub', 'sk-new');
    const { events, error } = await ask();
    expect(error).toBeUndefined();
    expect(doneOf(events).message.content).toBe('ok');
    expect(s.requests.at(-1)?.authorization).toBe('Bearer sk-new');
  });
});

describe('AGENT-3: warmup', () => {
  async function ollamaStub() {
    return stub((_b, req, res) => {
      if (req.url === '/api/generate') return res.end(JSON.stringify({ done: true, response: '' }));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(
        `${JSON.stringify({ message: { role: 'assistant', content: 'hi' }, done: false })}\n${JSON.stringify({
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 1,
          prompt_eval_cached_count: 0,
          eval_count: 1,
        })}\n`,
      );
    });
  }

  async function warmThenChat(config: Config) {
    const s = await ollamaStub();
    await warmup(s.base, 'm', '30m', requestCtx(config, 'm'));
    await drain(
      chatStream(s.base, {
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        carries: undefined,
        holdsMoney: false,
        numCtx: requestCtx(config, 'm'),
      }),
    );
    const opts = (url: string) => s.requests.find((r) => r.url === url)?.options as { num_ctx?: number } | undefined;
    return { warm: opts('/api/generate'), chat: opts('/api/chat') };
  }

  it('loads the model at the num_ctx the first chat sends, so Ollama does not reload it', async () => {
    const config: Config = { ...DEFAULTS, context: { ...DEFAULTS.context, m: 16384 } };
    const { warm, chat } = await warmThenChat(config);
    expect(chat?.num_ctx).toBe(16384);
    expect(warm?.num_ctx).toBe(16384);
  });

  it('sends no num_ctx when a pinned profile leaves it to the Modelfile', async () => {
    const config: Config = { ...DEFAULTS, context: { ...DEFAULTS.context, m: 16384 }, pinned: ['m'] };
    const { warm, chat } = await warmThenChat(config);
    expect(chat?.num_ctx).toBeUndefined();
    expect(warm?.num_ctx).toBeUndefined();
  });
});

describe('AGENT-4: a 4xx that mentions tools', () => {
  const OVERFLOW =
    "This endpoint's maximum context length is 32768 tokens. However, you requested about 40000 tokens (30000 of text input, 6000 of tool input, 4000 in the output). Please reduce the length of either one.";

  const kindFor = async (status: number, message: string) => {
    const s = await stub((_b, _req, res) => jsonError(res, status, message));
    const { error } = await drain(
      new OpenAIBackend(remote(s.base)).chat({ model: 'm', messages: [{ role: 'user', content: 'x' }], tools }),
    );
    return (error as BackendError).kind;
  };

  it('is not "no tools" when it is a context overflow or a rate limit', async () => {
    expect(await kindFor(400, OVERFLOW)).toBe('bad_request');
    expect(await kindFor(429, 'Rate limit exceeded for requests with tools, retry in 10s')).not.toBe('no_tools');
    expect(await kindFor(400, 'Thinking is not available: maximum context length exceeded')).not.toBe('no_think');
  });

  it('is "no tools" for the phrasings servers use when a model cannot call tools', async () => {
    expect(await kindFor(404, 'No endpoints found that support tool use. To learn more about provider routing…')).toBe(
      'no_tools',
    );
    expect(await kindFor(400, 'registry.ollama.ai/library/m does not support tools')).toBe('no_tools');
    expect(
      await kindFor(400, '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'),
    ).toBe('no_tools');
    expect(await kindFor(400, 'tools param requires --jinja flag')).toBe('no_tools');
    expect(await kindFor(400, 'Function calling is not supported for this model')).toBe('no_tools');
    expect(await kindFor(400, 'Tool calling not supported')).toBe('no_tools');
  });

  it('does not stop sending tools to the model after a context overflow', async () => {
    let n = 0;
    const s = await stub((_b, _req, res) => (n++ === 0 ? jsonError(res, 400, OVERFLOW) : sseReply(res, 'ok')));
    setProviders({ ...DEFAULT_PROVIDERS, ctx: { baseUrl: `${s.base}/v1`, apiKey: 'k' } });
    const ask = () =>
      drain(
        chatStream('http://unused', {
          model: 'ctx/overflow',
          messages: [{ role: 'user', content: 'x' }],
          carries: undefined,
          holdsMoney: false,
          tools,
        }),
      );
    expect((await ask()).error).toMatchObject({
      kind: 'bad_request',
      status: 400,
      message: expect.stringMatching(/longer than this model's context window\. Run \/compact/),
    });
    await ask();
    expect(s.requests).toHaveLength(2);
    expect(s.requests[1].tools).toEqual(tools);
  });
});
