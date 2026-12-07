import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenAIBackend } from '../src/llm/openai';
import type { RemoteModel } from '../src/llm/providers';

/**
 * Tool calls from an OpenAI-compatible server whose streamed arguments are not quite JSON. A small model drops a
 * closing brace often; the call must still run with the arguments it meant.
 */

let server: Server;
let base = '';
/** The next reply to send: a status and content type, and the body. */
let next: { status?: number; type?: string; body: string } = { body: '' };

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(next.status ?? 200, { 'Content-Type': next.type ?? 'text/event-stream' });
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

/** A streamed reply with one tool call whose arguments arrive as the given text, ended with finish_reason tool_calls. */
function toolCallSSE(args: string): string {
  const delta = { tool_calls: [{ index: 0, id: 'c0', function: { name: 'write_file', arguments: args } }] };
  return [
    `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
}

/** The arguments the backend reports for a tool call streamed as `args`. */
async function argumentsFor(args: string): Promise<unknown> {
  next = { body: toolCallSSE(args) };
  let done: { toolCalls: { function: { arguments: unknown } }[] } | undefined;
  for await (const ev of new OpenAIBackend(remote()).chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] }))
    if (ev.type === 'done') done = ev;
  return done?.toolCalls[0]?.function.arguments;
}

describe('OpenAI-compatible tool-call arguments', () => {
  it('repairs arguments that miss a closing brace', async () => {
    expect(await argumentsFor('{"path": "a.txt", "content": "hi"')).toEqual({ path: 'a.txt', content: 'hi' });
  });

  it('leaves valid JSON arguments unchanged', async () => {
    expect(await argumentsFor('{"path":"a.txt","content":"hi"}')).toEqual({ path: 'a.txt', content: 'hi' });
  });

  it('gives empty arguments as an empty object', async () => {
    expect(await argumentsFor('')).toEqual({});
  });

  it('never finishes a string that was cut off, so half a file is not written as if whole', async () => {
    expect(await argumentsFor('{"path": "a.txt", "content": "line 1\\nline')).toEqual({});
  });

  it('gives an empty object when the arguments cannot be repaired', async () => {
    expect(await argumentsFor('{"path": a.txt')).toEqual({});
  });
});
