import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import type { Question as AskedQuestion } from '../src/interaction/question';
import { askUserTool } from '../src/tools/ask';
import { Question } from '../src/ui/question';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

/** A terminal Ink can read keys from and draw to. In debug mode every write is a whole frame. */
function terminal(columns: number) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = columns;
  stdout.rows = 40;
  const frames: string[] = [];
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    frames.push(String(chunk));
    return write(chunk);
  }) as typeof stdout.write;
  return { stdin, stdout, last: () => plain(frames.at(-1) ?? '') };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for something Ink does a moment later. It counts tries, since these tests hold the clock still. */
async function until(check: () => boolean, what: string, tries = 300) {
  for (let k = 0; !check(); k++) {
    if (k >= tries) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

const BACKEND: AskedQuestion = {
  text: 'Which backend should the app use?',
  options: [
    'SQLite: one file, no server to run',
    'Postgres: needs a server, better for many users',
    'Flat JSON files: simplest, slow past a few thousand rows',
  ],
};

const HINT = '↑↓ or 1–4 to pick · enter · esc to skip';
const DOWN = '\x1b[B';
const UP = '\x1b[A';
const ESC = '\x1b';

/*
 * The box reads the clock to tell a key typed ahead of it from an answer. The tests own that clock, so "too soon" and
 * "late enough" are exact however slow the machine running them is. Timers stay real: Ink needs them.
 */
let now = 0;
beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

/** The box on a question. `settled` moves the clock past the time a key could have been typed ahead. */
async function show(question: AskedQuestion = BACKEND, columns = 100) {
  const t = terminal(columns);
  const answers: ApprovalAnswer[] = [];
  const req: ApprovalRequest = { tool: askUserTool, label: question.text, args: {}, risk: 'safe', question };
  const app = render(createElement(Question, { req, onAnswer: (a: ApprovalAnswer) => answers.push(a) }), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  // Ink starts listening for keys in an effect, after the first frame is written.
  await wait(30);
  const settled = () => {
    now += APPROVAL_GRACE_MS;
  };
  /** Press keys and give Ink a moment to read them (a lone Esc is held briefly, in case a sequence follows). */
  const press = async (keys: string) => {
    t.stdin.write(keys);
    await wait(keys === ESC ? 80 : 30);
  };
  return { ...t, answers, app, settled, press };
}

describe('the question box', () => {
  it('shows the question, a numbered row for each option and for "Something else", and the keys', async () => {
    const { last, app } = await show();
    // Each row starts with the box's left bar and one column of padding.
    const lines = last()
      .split('\n')
      .map((l) => l.replace(/^┃ ?/, '').trimEnd())
      .filter((l) => l.trim());
    expect(lines).toEqual([
      'Which backend should the app use?',
      '❯ 1. SQLite: one file, no server to run',
      '  2. Postgres: needs a server, better for many users',
      '  3. Flat JSON files: simplest, slow past a few thousand rows',
      '  4. Something else (type your answer)',
      HINT,
    ]);
    app.unmount();
  });

  it('ignores keys typed ahead of it: a digit or Enter pressed as it appears does not answer', async () => {
    const { answers, app, press, last } = await show();
    now += APPROVAL_GRACE_MS - 1;
    await press('2');
    await press('\r');
    await press(ESC);
    expect(answers).toEqual([]);
    expect(last()).toContain(HINT);
    now += 1;
    await press('2');
    expect(answers).toEqual([{ pick: 2 }]);
    app.unmount();
  });

  it('answers with the option under the cursor on Enter', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press(DOWN);
    expect(last()).toContain('❯ 2. Postgres');
    await press('\r');
    expect(answers).toEqual([{ pick: 2 }]);
    app.unmount();
  });

  // Keys that arrive in one read (a fast typist, a slow terminal) are each acted on where the one before left off.
  it('follows arrow keys and Enter that arrive together', async () => {
    const { answers, app, press, settled } = await show();
    settled();
    await press(`${DOWN}${DOWN}\r`);
    expect(answers).toEqual([{ pick: 3 }]);
    app.unmount();
  });

  it('does not take a digit for a pick once the text box has opened, even in the same read', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press(`${UP}\r${DOWN}2`);
    expect(answers).toEqual([]);
    expect(last()).toContain('Type your answer, then press enter (esc to go back)');
    app.unmount();
  });

  it('wraps the cursor from the first row to the last', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press(UP);
    expect(last()).toContain('❯ 4. Something else');
    await press(UP);
    await press('\r');
    expect(answers).toEqual([{ pick: 3 }]);
    app.unmount();
  });

  it('does not take y or n for an answer, as an approval would', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press('y');
    await press('n');
    await press('e');
    expect(answers).toEqual([]);
    expect(last()).toContain(HINT);
    app.unmount();
  });

  it('opens a text box for "Something else" and sends what is typed there', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press('4');
    expect(last()).toContain('Type your answer, then press enter (esc to go back)');
    expect(last()).not.toContain(HINT);
    // The question stays in view while the answer is typed.
    expect(last()).toContain('Which backend should the app use?');
    await press('DuckDB, in one file');
    await press('\r');
    expect(answers).toEqual([{ feedback: 'DuckDB, in one file' }]);
    app.unmount();
  });

  it('keeps the text box open on an empty answer, and digits typed there are text', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press(UP);
    await press('\r');
    expect(last()).toContain('Type your answer, then press enter (esc to go back)');
    await press('\r');
    await press('   ');
    await press('\r');
    expect(answers).toEqual([]);
    expect(last()).toContain('Type your answer, then press enter (esc to go back)');
    await press('2');
    await press('\r');
    expect(answers).toEqual([{ feedback: '2' }]);
    app.unmount();
  });

  it('goes back to the list on Esc in the text box, and skips the question on Esc there', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press('4');
    await press('half an answer');
    await press(ESC);
    await until(() => last().includes(HINT), 'the list again');
    expect(answers).toEqual([]);
    expect(last()).toContain('❯ 4. Something else');
    await press(ESC);
    await until(() => answers.length > 0, 'the skip');
    expect(answers).toEqual(['no']);
    app.unmount();
  });

  it('starts again on the first row, with its own grace, when another question replaces it', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press(DOWN);
    const next: AskedQuestion = { text: 'Tabs or spaces?', options: ['Tabs', 'Spaces'] };
    const req: ApprovalRequest = { tool: askUserTool, label: next.text, args: {}, risk: 'safe', question: next };
    app.rerender(createElement(Question, { req, onAnswer: (a: ApprovalAnswer) => answers.push(a) }));
    await wait(30);
    expect(last()).toContain('❯ 1. Tabs');
    expect(last()).toContain('↑↓ or 1–3 to pick · enter · esc to skip');
    await press('\r');
    expect(answers).toEqual([]);
    settled();
    await press('\r');
    expect(answers).toEqual([{ pick: 1 }]);
    app.unmount();
  });

  it('wraps long options inside a narrow terminal instead of running past its edge', async () => {
    const long: AskedQuestion = {
      text: 'Which of the storage backends the project could use should the app be built on?',
      options: [
        'SQLite: one file, no server to run, and nothing to install on the machine',
        'Postgres: needs a server, better for many users writing at the same time',
      ],
    };
    const { last, app } = await show(long, 36);
    const lines = last().split('\n');
    expect(Math.max(...lines.map((l) => stringWidth(l)))).toBeLessThanOrEqual(36);
    const words = lines.map((l) => l.replace(/^┃/, '').trim()).join(' ');
    expect(words).toContain(long.text);
    expect(words).toContain(`❯ 1. ${long.options[0]}`);
    expect(words).toContain(`2. ${long.options[1]}`);
    // A wrapped option continues under its own text, not under its number.
    const first = lines.findIndex((l) => l.includes('❯ 1.'));
    expect(lines[first].indexOf('SQLite')).toBe(lines[first + 1].search(/[a-z]/i));
    app.unmount();
  });
});
