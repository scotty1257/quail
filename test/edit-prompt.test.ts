import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import type { Message } from 'ollama';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { userTurns } from '../src/agent/revise';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';
import { typedMessage, watchWrites } from './helpers';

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
  watchWrites(stdout, (chunk) => {
    stdout.frames.push(chunk);
  });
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
 * Keeps two keys apart. Written back to back they reach Ink as one read, and Esc then Enter is Alt+Enter; Ink also
 * holds a lone Esc for 20 ms in case the rest of a sequence follows.
 */
const keyRead = () => new Promise((r) => setTimeout(r, 30));

/** The Enter that ran `/edit`, held down, sends nothing: the next one counts once the key has been let go. */
const letGo = () => new Promise((r) => setTimeout(r, LET_GO_MS));

const TWO_TURNS: Message[] = [
  typedMessage('what is a quail'),
  { role: 'assistant', content: 'A small bird.' },
  typedMessage('and a partridge'),
  { role: 'assistant', content: 'A bigger one.' },
];

/** The app on a resumed two-turn chat, with keys typed into it one line at a time. */
function open(o: { messages?: Message[]; config?: Partial<Config>; files?: Record<string, string> } = {}) {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { capture: 'off', remote: '' },
    ...o.config,
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-edit-cwd-'));
  writeFileSync(join(cwd, 'notes.md'), 'NOTES v2');
  writeFileSync(join(cwd, 'shot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  for (const [path, text] of Object.entries(o.files ?? {})) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  const session = createSession({
    config,
    mode: 'chat',
    cwd,
    model: 'small',
    title: 'Earlier chat',
    messages: structuredClone(o.messages ?? TWO_TURNS),
  });
  session.save();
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
    t.stdin.write(line);
    await until(() => t.last().includes(line), `"${line}" in the prompt box`);
    t.stdin.write('\r');
  };
  return { ...t, app, session, type };
}

