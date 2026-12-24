import { mkdirSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Capture from '../src/memory/capture';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/*
 * Messages sent one right after the other in the terminal app, the first of which takes a moment to ready: they reach
 * the model in the order they were sent.
 */

/** Called as a turn of any app ends, just before the queued message after it is to start. */
const turnEnds = vi.hoisted(() => ({ act: undefined as ((config: unknown) => void) | undefined }));
vi.mock('../src/memory/capture', async (original) => {
  const real = await original<typeof Capture>();
  return {
    ...real,
    scheduleCapture: (...args: Parameters<typeof real.scheduleCapture>) => {
      turnEnds.act?.(args[0]);
      return real.scheduleCapture(...args);
    },
  };
});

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

  it('sends a message without an image at once, though the server never says and an image went before', async () => {
    const a = await waitingForServer();
    const server = held();
    a.release();
    try {
      await until(() => !!said('first'), 'the image');
      await fake.idle();
      limits();
      fake.showing = server.until;
      for (const text of ['second', 'third']) {
        await a.press(`${text}\r`);
        await until(() => !!said(text), text);
        await fake.idle();
      }
      expect(said('third')).toEqual(['first', 'second', 'third']);
    } finally {
      server.release();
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

describe('what is sent in the moment between a turn and the queued message after it', { timeout: 30_000 }, () => {
  afterEach(() => {
    turnEnds.act = undefined;
  });

  it.each([
    ['a message', 'third', 'third'],
    ['a ! line', '!echo third', '! echo third'],
    ['a custom command', '/later third', '/later third'],
  ])('waits behind that one: %s', async (_what, line, queued) => {
    mkdirSync(`${dir}/commands`, { recursive: true });
    writeFileSync(`${dir}/commands/later.md`, 'Do this: $ARGUMENTS');
    const first = held();
    const second = held();
    fake.responder = (req) => {
      const asked = String(req.messages.at(-1)?.content);
      return { content: 'Done.', until: asked.includes('second') ? second.until : first.until };
    };
    const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
    try {
      await a.press('first\r');
      await until(() => !!said('first'), 'the first message');
      await a.press('second\r');
      await until(() => a.has('queued: second'), 'the second to wait');
      turnEnds.act = (config) => {
        if (config !== a.session.config) return;
        turnEnds.act = undefined;
        void a.press(`${line}\r`);
      };
      first.release();
      await until(() => a.has(`queued: ${queued}`), 'the third to wait');
      await until(() => !!said('second'), 'the second message');
      expect(said('second')).toEqual(['first', 'second']);
      expect(a.has(`queued: ${queued}`)).toBe(true);
      expect(said('third')).toBeUndefined();
      second.release();
      await until(() => !!said('third') || a.has('added to context'), 'the third');
    } finally {
      first.release();
      second.release();
      a.stop();
    }
  });

  it('starts no second turn when a custom command is ready while the message before it is answered', async () => {
    mkdirSync(`${dir}/commands`, { recursive: true });
    writeFileSync(`${dir}/commands/slow.md`, 'Do !`until [ -f gate ]; do sleep 0.05; done; echo first`');
    const answer = held();
    fake.responder = () => ({ content: 'Done.', until: answer.until });
    const a = await fullscreenApp(fake, { columns: 100, rows: 30 });
    try {
      await a.press('second\r');
      await until(() => !!said('second'), 'the message');
      await a.press('/slow\r');
      await until(() => a.has('queued: /slow'), 'the command to wait');
      writeFileSync(`${a.cwd}/gate`, '');
      await wait(200);
      expect(said('first')).toBeUndefined();
      answer.release();
      await until(() => !!said('first'), 'the command');
      expect(said('first')).toEqual(['second', 'first']);
    } finally {
      writeFileSync(`${a.cwd}/gate`, '');
      answer.release();
      a.stop();
    }
  });
});
