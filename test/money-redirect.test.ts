import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { backendFor, chatStream, embed } from '../src/llm/client';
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
    // It says that it is no Ollama, so its models count as here.
    if (req.url === '/api/tags') return void res.writeHead(404).end();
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
  noteOllamaModel(nearHost, nearHost, 'near', {});
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  vi.unstubAllEnvs();
});

const MODELS = ['plain/m', 'llama/m', 'near'];
async function send(model: string, holdsMoney: boolean, signal?: AbortSignal): Promise<string> {
  const messages = [{ role: 'user', content: 'I earn 2500 EUR' }];
  try {
    for await (const _ of chatStream(nearHost, { model, messages, carries: undefined, holdsMoney, signal }));
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

describe('a redirect when the server is asked to render or count a prompt', () => {
  const messages = [{ role: 'user', content: 'x' }];
  const backend = () => backendFor(nearHost, 'llama/m').backend;

  it('is refused with a sentence that blames no money records when there are none', async () => {
    for (const asked of [backend().renderPrompt?.({ model: 'm', messages }), backend().tokenize?.('x', 'm')]) {
      const said = await asked?.then(() => '').catch((e: Error) => e.message);
      expect(said).toContain('passed the request on to another address');
      expect(said).toContain('baseUrl');
      expect(said).not.toContain('money');
    }
    expect(reached).toEqual([]);
  });

  it('and with the usual one when there are', async () => {
    await expect(backend().renderPrompt?.({ model: 'm', messages, holdsMoney: true })).rejects.toThrow(/money records/);
  });
});

describe('a redirect to another address', () => {
  it.each(MODELS)('is not followed by a request to %s that holds money, and the owner reads why', async (model) => {
    for (const signal of [undefined, new AbortController().signal]) {
      const said = await send(model, true, signal);
      expect(said).toContain('passed the request on to another address');
      expect(said).toContain('money records');
    }
    expect(await embed(nearHost, model, ['I earn 2500 EUR'], undefined, true)).toBeUndefined();
    expect(reached).toEqual([]);
  });

  it.each(MODELS)('is followed by any other request to %s, so the test above means something', async (model) => {
    await send(model, false);
    expect(reached.join()).toContain('2500');
  });
});