const texts = (s: Session) => userTurns(s.conversation.view.messages).map((t) => t.text);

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
    expect(session.conversation.view.messages).toHaveLength(4);
    stdin.write('\x1b');
    await until(() => last().includes('Left message 1 as it was.'), 'the esc notice');
    expect(last().slice(last().lastIndexOf('Left message 1 as it was.'))).not.toContain('Editing message 1');
    expect(session.conversation.view.messages).toHaveLength(4);
    expect(fake.requests).toHaveLength(0);
    app.unmount();
  });

  it('enter cuts the conversation at the message and sends the changed text', async () => {
    const { stdin, last, app, session, type } = open();
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    fake.script = [{ content: 'Smaller than a pheasant.' }];
    await type('/edit');
    await until(() => last().includes('Editing message 2'), 'the edit hint');
    expect(session.conversation.view.messages).toHaveLength(4);
    stdin.write(', compared with a pheasant');
    await until(() => last().includes('and a partridge, compared with a pheasant'), 'the changed text');
    stdin.write('\r');
    await until(() => fake.requests.length === 1, 'the new turn');
    await until(() => last().includes('Smaller than a pheasant.'), 'the new answer');
    expect(texts(session)).toEqual(['what is a quail', 'and a partridge, compared with a pheasant']);
    expect(fake.requests[0].messages.at(-1)!.content).toContain('and a partridge, compared with a pheasant');
    expect(fake.requests[0].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(last()).toContain('Message 2 was replaced and sent again.');
    app.unmount();
  });
  /** The screen without colours, from the last time `marker` was drawn. */
  const since = (screen: string, marker: string) =>
    screen.slice(screen.lastIndexOf(marker)).replace(/\x1b\[[0-9;]*m/g, '');

  it('refuses an edit the model could not take before cutting anything, and keeps the box open with the text', async () => {
    const { stdin, last, app, session, type } = open();
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    const saved = JSON.stringify(store.loadSession(session.id));
    await type('/edit 1');
    await until(() => last().includes('Editing message 1'), 'the edit hint');
    stdin.write(' shot.png');
    await until(() => last().includes('what is a quail shot.png'), 'the changed text');
    stdin.write('\r');
    // The fake model has no vision: the message would not be sent, so nothing is cut and nothing is lost.
    await until(() => /can.t see images/.test(last()), 'the refusal');
    await until(() => since(last(), 'see images').includes('Editing message 1'), 'the box to come back');
    expect(since(last(), 'see images')).toMatch(/› what is a quail shot\.png/);
    expect(last()).not.toContain('sent again');
    expect(session.conversation.view.messages).toHaveLength(4);
    expect(JSON.stringify(store.loadSession(session.id))).toBe(saved);
    expect(fake.requests).toHaveLength(0);
    // Esc gives up; the text that was typed is one ↑ away in the usual prompt.
    stdin.write('\x1b');
    await until(() => last().includes('Left message 1 as it was.'), 'the esc notice');
    stdin.write('\x1b[A');
    await until(() => since(last(), 'Left message 1').includes('› what is a quail shot.png'), 'the text from history');
    app.unmount();
  });

  it('refuses an edit a UserPromptSubmit hook blocks, with the conversation whole', async () => {
    const hooks = [{ event: 'UserPromptSubmit' as const, command: 'echo "not that one" >&2; exit 2' }];
    const { stdin, last, app, session, type } = open({ config: { hooks } });
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    await type('/edit');
    await until(() => last().includes('Editing message 2'), 'the edit hint');
    await letGo();
    stdin.write('\r');
    await until(() => last().includes('A UserPromptSubmit hook blocked this message: not that one'), 'the refusal');
    expect(session.conversation.view.messages).toHaveLength(4);
    expect(fake.requests).toHaveLength(0);
    expect(last()).not.toContain('sent again');
    app.unmount();
  });

  it('does not send a command: text that starts with / stays in the box with a sentence', async () => {
    const { stdin, last, app, session, type } = open();
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    await type('/edit 2');
    await until(() => last().includes('Editing message 2'), 'the edit hint');
    // ↑ in this box walks through messages only: the /edit line that opened it is not offered.
    stdin.write('\x1b[A');
    await keyRead();
    expect(since(last(), 'Editing message 2')).not.toContain('/edit 2');
    stdin.write('\x15'); // ctrl+u clears the line
    await keyRead();
    stdin.write('/help me with this');
    await until(() => since(last(), 'Editing message 2').includes('/help me with this'), 'the typed text');
    stdin.write('\r');
    await until(() => last().includes('An edited message is sent to the model as text'), 'the sentence');
    await until(() => since(last(), 'An edited message').includes('Editing message 2'), 'the box to stay');
    expect(since(last(), 'An edited message')).toMatch(/› \/help me with this/);
    expect(session.conversation.view.messages).toHaveLength(4);
    expect(fake.requests).toHaveLength(0);
    app.unmount();
  });

  it('opens on a message that ends in an @file with the file list closed: enter sends, esc leaves', async () => {
    const messages: StoredMessage[] = [
      ...TWO_TURNS.slice(0, 2),
      {
        role: 'user',
        ownWords: 'summarise @notes.md',
        content:
          'summarise @notes.md\n\n<attached_files>\n<file path="notes.md">\nNOTES v1\n</file>\n</attached_files>',
      },
      { role: 'assistant', content: 'It is short.' },
    ];
    const first = open({ messages });
    await until(() => first.last().includes('It is short.'), 'the resumed conversation');
    await first.type('/edit');
    await until(() => first.last().includes('Editing message 2'), 'the edit hint');
    first.stdin.write('\x1b');
    await until(() => first.last().includes('Left message 2 as it was.'), 'one esc to leave');
    first.app.unmount();

    const second = open({ messages });
    await until(() => second.last().includes('It is short.'), 'the resumed conversation');
    fake.script = [{ content: 'Shorter still.' }];
    await second.type('/edit');
    await until(() => second.last().includes('Editing message 2'), 'the edit hint');
    await letGo();
    second.stdin.write('\r');
    await until(() => fake.requests.length === 1, 'one enter to send');
    // The file is attached again as it is now, as a typed message would attach it.
    expect(fake.requests[0].messages.at(-1)!.content).toContain('NOTES v2');
    expect(fake.requests[0].messages.at(-1)!.content).not.toContain('NOTES v1');
    second.app.unmount();
  });

  it('says the image stays attached, and sends it again with the @file the new text mentions', async () => {
    fake.capabilities = ['completion', 'tools', 'vision'];
    const messages: StoredMessage[] = [
      ...TWO_TURNS.slice(0, 2),
      { role: 'user', content: 'what is this', images: ['iVBORw0KGgo='] },
      { role: 'assistant', content: 'A picture.' },
    ];
    const { stdin, last, app, type } = open({ messages });
    await until(() => last().includes('A picture.'), 'the resumed conversation');
    fake.script = [{ content: 'A picture and a note.' }];
    await type('/edit');
    await until(() => last().includes('Editing message 2 (its image stays attached)'), 'the edit hint');
    stdin.write(' and ');
    await keyRead();
    stdin.write('@notes.md');
    await until(() => since(last(), 'Editing message 2').includes('what is this and @notes.md'), 'the changed text');
    stdin.write('\x1b'); // closes the file list; the box stays
    await keyRead();
    stdin.write('\r');
    await until(() => fake.requests.some((r) => r.messages.at(-1)!.content.includes('what is this and')), 'the turn');
    const sent = fake.requests.find((r) => r.messages.at(-1)!.content.includes('what is this and'))!.messages.at(-1)!;
    expect(sent.images).toEqual(['iVBORw0KGgo=']);
    expect(sent.content).toContain('NOTES v2');
    app.unmount();
  });

  it('/retry keeps the note that an image of the message is gone', async () => {
    const gone: StoredMessage = { role: 'user', kind: 'owner', content: 'what is this?', ownWords: 'what is this?' };
    const messages = [{ ...gone, imagesGone: 1 }, TWO_TURNS[1]];
    const { app, session, type } = open({ messages });
    await type('/retry');
    await until(() => fake.requests.length > 0, 'the retry');
    expect(fake.requests[0].messages.at(-1)?.content).toContain('[an image sent with this message is gone');
    expect(session.conversation.view.messages[0]).toMatchObject({ imagesGone: 1 });
    app.unmount();
  });

  it('puts a sent edit in the up-arrow history', async () => {
    const { stdin, last, app, type } = open();
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    fake.script = [{ content: 'Smaller than a pheasant.' }];
    await type('/edit');
    await until(() => last().includes('Editing message 2'), 'the edit hint');
    stdin.write(' or a pheasant');
    await until(() => last().includes('and a partridge or a pheasant'), 'the changed text');
    stdin.write('\r');
    await until(() => last().includes('Smaller than a pheasant.'), 'the new answer');
    stdin.write('\x1b[A');
    await until(() => since(last(), 'Smaller than a pheasant.').includes('› and a partridge or a pheasant'), 'history');
    app.unmount();
  });
});

