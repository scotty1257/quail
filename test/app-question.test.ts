import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { NO_ANSWER } from '../src/interaction/question';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama, type FakeRequest, type Reply } from './fake-ollama';
import { watchWrites } from './helpers';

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
const TYPE_HINT = 'Type your answer, then press enter (esc to go back)';
const SHIFT_TAB = '\x1b[Z';
const CTRL_C = '\x03';
const ESC = '\x1b';

/** Words repeated to exactly `chars` characters, ending on `end` and never on a space. */
const filled = (words: string, chars: number, end: string) =>
  `${words
    .repeat(Math.ceil(chars / words.length))
    .slice(0, chars - 1)
    .replace(/ $/, 's')}${end}`;
// The most the engine accepts (QUESTION_LIMITS): six options of 200 characters under a 300-character question.
const WORST = {
  question: filled('Which of these should the app use ', 300, '?'),
  options: [1, 2, 3, 4, 5, 6].map((n) => filled(`Option ${n} has a great deal to say about itself `, 200, '.')),
};

/** What the model asks in this test. */
let asking: { question: string; options: string[]; multiple?: boolean } = { question: QUESTION, options: OPTIONS };

/**
 * The model's side of the turn, by what the request holds, since a request for the conversation's title may come in
 * between: it asks the question once, and carries on after the answer.
 */
function model(req: FakeRequest): Reply {
  if (!req.tools?.some((t) => t.function.name === 'ask_user')) return { content: 'Backend choice' };
  if (req.messages.some((m) => m.role === 'tool')) return { content: 'Building it now.' };
  return { tool_calls: [{ function: { name: 'ask_user', arguments: asking } }] };
}

/** A terminal Ink can read keys from and draw to. In debug mode every write is a whole frame. */
function terminal(columns: number, rows: number) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = columns;
  stdout.rows = rows;
  const frames: string[] = [];
  watchWrites(stdout, (chunk) => {
    frames.push(chunk);
  });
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

/**
 * The app in a chat, with a message sent that makes the model ask its question, and the box on screen. `hint` is the
 * box's last line, by which the test knows it is there.
 */
