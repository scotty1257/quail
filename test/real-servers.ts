import { Socket } from 'node:net';

/**
 * Where the developer's own model servers listen, and the hosted services quail knows by default. A test that adds its
 * own fake server here (real-servers.test.ts) sees what a request to a real one would meet.
 */
export const REAL_SERVERS = new Set([
  ...['127.0.0.1', 'localhost', '[::1]'].flatMap((host) => [`${host}:8080`, `${host}:11434`]),
  'openrouter.ai:443',
  'huggingface.co:443',
]);

const refused: string[] = [];

/** The refusals since the last call: test/setup.ts fails the test that caused them, since quail may catch the error. */
export function takeRefusals(): string[] {
  return refused.splice(0);
}

/** Notes a request to a real server and returns the error it fails with. */
function refusal(address: string): Error {
  const message = `A test asked the real server at ${address}. Point it at a fake (test/fake-ollama.ts, test/fake-openai.ts), and set every model the config names.`;
  refused.push(message);
  return new Error(message);
}

/**
 * `fetch`, but a request to a real model server fails at once with a sentence that names the address. A config that
 * leaves a model or a host at its default points at these, and the test then passed or failed by what the developer's
 * llama-server was doing (#345). Every other address, a fake server on its own port among them, is fetched as usual.
 */
export function refusingRealServers(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (REAL_SERVERS.has(`${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`))
      throw refusal(`${url.origin}${url.pathname}`);
    return fetch(input, init);
  };
}

/**
 * The same for everything that isn't fetch (`quail pull` and pinned requests use node:http and node:https): no socket
 * connects to a real server. The address is all a socket knows, so the message names no path.
 */
export function refuseRealSockets(): void {
  const connect = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
  Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
    const address = addressOf(args);
    if (!address || !REAL_SERVERS.has(address)) return connect.apply(this, args);
    // Later, once whoever connects listens: Node 22's http listens for the error only after connect has returned.
    const error = refusal(address);
    process.nextTick(() => this.destroy(error));
    return this;
  } as typeof Socket.prototype.connect;
}

/** `host:port` of a Socket.connect call, in any of its forms; undefined for a socket file. */
function addressOf(args: unknown[]): string | undefined {
  // net.connect hands its own arguments on as one array: [options, callback].
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const { host, port } =
    typeof first === 'object' && first ? (first as { host?: string; port?: number }) : { host: second, port: first };
  if (port === undefined || Number.isNaN(Number(port))) return undefined;
  const name = typeof host === 'string' ? host : 'localhost';
  return `${name.includes(':') ? `[${name}]` : name}:${port}`;
}
