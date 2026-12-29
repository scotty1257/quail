import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatStream, embed } from '../src/llm/client';
import { DEFAULT_PROVIDERS, noteOllamaModel, setProviders } from '../src/llm/providers';
import { stubDataFolder } from './money-fixture';

/**
 * A server on this Mac that passes requests on to another address with a 307, which `fetch` follows with the body.
 * `elsewhere` stands for that address: nothing of a conversation with money records may get there.
 */

let reached: string[] = [];
let near: Server;
let far: Server;
let nearHost = '';
let farHost = '';

const listening = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );

beforeAll(async () => {
  far = createServer((req, res) => {
    let body = '';
    req.on('data', (part) => (body += part));
    req.on('end', () => {
      reached.push(`${req.method} ${body}`);
      res.writeHead(500).end('{}');
    });
  });
  farHost = await listening(far);
  near = createServer((req, res) => {
    req.resume();
    res.writeHead(307, { Location: `${farHost}${req.url}` }).end();
  });
  nearHost = await listening(near);
});
afterAll(() => {
  near.close();
  far.close();
});
beforeEach(() => {
  reached = [];
  stubDataFolder('money-redirect');
  setProviders({
    ...DEFAULT_PROVIDERS,
    plain: { baseUrl: `${nearHost}/v1` },
    llama: { baseUrl: `${nearHost}/v1`, kind: 'llama-server' },
  });
  noteOllamaModel('near', {});
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  vi.unstubAllEnvs();
});

const MODELS = ['plain/m', 'llama/m', 'near'];
async function send(model: string, holdsMoney: boolean, signal?: AbortSignal): Promise<string> {
  const messages = [{ role: 'user', content: 'I earn 2500 EUR' }];
  try {
    for await (const _ of chatStream(nearHost, { model, messages, holdsMoney, signal }));
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

describe('a redirect to another address', () => {
  it.each(MODELS)('is not followed by a request to %s that holds money, and the owner reads why', async (model) => {
    for (const signal of [undefined, new AbortController().signal]) {
      const said = await send(model, true, signal);
      expect(said).toContain('passed the request on to another address');
      expect(said).toContain('money records');
    }
    expect(await embed(nearHost, model, ['I earn 2500 EUR'], true)).toBeUndefined();
    expect(reached).toEqual([]);
  });

  it.each(MODELS)('is followed by any other request to %s, so the test above means something', async (model) => {
    await send(model, false);
    expect(reached.join()).toContain('2500');
  });
});
