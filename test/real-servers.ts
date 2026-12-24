/** Where the developer's own model servers listen, and the hosted provider quail knows by default. */
const REAL_SERVERS = new Set([
  ...['127.0.0.1', 'localhost', '[::1]'].flatMap((host) => [`${host}:8080`, `${host}:11434`]),
  'openrouter.ai',
]);

/**
 * `fetch`, but a request to a real model server fails at once with a sentence that names the address. A config that
 * leaves a model or a host at its default points at these, and the test then passed or failed by what the developer's
 * llama-server was doing (#345). Every other address, a fake server on its own port among them, is fetched as usual.
 */
export function refusingRealServers(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (REAL_SERVERS.has(url.host))
      throw new Error(
        `A test asked the real server at ${url.origin}${url.pathname}. Point it at a fake (test/fake-ollama.ts, test/fake-openai.ts), and set every model the config names.`,
      );
    return fetch(input, init);
  };
}
