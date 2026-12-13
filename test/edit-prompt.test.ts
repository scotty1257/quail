import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { userTurns } from '../src/agent/revise';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
const saved = { QUAIL_DATA_DIR: process.env.QUAIL_DATA_DIR, QUAIL_DB: process.env.QUAIL_DB };
beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-edit-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => {
  fake.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(() => fake.reset());

/** A terminal Ink can read keys from and draw to. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & { frames: string[] };
  stdout.frames = [];
  stdout.columns = 120;
  stdout.rows = 40;
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    stdout.frames.push(String(chunk));
    return write(chunk);
  }) as typeof stdout.write;
  return { stdin, stdout, last: () => stdout.frames.at(-1) ?? '' };
}

async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Lets Ink finish mounting what it just drew. A frame is written when React commits, and an input box starts
 * listening for keys in an effect that runs after that, so a key written the moment a frame appears can reach a box
 * that is not listening yet. The effect is already queued, and a timer always fires after it.
 */
const mounted = () => new Promise((r) => setTimeout(r, 30));

/** The app on a resumed two-turn chat, with keys typed into it one line at a time. */
function open() {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { capture: 'off', remote: '' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small' },
  };
  const session = createSession({
    config,
    mode: 'chat',
    cwd: mkdtempSync(join(tmpdir(), 'quail-edit-cwd-')),
    model: 'small',
    title: 'Earlier chat',
    messages: [
      { role: 'user', content: 'what is a quail' },
      { role: 'assistant', content: 'A small bird.' },
      { role: 'user', content: 'and a partridge' },
      { role: 'assistant', content: 'A bigger one.' },
    ],
  });
  const t = terminal();
  const app = render(createElement(App, { session, version: 'test', showBanner: false }), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  /** Type a line and press Enter, once the app has drawn what was typed. */
  const type = async (line: string) => {
    await mounted();
    t.stdin.write(line);
    await until(() => t.last().includes(line), `"${line}" in the prompt box`);
    t.stdin.write('\r');
  };
  return { ...t, app, session, type };
}

const texts = (s: { messages: Parameters<typeof userTurns>[0] }) => userTurns(s.messages).map((t) => t.text);

describe('/edit in the terminal', { timeout: 30_000 }, () => {
  it('puts the message back in the prompt box, and esc leaves the conversation as it was', async () => {
    const { stdin, last, app, session, type } = open();
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    await type('/edit 1');
    await until(() => last().includes('Editing message 1'), 'the edit hint');
    // The prompt box holds the message, under a line that says what Enter and esc do.
    const box = last().slice(last().lastIndexOf('Editing message 1'));
    expect(box).toContain('enter sends it in place of the old one · esc leaves it as it was');
    expect(box).toMatch(/› what is a quail/);
    expect(session.messages).toHaveLength(4);
    await mounted();
    stdin.write('\x1b');
    await until(() => last().includes('Left message 1 as it was'), 'the esc notice');
    expect(last().slice(last().lastIndexOf('Left message 1 as it was'))).not.toContain('Editing message 1');
    expect(session.messages).toHaveLength(4);
    expect(fake.requests).toHaveLength(0);
    app.unmount();
  });

  it('enter cuts the conversation at the message and sends the changed text', async () => {
    const { stdin, last, app, session, type } = open();
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    fake.script = [{ content: 'Smaller than a pheasant.' }];
    await type('/edit');
    await until(() => last().includes('Editing message 2'), 'the edit hint');
    expect(session.messages).toHaveLength(4);
    await mounted();
    stdin.write(', compared with a pheasant');
    await until(() => last().includes('and a partridge, compared with a pheasant'), 'the changed text');
    await mounted();
    stdin.write('\r');
    await until(() => fake.requests.length === 1, 'the new turn');
    await until(() => last().includes('Smaller than a pheasant.'), 'the new answer');
    expect(texts(session)).toEqual(['what is a quail', 'and a partridge, compared with a pheasant']);
    expect(fake.requests[0].messages.at(-1)!.content).toContain('and a partridge, compared with a pheasant');
    expect(fake.requests[0].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(last()).toContain('Message 2 was replaced and sent again.');
    app.unmount();
  });
});
