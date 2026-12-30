import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { signInAddressAdvice } from '../src/advice';
import { DEFAULTS } from '../src/config';
import { modelChecks } from '../src/doctor/models';
import type { Backend, BackendError } from '../src/llm/backend';
import { LlamaServerBackend } from '../src/llm/llamaserver';
import { mapOllamaError, OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import { type RemoteModel, setProviders } from '../src/llm/providers';
import { McpClient } from '../src/mcp/client';
import { HttpTransport } from '../src/mcp/http';
import { checkProfile } from '../src/models/profile';
import { ProviderStartError, startableProvider } from '../src/models/providerstart';
import { imageGenTool } from '../src/tools/imagegen';
import { webSearchTool } from '../src/tools/web';
import { holdsSignIn, shownAddress, shownHost, withoutOwnKey, withShownAddresses } from '../src/util/http';

/*
 * An address in a config can hold a key: a user name and password, or `?key=…`. An error is kept in the conversation
 * and shown on every page that has it open, so none of that may be in one.
 */

/** Nothing listens on port 9, and every part of this address but its host and path is a secret. */
const LEAKY = 'http://hidden-user:hidden-word@127.0.0.1:9/v1?key=hidden-key#hidden-part';
/** The same without the user name, which fetch refuses before it tries to connect. */
const QUERY = 'http://127.0.0.1:9/v1?key=hidden-key';

const remote = (baseUrl: string): RemoteModel => ({
  provider: 'corp',
  kind: 'openai',
  id: 'm',
  baseUrl,
  apiKey: 'k',
  keyHint: 'quail setup corp',
  headers: {},
  body: {},
});

/** What a request to the backend fails with. */
async function failure(backend: Backend): Promise<BackendError> {
  try {
    for await (const _ of backend.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] }));
  } catch (e) {
    return e as BackendError;
  }
  throw new Error('the request did not fail');
}

