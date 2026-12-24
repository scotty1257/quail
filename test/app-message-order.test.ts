import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/*
 * Messages sent one right after the other in the terminal app, the first of which takes a moment to ready: they reach
 * the model in the order they were sent.
 */
const fake = new FakeOllama();
let dir = '';
beforeAll(async () => {
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  fake.capabilities = ['completion', 'tools', 'vision'];
  dir = tempDir('message-order');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

/** Which of the messages the last request that holds `last` has, in order. */
const said = (last: string) =>
  fake.requests
    .findLast((r) => r.messages.some((m) => m.role === 'user' && m.content.includes(last)))
    ?.messages.filter((m) => m.role === 'user')
    .map((m) => ['first', 'second', 'third'].find((word) => m.content.includes(word)));

/** The app, with the message "first" just sent: it names an image, and the server hasn't said if the model takes one. */
async function waitingForServer() {
  writeFileSync(`${dir}/photo.png`, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const server = held();
  fake.showing = server.until;
  const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
  await a.press(`first @${dir}/photo.png \r`);
  return { ...a, release: server.release };
}

/** Makes the time limits quail sets on its requests run out when the test says so; `asked` has each one's length. */
function limits() {
  const asked: { ms: number; runOut: () => void }[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const limit = new AbortController();
    asked.push({ ms, runOut: () => limit.abort(new DOMException('timed out', 'TimeoutError')) });
    return limit.signal;
  });
  return asked;
}

describe('messages sent one right after the other', { timeout: 30_000 }, () => {
  it('keeps the order when the first waits for the server to say whether the model takes images', async () => {
    const a = await waitingForServer();
    try {
      await a.press('second\r');
      await wait(100);
      expect(said('second')).toBeUndefined();
      a.release();
      await until(() => !!said('second'), 'the second message');
      expect(said('second')).toEqual(['first', 'second']);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('runs a ! line after the message before it, also when both come in one read', async () => {
    const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
    try {
      await a.press('first\r!echo second\r');
      await until(() => a.has('added to context'), 'the shell line');
      await a.press('third\r');
      await until(() => !!said('third'), 'the third message');
      expect(said('third')).toEqual(['first', 'second', 'third']);
    } finally {
      a.stop();
    }
  });

  it('sends the next message when the one before it is refused', async () => {
    fake.capabilities = ['completion', 'tools'];
    const a = await waitingForServer();
    try {
      await a.press('second\r');
      a.release();
      await until(() => !!said('second'), 'the second message');
      expect(said('second')).toEqual(['second']);
      expect(said('first')).toBeUndefined();
    } finally {
      a.release();
      a.stop();
    }
  });

  it('sends an image when the server never says whether the model takes one, and holds nothing for long', async () => {
    const asked = limits();
    const a = await waitingForServer();
    try {
      await a.press('second\r');
      await until(() => asked.length === 1, 'the question');
      expect(said('first')).toBeUndefined();
      asked[0].runOut();
      // The turn asks once more, to leave out the pictures of a model that can't see them.
      await until(() => asked.length === 2, 'the turn');
      asked[1].runOut();
      await until(() => !!said('second'), 'the second message');
      expect(said('second')).toEqual(['first', 'second']);
      expect(
        fake.requests.find((r) => r.messages.at(-1)?.content.includes('first'))?.messages.at(-1)?.images,
      ).toHaveLength(1);
      expect(Math.max(...asked.map((limit) => limit.ms))).toBeLessThanOrEqual(5000);
    } finally {
      a.release();
      a.stop();
    }
  });
});