async function asked(
  o: { ask?: typeof asking; hint?: string; columns?: number; rows?: number; fullscreen?: boolean } = {},
) {
  asking = o.ask ?? { question: QUESTION, options: OPTIONS };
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
  const t = terminal(o.columns ?? 120, o.rows ?? 40);
  const props = { session, version: 'test', showBanner: false, fullscreen: o.fullscreen };
  const app = render(createElement(App, props), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  t.stdin.write('build the app');
  await until(() => t.last().includes('build the app'), 'the typed message');
  t.stdin.write('\r');
  await until(() => t.last().includes(o.hint ?? HINT), 'the question box');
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

  it('sends several ticked options and typed words back together, and names them all on the transcript', async () => {
    const ask = { question: 'Which features?', options: ['Search', 'Dark mode', 'Export to CSV'], multiple: true };
    const { stdin, last, app, session } = await asked({ ask, hint: 'space or 1–4 to tick' });
    /** Types keys and waits until the box shows what they did. */
    const type = async (keys: string, shows: string) => {
      stdin.write(keys);
      await until(() => last().includes(shows), shows);
      await wait(200);
    };
    await type('3', '3. [x] Export to CSV');
    await type(' ', '❯ 1. [x] Search');
    await type('4', 'then press enter to add it');
    await type('bigger fonts', '› bigger fonts');
    await type('\r', '❯ 4. [x] bigger fonts');
    // Longer than a key held down stays quiet: this Enter is a new press after the one that kept the words.
    await wait(LET_GO_MS);
    await type('\r', 'Building it now.');
    expect(toolResults(session)).toEqual([
      [
        'The user chose these options:',
        '- Search',
        '- Export to CSV',
        'They also answered in their own words: bigger fonts',
      ].join('\n'),
    ]);
    expect(last()).toContain('● Ask Which features? → Search; Export to CSV; bigger fonts');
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

  it('skips the question on Esc and lets the turn go on: the model reads that nobody answered', async () => {
    const { stdin, last, app, session } = await asked();
    stdin.write(ESC);
    await until(() => last().includes('Building it now.'), 'the rest of the turn');
    expect(toolResults(session)).toEqual([NO_ANSWER]);
    // The step after the question ran with that result in front of the model, and nothing was interrupted.
    const after = fake.requests.filter((r) => r.messages.some((m) => m.role === 'tool'));
    expect(after).toHaveLength(1);
    expect(after[0].messages.at(-1)?.content).toBe(NO_ANSWER);
    expect(last()).toContain(`● Ask ${QUESTION} → no answer`);
    expect(last()).not.toMatch(/interrupted/i);
    app.unmount();
  });

  it('stops the turn on ctrl+c with the text box open, whatever was typed there', async () => {
    const { stdin, last, app, session } = await asked();
    stdin.write('4');
    await until(() => last().includes(TYPE_HINT), 'the text box');
    await wait(50);
    stdin.write('DuckDB');
    await until(() => last().includes('› DuckDB'), 'the typed answer');
    stdin.write(CTRL_C);
    await until(() => !last().includes(TYPE_HINT), 'the box to close');
    await until(() => toolResults(session).length === 1, 'the refused call');
    await wait(200);
    expect(toolResults(session)[0]).not.toContain('DuckDB');
    expect(toolResults(session)[0]).not.toContain('No answer was given');
    expect(last()).not.toContain('Building it now.');
    expect(fake.requests.filter((r) => r.messages.some((m) => m.role === 'tool'))).toEqual([]);
    app.unmount();
  });

  // Letters typed while the box is up are not for the prompt: they would be sent as a follow-up the user never
  // meant to write, or sit in the box after the question was answered.
  it('gives the prompt box no keys while the question waits', async () => {
    const { stdin, last, app, session } = await asked();
    stdin.write('hello there');
    await wait(150);
    expect(last()).not.toContain('hello there');
    expect(last()).toContain(HINT);
    stdin.write('\r');
    await until(() => last().includes('Building it now.'), 'the rest of the turn');
    // Enter picked the first option; nothing was queued or sent as a message.
    expect(toolResults(session)).toEqual(['The user chose: SQLite: one file, no server to run']);
    await wait(150);
    expect(last()).not.toContain('hello there');
    expect(last()).not.toContain('queued');
    expect(session.conversation.view.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    app.unmount();
  });

  // Fullscreen draws into exactly the terminal's rows and anything past them is not drawn: a box that wrapped six
  // 200-character options whole was 28 rows in a 24-row terminal, and its keys and text box fell off the bottom.
  it('keeps the keys, "Something else" and the text box on an 80×24 screen with long options', async () => {
    const hint = '↑↓ or 1–7 to pick · enter · esc to skip';
    const { stdin, last, app, session } = await asked({ ask: WORST, hint, columns: 80, rows: 24, fullscreen: true });
    const screen = () => last().split('\n');
    expect(screen().length).toBeLessThanOrEqual(24);
    expect(last()).toContain('7. Something else (type your answer)');
    expect(last()).toContain(hint);
    expect(last()).toContain('❯ 1. Option 1 has');
    stdin.write('7');
    await until(() => last().includes(TYPE_HINT), 'the text box');
    await wait(50);
    stdin.write('none of these');
    await until(() => last().includes('› none of these'), 'the typed answer');
    expect(screen().length).toBeLessThanOrEqual(24);
    expect(last()).toContain('❯ 7. Something else (type your answer)');
    stdin.write('\r');
    await until(() => last().includes('Building it now.'), 'the rest of the turn');
    expect(toolResults(session)).toEqual(['The user answered in their own words: none of these']);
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