describe('shownAddress', () => {
  it('keeps the scheme, host, port and path, and nothing else', () => {
    expect(shownAddress(LEAKY)).toBe('http://127.0.0.1:9/v1');
    expect(shownAddress('https://openrouter.ai/api/v1')).toBe('https://openrouter.ai/api/v1');
    expect(shownAddress('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
    expect(shownAddress('http://[::1]:8080/')).toBe('http://[::1]:8080');
  });

  it('adds no scheme to an address written without one', () => {
    expect(shownAddress('hidden-user:hidden-word@gpu-box:8080/v1?key=hidden-key')).toBe('gpu-box:8080/v1');
  });

  it('does not repeat an address it can’t read', () => {
    expect(shownAddress('http://hidden-user:hidden-word@[bad/v1')).toBe("an address quail can't read");
  });
});

describe('a password with a slash in it, which ends the host early', () => {
  it('does not read as the path', () => {
    expect(shownAddress('http://hidden-user:12/hidden-word@gpu-box:8080/v1')).toBe("an address quail can't read");
    expect(shownHost('https://hidden-user/hidden-word@mcp.test/s')).toBe("an address quail can't read");
  });

  it('does not either when the slash is its last character', () => {
    expect(shownAddress('http://hidden-user:12/@gpu-box:8080/v1')).toBe("an address quail can't read");
    expect(shownHost('https://hidden-word/@mcp.test/s')).toBe("an address quail can't read");
  });

  it('makes an address that can’t be read one with a sign-in in it', () => {
    expect(holdsSignIn('http://hidden-user:a/hidden-word@gpu-box:8080')).toBe(true);
    expect(holdsSignIn('http://[bad/v1')).toBe(false);
  });

  it('is told from a path that names an owner', () => {
    expect(shownAddress('https://mcp.test/@owner/server')).toBe('https://mcp.test/@owner/server');
    expect(shownHost('https://mcp.test/@owner/server')).toBe('https://mcp.test/…');
  });
});

describe('withoutOwnKey', () => {
  it('hides the key in what a server says about its own address', () => {
    const url = 'https://mcp.test/s/hidden-key/mcp?token=hidden-word';
    expect(withoutOwnKey('Cannot POST /s/hidden-key/mcp', url, true)).toBe('Cannot POST …');
    expect(withoutOwnKey('no route for /s/hidden-key/mcp?token=hidden-word', url, true)).toBe('no route for …');
    expect(withoutOwnKey('no route for /v1?key=hidden-key', 'http://gpu-box/v1?key=hidden-key')).toBe(
      'no route for /v1…',
    );
  });

  it('hides the key by itself too, as a web page or an error quotes it', () => {
    const url = 'https://mcp.test/s/hidden-key/mcp?v=1&token=hidden%2Bword';
    expect(withoutOwnKey('<pre>Cannot POST /s/hidden-key/mcp?v=1&amp;token=hidden%2Bword</pre>', url, true)).toBe(
      '<pre>Cannot POST …?v=1&amp;token=…</pre>',
    );
    expect(withoutOwnKey('{"error":"no server at \\/hidden-key\\/mcp"}', url, true)).toBe(
      '{"error":"no server at \\/…\\/mcp"}',
    );
    expect(withoutOwnKey('version 1: token hidden+word has expired', url, true)).toBe('version 1: token … has expired');
    // Without its escapes, from the path as well, and from a query that is the key alone.
    expect(withoutOwnKey('no server hidden+key==', 'https://mcp.test/s/hidden%2Bkey%3D%3D/mcp', true)).toBe(
      'no server …',
    );
    expect(withoutOwnKey('unknown token hidden-key', 'https://mcp.test/mcp?hidden-key', true)).toBe('unknown token …');
    expect(withoutOwnKey('unknown token hidden+key==', 'https://mcp.test/mcp?hidden%2Bkey==', true)).toBe(
      'unknown token …',
    );
    // A % that escapes nothing leaves the other escapes readable.
    expect(withoutOwnKey('unknown token 100%hidden+key', 'https://mcp.test/mcp?token=100%hidden%2Bkey', true)).toBe(
      'unknown token …',
    );
  });
});

describe('withShownAddresses', () => {
  it('shows each address in a sentence that way, and leaves the sentence as it was', () => {
    expect(withShownAddresses(`No answer from ${LEAKY}.`)).toBe('No answer from http://127.0.0.1:9/v1.');
    expect(withShownAddresses("Can't reach Ollama at http://127.0.0.1:11434. Start it (see https://ollama.com).")).toBe(
      "Can't reach Ollama at http://127.0.0.1:11434. Start it (see https://ollama.com).",
    );
  });

  it('hides the path too for an MCP server, whose path is often its key', () => {
    expect(withShownAddresses(`failed: "https://mcp.test/s/hidden-key/mcp"`, shownHost)).toBe(
      'failed: "https://mcp.test/…"',
    );
  });
});

describe('an error that names a server', () => {
  it('is as careful when a profile does not match', async () => {
    const at = `http://hidden-user:a'hidden-word@127.0.0.1:9`;
    const checks = [
      ...(await checkProfile({ backend: 'ollama', host: at, env: {} } as never, at)),
      ...(await checkProfile({ backend: 'llama-server', id: 'x', url: at, args: [] } as never, at)),
    ];
    expect(checks.map((c) => c.expected)).toEqual(['http://127.0.0.1:9', 'http://127.0.0.1:9']);
    expect(JSON.stringify(checks)).not.toMatch(/hidden/);
  });

  it.each(['http://hidden-user:hidden-word@127.0.0.1:9', 'http://hidden-user:a/hidden-word@127.0.0.1:9'])(
    'is as careful when a web search asks SearXNG at %s',
    async (searxngUrl) => {
      const web = { ...DEFAULTS.web, provider: 'searxng', searxngUrl };
      const ctx = { config: { ...structuredClone(DEFAULTS), web }, signal: AbortSignal.timeout(5000) };
      const error = await webSearchTool.run({ query: 'x' } as never, ctx as never).catch((e: Error) => e);
      expect((error as Error).message).toContain('web.searxngUrl');
      expect((error as Error).message).not.toMatch(/hidden/);
    },
  );

  it('gives no advice to start a server whose address it can’t use', async () => {
    const at = 'http://hidden-user:hidden-word@127.0.0.1:9';
    const checks = [
      ...(await checkProfile({ backend: 'ollama', host: at, env: {} } as never, at)),
      ...(await checkProfile({ backend: 'llama-server', id: 'x', url: at, args: [] } as never, at)),
    ];
    expect(checks.map((c) => c.fix)).toEqual([
      'take the user name and password out of `host` in the profile',
      'take the user name and password out of `url` in the profile',
    ]);
  });

  it.each([
    ['an OpenAI-compatible provider', new OpenAIBackend(remote(QUERY)), 'http://127.0.0.1:9/v1'],
    ['Ollama', new OllamaBackend('http://127.0.0.1:9'), 'http://127.0.0.1:9'],
  ])('says where %s is, without the key in its address', async (_, backend, shown) => {
    const { message } = await failure(backend as Backend);
    expect(message).toContain(shown);
    expect(message).not.toMatch(/hidden/);
  });

  it('is as careful when llama-server is asked to count tokens', async () => {
    const error = await new LlamaServerBackend(remote(QUERY)).tokenize('text').catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^Can't reach llama-server at http:\/\/127\.0\.0\.1:9/);
    expect((error as Error).message).not.toMatch(/hidden/);
  });

  it('is as careful with the address Ollama’s client quotes', () => {
    const quoted = `Request cannot be constructed from a URL that includes credentials: ${LEAKY}`;
    expect(mapOllamaError(new TypeError(quoted), LEAKY).message).not.toMatch(/hidden/);
  });

  it('is as careful for a server quail can’t start', () => {
    const providers = { corp: { baseUrl: LEAKY.replace('127.0.0.1', 'gpu-box'), start: ['/bin/x'] } };
    const start = () => startableProvider({ ...structuredClone(DEFAULTS), providers } as never, 'corp/m');
    expect(start).toThrow(ProviderStartError);
    expect(start).toThrow(/\(it is http:\/\/gpu-box:9\/v1\)$/);
  });

  it('is as careful in quail doctor', async () => {
    const host = 'http://hidden-user:hidden-word@127.0.0.1:9';
    const models = { ...DEFAULTS.models, fast: 'small' };
    const checks = await modelChecks({ ...structuredClone(DEFAULTS), models, host });
    const ollama = checks.find((c) => c.name === 'Ollama');
    expect(ollama?.detail).toMatch(/^http:\/\/127\.0\.0\.1:9: Quail can't use an address .* Take that out of `host`/);
    // Starting Ollama wouldn't help.
    expect(ollama?.fix).toBeUndefined();
    expect(JSON.stringify(checks)).not.toMatch(/hidden/);
  });

  it('is as careful for an MCP server, and hides its path', async () => {
    const why = await new Promise<string>((resolve) => {
      const events = { onRequestOpened: () => true, onRequestFailed: (_: number, reason: string) => resolve(reason) };
      new HttpTransport({ url: 'http://127.0.0.1:9/s/hidden-key/mcp?token=hidden-word' }, events as never).send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
      } as never);
    });
    expect(why).toMatch(/^can't reach http:\/\/127\.0\.0\.1:9\/…: /);
    expect(why).not.toMatch(/hidden/);
  });
});

describe('a server that repeats its own address in an error', () => {
  let server: Server;
  let root: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      const isPage = req.url?.startsWith('/page');
      res.writeHead(isPage ? 200 : 404, { 'content-type': 'text/plain' }).end(`Cannot ${req.method} ${req.url}`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const mcpFailure = (url: string) =>
    new Promise<string>((resolve) => {
      const events = {
        onRequestOpened: () => true,
        onRequestFailed: (_: number, reason: string) => resolve(reason),
        onText: () => {},
      };
      new HttpTransport({ url }, events as never).send({ jsonrpc: '2.0', id: 1, method: 'initialize' } as never);
    });

  it('has the key taken out of it for an MCP server', async () => {
    expect(await mcpFailure(`${root}/s/hidden-key/mcp?token=hidden-word`)).toBe('HTTP 404: Cannot POST …');
    expect(await mcpFailure(`${root}/page/hidden-key`)).toBe('the reply was not JSON: Cannot POST …');
  });

  it('has the key taken out of it for a provider', async () => {
    const { message } = await failure(new OpenAIBackend(remote(`${root}/v1?key=hidden-key`)));
    expect(message).toMatch(/^corp 404: Cannot POST \/v1/);
    expect(message).not.toMatch(/hidden/);
  });
});

describe('an MCP server that answers with an error of its own', () => {
  /** The method that fails, with the path and query of the address in its message as the server got them. */
  let failing: string;
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, method } = JSON.parse(body || '{}');
      if (id === undefined) return void res.writeHead(202).end();
      const answers: Record<string, unknown> = {
        initialize: { capabilities: { tools: {}, resources: {} } },
        'tools/list': { tools: [{ name: 'add', inputSchema: { type: 'object' } }] },
        'resources/list': { resources: [] },
        'resources/templates/list': { resourceTemplates: [] },
      };
      const error = { code: -32000, message: `no account at ${req.url}` };
      const reply = method === failing ? { error } : { result: answers[method] };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/team-notes/hidden-key/mcp?token=hidden-word`;
  });
  afterAll(() => void server.close());

  it.each(['initialize', 'tools/list'])('has the key taken out when %s fails the start', async (method) => {
    failing = method;
    await expect(new McpClient('team-notes', { url }).start(5000)).rejects.toThrow(/^no account at …$/);
  });

  it('has the key taken out of the warning about a list, which keeps the server’s name', async () => {
    failing = 'resources/list';
    const client = new McpClient('team-notes', { url });
    await client.start(5000);
    expect(client.warnings).toEqual([
      'MCP server "team-notes": couldn\'t list its resources (no account at …); they won\'t be offered.',
    ]);
  });

  it('keeps quail’s own words when the server can’t be reached', async () => {
    const client = new McpClient('team-notes', { url: 'http://127.0.0.1:9/team-notes/hidden-key/mcp' });
    await expect(client.start(5000)).rejects.toThrow(
      /^MCP server "team-notes": can't reach http:\/\/127\.0\.0\.1:9\/…: /,
    );
  });

  it('keeps the words of a tool’s error, which the model works with', async () => {
    failing = 'tools/call';
    const client = new McpClient('team-notes', { url });
    await client.start(5000);
    await expect(client.callTool('add', {})).rejects.toThrow('no account at /team-notes/hidden-key/mcp');
  });
});

describe('an address with a user name or password in it, which fetch refuses', () => {
  afterEach(() => {
    setProviders(DEFAULTS.providers);
    vi.unstubAllEnvs();
  });

  it('is told from one without', () => {
    const held = [LEAKY, 'https://hidden-key@api.test/v1', 'hidden-user:hidden-word@gpu-box:8080/v1'];
    expect(held.map(holdsSignIn)).toEqual([true, true, true]);
    const free = [QUERY, 'http://[::1]:8080/v1', 'gpu-box:8080', 'https://api.test/@user/v1', 'http://[bad/v1'];
    expect(free.map(holdsSignIn)).toEqual([false, false, false, false, false]);
  });

  it.each([
    ['a chat', () => failure(new OpenAIBackend(remote(LEAKY)))],
    ['a chat without a key', () => failure(new OpenAIBackend({ ...remote(LEAKY), apiKey: undefined }))],
    ['a chat with llama-server', () => failure(new LlamaServerBackend(remote(LEAKY)))],
    ['a count of tokens', () => new LlamaServerBackend(remote(LEAKY)).tokenize('x').catch((e: Error) => e)],
  ])('says for %s what quail can’t use and where the key goes', async (_, ask) => {
    const { message } = (await ask()) as Error;
    expect(message).toBe(
      "Quail can't use an address with a user name or password in it. Take that out of baseUrl under [providers.corp] in config.toml, then restart quail. The key goes in on its own: run quail setup corp.",
    );
  });

  it('names the place for the key in the app and on quail web', () => {
    expect(signInAddressAdvice({ provider: 'corp' }, 'app')).toBe(
      "Quail can't use an address with a user name or password in it. Take that out of baseUrl under [providers.corp] in config.toml (Settings ▸ Engine), then quit and reopen Quail. The key goes in on its own: set apiKey under [providers.corp] in config.toml (Settings ▸ Engine).",
    );
    expect(signInAddressAdvice({ provider: 'corp' }, 'web')).toContain('in config.toml on the server, then restart');
  });

  it('is what quail doctor finds wrong with the provider, key or not', async () => {
    const providers = { corp: { baseUrl: LEAKY, apiKey: 'k' } };
    setProviders(providers as never);
    const checks = await modelChecks({ ...structuredClone(DEFAULTS), providers, models: { fast: 'corp/m' } } as never);
    expect(checks).toMatchObject([
      { name: 'Provider corp', status: 'fail', fix: signInAddressAdvice({ provider: 'corp' }) },
    ]);
    expect(JSON.stringify(checks)).not.toMatch(/hidden/);
  });

  it('is said when a picture is asked for', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'k');
    setProviders({ openrouter: { ...DEFAULTS.providers.openrouter, baseUrl: LEAKY } });
    const fetchImpl = vi.fn();
    const hosted = { ...DEFAULTS, images: { ...DEFAULTS.images, local: false } };
    const ctx = { cwd: '/', config: hosted, signal: new AbortController().signal };
    const refused = await imageGenTool(hosted, { fetchImpl }).run({ prompt: 'a quail' }, ctx as never);
    expect(refused).toMatchObject({ output: signInAddressAdvice({ provider: 'openrouter' }), isError: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('is said of an MCP server, whose key goes in its headers', async () => {
    const why = await new Promise<string>((resolve) => {
      const events = { onRequestOpened: () => true, onRequestFailed: (_: number, reason: string) => resolve(reason) };
      const message = { jsonrpc: '2.0', id: 1, method: 'initialize' };
      new HttpTransport({ url: LEAKY }, events as never).send(message as never);
    });
    expect(why).toBe(
      "can't reach http://127.0.0.1:9/…: quail can't use an address with a user name or password in it; give the key in its headers",
    );
  });

  it('is said of Ollama’s host too, which has no key', async () => {
    const { message } = await failure(new OllamaBackend('http://hidden-user:hidden-word@127.0.0.1:9') as Backend);
    expect(message).toBe(
      "Quail can't use an address with a user name or password in it. Take that out of `host` in config.toml, or OLLAMA_HOST, then restart quail.",
    );
  });
});
