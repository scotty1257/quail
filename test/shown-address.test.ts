import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { modelChecks } from '../src/doctor/models';
import type { Backend, BackendError } from '../src/llm/backend';
import { LlamaServerBackend } from '../src/llm/llamaserver';
import { mapOllamaError, OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import type { RemoteModel } from '../src/llm/providers';
import { HttpTransport } from '../src/mcp/http';
import { ProviderStartError, startableProvider } from '../src/models/providerstart';
import { shownAddress, shownHost, withShownAddresses } from '../src/util/http';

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
  it.each([
    ['an OpenAI-compatible provider', new OpenAIBackend(remote(QUERY)), 'http://127.0.0.1:9/v1'],
    ['one whose address holds a password', new OpenAIBackend(remote(LEAKY)), 'http://127.0.0.1:9/v1'],
    ['Ollama', new OllamaBackend('http://hidden-user:hidden-word@127.0.0.1:9'), 'http://127.0.0.1:9'],
  ])('says where %s is, without the key in its address', async (_, backend, shown) => {
    const { message } = await failure(backend as Backend);
    expect(message).toContain(shown);
    expect(message).not.toMatch(/hidden/);
  });

  it('is as careful when llama-server is asked to count tokens', async () => {
    const error = await new LlamaServerBackend(remote(LEAKY)).tokenize('text').catch((e: Error) => e);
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
    expect(checks.find((c) => c.name === 'Ollama')?.detail).toMatch(/^http:\/\/127\.0\.0\.1:9: /);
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
