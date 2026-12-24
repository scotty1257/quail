import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/*
 * A message with an image, sent in the terminal app while the server hasn't said whether the model sees images: it is
 * on screen while it waits, it can be taken back, and no command moves it into another conversation.
 */
const fake = new FakeOllama();
let dir = '';
beforeAll(() => fake.start());
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  fake.capabilities = ['completion', 'tools', 'vision'];
  dir = tempDir('waiting-message');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

const [ESC, CTRL_C, UP] = ['\x1b', '\x03', '\x1b[A'];
const ASKING = 'asking if the model sees images: ';

/** Whether a request to the model holds `text`. */
const isSent = (text: string) => fake.requests.some((r) => r.messages.some((m) => m.content.includes(text)));

/** The app with `zebra` sent, which names an image, while the server is asked about images and doesn't answer yet. */
async function waiting(o: { rows?: number } = {}) {
  writeFileSync(`${dir}/p.png`, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const server = held();
  fake.showing = server.until;
  const a = await fullscreenApp(fake, { columns: 160, rows: o.rows ?? 30 });
  await a.press(`zebra @${dir}/p.png \r`);
  await until(() => a.has(ASKING), 'the message to wait on screen');
  return {
    ...a,
    release: server.release,
    end: () => {
      server.release();
      a.stop();
    },
  };
}

describe('a message that waits for the server to say whether the model sees images', { timeout: 30_000 }, () => {
  it('is on screen with why it waits and how to take it back, until it is sent', async () => {
    const a = await waiting();
    try {
      const line = a.screen().find((l) => l.includes(ASKING));
      expect(line).toContain('zebra @');
      expect(line).toContain('esc to edit');
      a.release();
      await until(() => isSent('zebra'), 'the message');
      expect(a.has(ASKING)).toBe(false);
    } finally {
      a.end();
    }
  });

  it.each([
    ['esc', ESC],
    ['ctrl+c', CTRL_C],
    ['↑', UP],
  ])('comes back to the prompt with %s, and is not sent', async (_name, key) => {
    const a = await waiting();
    try {
      await a.press(key);
      await until(() => a.has(`› zebra @${dir}/p.png`), 'the message in the prompt');
      expect(a.has(ASKING)).toBe(false);
      // Ctrl+C did its work: the next one doesn't quit.
      expect(a.has('again to quit')).toBe(false);
      a.release();
      await wait(150);
      expect(isSent('zebra')).toBe(false);
      await a.press('\r');
      await until(() => isSent('zebra'), 'the message, sent again');
    } finally {
      a.end();
    }
  });

  it('comes back in front of what is being typed', async () => {
    const a = await waiting();
    try {
      await a.press('a draft');
      await a.press(ESC);
      await until(() => a.has(`› zebra @${dir}/p.png`), 'the message in the prompt');
      expect(a.has('a draft')).toBe(true);
    } finally {
      a.end();
    }
  });

  it('lets the message after it go when it is taken back', async () => {
    const a = await waiting();
    try {
      await a.press('second\r');
      await until(() => a.has('queued: second'), 'the second message to wait');
      expect(isSent('second')).toBe(false);
      await a.press(ESC);
      await until(() => isSent('second'), 'the second message');
      expect(isSent('zebra')).toBe(false);
      expect(a.has('› zebra @')).toBe(true);
    } finally {
      a.end();
    }
  });

  it('keeps /clear waiting, so it is never sent in another conversation', async () => {
    const a = await waiting();
    const before = a.session.id;
    try {
      await a.run('/clear');
      await until(() => a.has('/clear has to wait until quail is done'), 'the refusal');
      expect(a.has(ASKING)).toBe(true);
      await a.press(ESC);
      await a.press('\x15');
      await a.run('/clear');
      await until(() => a.session.id !== before, 'the new conversation');
      a.release();
      await wait(150);
      expect(isSent('zebra')).toBe(false);
      expect(JSON.stringify(a.session.conversation.view.messages)).not.toContain('zebra');
    } finally {
      a.end();
    }
  });

  it('is not overtaken by a command in the same read', async () => {
    const a = await fullscreenApp(fake, { columns: 160, rows: 30 });
    try {
      await a.press('zebra\r/clear\r');
      await until(() => isSent('zebra'), 'the message');
      expect(a.has('/clear has to wait until quail is done')).toBe(true);
    } finally {
      a.stop();
    }
  });

  it('is shown as queued while an answer is on its way, and leaves nothing on screen for a plain message', async () => {
    const answer = held();
    fake.responder = () => ({ content: 'Done.', until: answer.until });
    const a = await fullscreenApp(fake, { columns: 160, rows: 30 });
    try {
      await a.press('hello\r');
      await until(() => isSent('hello'), 'the message');
      expect(a.writes.some((w) => w.includes('⧗'))).toBe(false);
      writeFileSync(`${dir}/p.png`, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
      const server = held();
      fake.showing = server.until;
      await a.press(`zebra @${dir}/p.png \r`);
      await until(() => a.has('queued: zebra @'), 'the message to wait');
      answer.release();
      await until(() => a.has(ASKING), 'the wait for the server');
      server.release();
      await until(() => isSent('zebra'), 'the image message');
    } finally {
      answer.release();
      a.stop();
    }
  });
});
