import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BackendError } from '../src/llm/backend';
import { OpenAIBackend } from '../src/llm/openai';
import type { RemoteModel } from '../src/llm/providers';

/** What an OpenAI-compatible server's error replies look like to the person using quail. */

let server: Server;
let base = '';
let next: { status: number; type: string; body: string } = { status: 200, type: 'text/plain', body: '' };

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(next.status, { 'Content-Type': next.type });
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
async function errorFor(status: number, type: string, body: string): Promise<BackendError> {
  next = { status, type, body };
  try {
    for await (const _ of new OpenAIBackend(remote()).chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] }));
  } catch (e) {
    return e as BackendError;
  }
  throw new Error(`no error for ${status}`);
}

describe('OpenAI-compatible error replies', () => {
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
