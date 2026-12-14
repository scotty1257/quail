import { once } from 'node:events';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeOllama } from './fake-ollama';

const fakes: FakeOllama[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.close();
});

/**
 * Send a whole chat request and hang up without reading the answer, as a turn aborted just after its request went
 * out does. Returns with the request written but not yet read by the server: nothing here waits for it.
 */
async function sendChatAndHangUp(host: string) {
  const socket = connect(Number(new URL(host).port), '127.0.0.1');
  await once(socket, 'connect');
  const body = JSON.stringify({ model: 'small', messages: [{ role: 'user', content: 'from the test before' }] });
  socket.write(
    `POST /api/chat HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  socket.destroy();
}

async function chat(host: string): Promise<string> {
  const body = JSON.stringify({ model: 'small', messages: [{ role: 'user', content: 'from this test' }] });
  return (await fetch(`${host}/api/chat`, { method: 'POST', body })).text();
}

describe('FakeOllama between tests', () => {
  it('idle() waits out a request still on its way, so it cannot take the next test its first reply (#123)', async () => {
    const fake = await new FakeOllama().start();
    fakes.push(fake);
    await sendChatAndHangUp(fake.host);
    await fake.idle();
    expect(fake.requests.map((r) => r.messages[0].content)).toEqual(['from the test before']);
    fake.reset();
    fake.script = [{ content: 'the-scripted-reply' }];
    expect(await chat(fake.host)).toContain('the-scripted-reply');
    expect(fake.requests.map((r) => r.messages[0].content)).toEqual(['from this test']);
  });
});
