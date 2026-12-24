import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BackendError } from '../src/llm/backend';
import { llamaLogPath } from '../src/llm/llamalog';
import { OpenAIBackend } from '../src/llm/openai';
import type { RemoteModel } from '../src/llm/providers';

/** What an OpenAI-compatible server's error replies look like to the person using quail. */

let server: Server;
let base = '';
let next: { status: number; type: string; body: string; headers?: Record<string, string> } = {
  status: 200,
  type: 'text/plain',
  body: '',
};

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(next.status, { 'Content-Type': next.type, ...next.headers });
      res.end(next.body);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => server.close());

const remote = (): RemoteModel => ({
  provider: 'fake',
  kind: 'openai',
  id: 'm',
  baseUrl: base,
  apiKey: 'k',
  keyHint: 'quail setup fake',
  headers: {},
  body: {},
});

/** The error a request gets when the server answers with this status, content type and body. */
async function errorFor(
  status: number,
  type: string,
  body: string,
  headers?: Record<string, string>,
): Promise<BackendError> {
  next = { status, type, body, headers };
  try {
    for await (const _ of new OpenAIBackend(remote()).chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] }));
  } catch (e) {
    return e as BackendError;
  }
  throw new Error(`no error for ${status}`);
}

describe('OpenAI-compatible error replies', () => {
  it('names the cause from llama-server.log when the router answers that a model failed to load', async () => {
    mkdirSync(dirname(llamaLogPath()), { recursive: true });
    writeFileSync(
      llamaLogPath(),
      [
        '0.06.047.804 I srv          load: spawning server instance with name=nb on port 4242',
        "[4242] 0.00.052.338 E llama_model_load: error loading model architecture: unknown model architecture: 'nb4'",
      ].join('\n'),
    );
    const err = await errorFor(
      500,
      'application/json',
      JSON.stringify({ error: { code: 500, message: 'model name=nb failed to load', type: 'server_error' } }),
    );
    expect(err.message).toMatch(
      /^llama-server couldn't load nb: error loading model architecture: unknown model architecture: 'nb4'\. This llama\.cpp doesn't support the model's 'nb4' architecture/,
    );
  });

  it('says a 429 is a rate limit, with what to do', async () => {
    const err = await errorFor(
      429,
      'application/json',
      JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-min' } }),
    );
    expect(err.message).toContain('fake is rate-limiting requests (429)');
    expect(err.message).toContain('Rate limit exceeded: free-models-per-min');
    expect(err.message).toContain('Wait');
    expect(err.kind).toBe('rate_limit');
    expect(err.status).toBe(429);
  });

  it('says how long the server asks to wait, in seconds or as a date', async () => {
    const busy = JSON.stringify({ error: { message: 'busy' } });
    const askedToWait = (value: string) => errorFor(503, 'application/json', busy, { 'Retry-After': value });
    expect(await askedToWait('45')).toMatchObject({
      retryAfterMs: 45_000,
      message: 'fake 503: busy. Try again in 45 seconds.',
    });
    const inTenMinutes = await askedToWait(new Date(Date.now() + 600_000).toUTCString());
    expect(inTenMinutes.message).toBe('fake 503: busy. Try again in 10 minutes.');
    expect(inTenMinutes.retryAfterMs! / 1000).toBeCloseTo(600, -1);
    for (const nothing of ['soon', '-5', ''])
      expect((await askedToWait(nothing)).retryAfterMs, nothing).toBeUndefined();
  });

  it("shows a stream error in the server's own words, however it wraps them", async () => {
    const inStream = async (error: unknown) =>
      (await errorFor(200, 'text/event-stream', `data: ${JSON.stringify({ error })}\n\n`)).message;
    expect(await inStream('model overloaded, come back later')).toBe('fake: model overloaded, come back later');
    expect(await inStream({ message: 'no slots' })).toBe('fake: no slots');
    expect(await inStream({ code: 500, type: 'overloaded' })).toBe('fake: {"code":500,"type":"overloaded"}');
  });

  it('replaces a proxy HTML error page with a plain sentence', async () => {
    const err = await errorFor(
      502,
      'text/html',
      '<html><head><title>502 Bad Gateway</title></head><body><center>nginx</center></body></html>',
    );
    expect(err.message).toContain('502');
    expect(err.message).toContain('HTML error page');
    expect(err.message).toContain(base);
    expect(err.message).not.toContain('<html');
    expect(err.kind).toBe('server');
  });

  it('recognises a doctype in any case, whatever the content type says', async () => {
    const err = await errorFor(503, 'text/plain', '  <!DOCTYPE HTML><title>Service Unavailable</title>');
    expect(err.message).toContain('503');
    expect(err.message).not.toContain('DOCTYPE');
  });
});