describe('/retry of text quail wrote', { timeout: 30_000 }, () => {
  it("attaches nothing a custom command names, though the owner's own mentions attach again", async () => {
    const { last, session, type } = open({
      files: { '.env': 'TOKEN=hunter2', '.quail/commands/x.md': 'Read @.env please' },
    });
    const sent = () => fake.requests.at(-1)?.messages.findLast((m) => m.role === 'user')?.content ?? '';
    const answered = async (line: string) => {
      const before = fake.requests.length;
      fake.script.push({ content: `reply ${before}` });
      await type(line);
      await until(() => fake.requests.length > before && last().includes(`reply ${before}`), `${line} to be answered`);
    };
    await until(() => last().includes('and a partridge'), 'the resumed conversation');
    await answered('/x');
    expect(sent()).toContain('Read @.env please');
    for (const line of ['/retry', '/retry']) {
      await answered(line);
      expect(sent()).toContain('Read @.env please');
      expect(sent()).not.toContain('hunter2');
    }
    await answered('summarise @notes.md briefly');
    writeFileSync(join(session.cwd, 'notes.md'), 'NOTES v3');
    await answered('/retry');
    expect(sent()).toContain('NOTES v3');
    expect(texts(session).at(-1)).toBe('summarise @notes.md briefly');
  });
});
