import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { saveKey } from '../src/credentials';
import { resetCalibrationCache } from '../src/llm/calibration';
import { chatStream, type StreamEvent } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';

/** Regression tests for the backend fixes AGENT-2. Every server here is a local stub on port 0. */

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

beforeAll(() => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-backend-fixes-'));
  resetCalibrationCache();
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
      drain(chatStream('http://unused', { model: 'stub/m', messages: [{ role: 'user', content: 'hi' }] }));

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
