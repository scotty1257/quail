import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama, type FakeRequest, type Reply } from './fake-ollama';

/*
 * A question in the running terminal app: the model calls ask_user, the box takes the place of the approval box, and
 * only the user's choice answers it. The keys that settle an approval from outside the box (shift+tab turning auto
 * mode on, ctrl+c) are pressed while it waits.
 */
const fake = new FakeOllama();

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-question-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
});

const QUESTION = 'Which backend should the app use?';
const OPTIONS = ['SQLite: one file, no server to run', 'Postgres: needs a server', 'Flat JSON files'];
const HINT = '↑↓ or 1–4 to pick · enter · esc to skip';
const SHIFT_TAB = '\x1b[Z';
const CTRL_C = '\x03';

/**
 * The model's side of the turn, by what the request holds, since a request for the conversation's title may come in
 * between: it asks the question once, and carries on after the answer.
 */
function model(req: FakeRequest): Reply {
  if (!req.tools?.some((t) => t.function.name === 'ask_user')) return { content: 'Backend choice' };
  if (req.messages.some((m) => m.role === 'tool')) return { content: 'Building it now.' };
  return { tool_calls: [{ function: { name: 'ask_user', arguments: { question: QUESTION, options: OPTIONS } } }] };
}

/** A terminal Ink can read keys from and draw to. In debug mode every write is a whole frame. */
function terminal() {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 120;
  stdout.rows = 40;
  const frames: string[] = [];
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    frames.push(String(chunk));
    return write(chunk);
  }) as typeof stdout.write;
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  return { stdin, stdout, last: () => plain(frames.at(-1) ?? '') };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

const toolResults = (s: Session) => s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);

/** The app in a chat, with a message sent that makes the model ask its question, and the box on screen. */
async function asked() {
  fake.responder = model;
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-question-cwd-'));
  const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
  const t = terminal();
  const app = render(createElement(App, { session, version: 'test', showBanner: false }), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  // The prompt box starts listening for keys in an effect, after its first frame.
  await wait(50);
  t.stdin.write('build the app');
  await until(() => t.last().includes('build the app'), 'the typed message');
  t.stdin.write('\r');
  await until(() => t.last().includes(HINT), 'the question box');
  // Past the moment a key could have been typed ahead of the box.
  await wait(250);
  return { ...t, app, session };
}

describe('a question in the terminal', { timeout: 30_000 }, () => {
  it('lists the options, and the pick goes back to the model and onto the transcript', async () => {
    const { stdin, last, app, session } = await asked();
    expect(last()).toContain(QUESTION);
    expect(last()).toContain('❯ 1. SQLite: one file, no server to run');
    expect(last()).toContain('4. Something else (type your answer)');
    stdin.write('2');
    await until(() => last().includes('Building it now.'), 'the rest of the turn');
    expect(toolResults(session)).toEqual(['The user chose: Postgres: needs a server']);
    expect(last()).toContain(`● Ask ${QUESTION} → Postgres: needs a server`);
    expect(last()).not.toContain(HINT);
    app.unmount();
  });

  // shift+tab allows a waiting approval when it turns auto mode on. For a question that 'yes' would be read as
  // nobody answering: the model would go on with its own guess while the user was still reading the options.
  it('stays waiting when shift+tab turns auto mode on, and still takes the pick afterwards', async () => {
    const { stdin, last, app, session } = await asked();
    stdin.write(SHIFT_TAB);
    await until(() => session.auto, 'auto mode');
    await wait(300);
    expect(toolResults(session)).toEqual([]);
    expect(last()).toContain(HINT);
    expect(last()).not.toContain('Building it now.');
    stdin.write('1');
    await until(() => last().includes('Building it now.'), 'the rest of the turn');
    expect(toolResults(session)).toEqual(['The user chose: SQLite: one file, no server to run']);
    app.unmount();
  });

  it('stops the turn on ctrl+c instead of telling the model nobody answered', async () => {
    const { stdin, last, app, session } = await asked();
    stdin.write(CTRL_C);
    await until(() => !last().includes(HINT), 'the box to close');
    await until(() => toolResults(session).length === 1, 'the refused call');
    await wait(200);
    expect(toolResults(session)[0]).not.toContain('No answer was given');
    expect(last()).not.toContain('Building it now.');
    expect(fake.requests.filter((r) => r.messages.some((m) => m.role === 'tool'))).toEqual([]);
    app.unmount();
  });
});
