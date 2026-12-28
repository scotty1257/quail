import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest } from '../src/agent/session';
import { LET_GO_MS } from '../src/interaction/heldkey';
import type { Question as AskedQuestion } from '../src/interaction/question';
import { askUserTool } from '../src/tools/ask';
import { setKeyPace } from '../src/ui/keyinput';
import { Question } from '../src/ui/question';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { watchWrites } from './helpers';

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
  watchWrites(stdout, (chunk) => {
    frames.push(chunk);
  });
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
const uptime = process.uptime();
beforeEach(() => {
  // Never back: the last key of one test must not look like it is still held in the next.
  now += 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  // What quail stood still is taken off that time (awake.ts), by a clock of its own: a busy machine must not count here.
  vi.spyOn(process, 'uptime').mockReturnValue(uptime);
});
afterEach(() => vi.restoreAllMocks());

/** The box on a question. `settled` moves the clock past the time a key could have been typed ahead. */
async function show(question: AskedQuestion = BACKEND, columns = 100, maxRows = 40) {
  const t = terminal(columns);
  const answers: ApprovalAnswer[] = [];
  /** The box on `asked`, as wide as the terminal and with `maxRows` rows to fit in. */
  const box = (asked: AskedQuestion) => {
    const req: ApprovalRequest = { tool: askUserTool, label: asked.text, args: {}, risk: 'safe', question: asked };
    const onAnswer = (a: ApprovalAnswer) => answers.push(a);
    return createElement(Question, { req, onAnswer, width: columns, maxRows });
  };
  const app = render(box(question), {
    stdin: t.stdin,
    stdout: t.stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  // Its grace period starts once its frame is out; the clock stands still, so that must be before it is moved on.
  await app.waitUntilRenderFlush();
  const settled = () => {
    now += APPROVAL_GRACE_MS;
  };
  /** Moves the clock past the time in which the same key again would be the last one held down. */
  const letGo = () => {
    now += LET_GO_MS;
  };
  /** Press keys and give Ink a moment to read them (a lone Esc is held briefly, in case a sequence follows). */
  const press = async (keys: string) => {
    t.stdin.write(keys);
    await wait(keys === ESC ? 80 : 30);
  };
  /** Another question takes this one's place, as when the model asks again in the same step. */
  const replace = async (next: AskedQuestion) => {
    app.rerender(box(next));
    await app.waitUntilRenderFlush();
  };
  return { ...t, answers, app, settled, letGo, press, replace };
}

const TYPE_HINT = 'Type your answer, then press enter (esc to go back)';

// The most the engine accepts (QUESTION_LIMITS): six options of 200 characters under a 300-character question.
/** Words repeated to exactly `chars` characters, ending on `end` and never on a space. */
const filled = (words: string, chars: number, end: string) =>
  `${words
    .repeat(Math.ceil(chars / words.length))
    .slice(0, chars - 1)
    .replace(/ $/, 's')}${end}`;
const WORST: AskedQuestion = {
  text: filled('Which of these should the app use ', 300, '?'),
  options: [1, 2, 3, 4, 5, 6].map((n) => filled(`Option ${n} has a great deal to say about itself `, 200, '.')),
};
/** The rows the box takes on screen: each starts with its left bar. */
const boxRows = (frame: string) => frame.split('\n').filter((l) => l.startsWith('┃'));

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
    expect(last()).toContain(TYPE_HINT);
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
    expect(last()).toContain(TYPE_HINT);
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
    expect(last()).toContain(TYPE_HINT);
    await press('\r');
    await press('   ');
    await press('\r');
    expect(answers).toEqual([]);
    expect(last()).toContain(TYPE_HINT);
    await press('2');
    await press('\r');
    expect(answers).toEqual([{ feedback: '2' }]);
    app.unmount();
  });

  it('goes back to the list on Esc in the text box, and skips the question on a later Esc there', async () => {
    const { answers, app, press, settled, letGo, last } = await show();
    settled();
    await press('4');
    await press('half an answer');
    await press(ESC);
    await until(() => last().includes(HINT), 'the list again');
    expect(answers).toEqual([]);
    expect(last()).toContain('❯ 4. Something else');
    letGo();
    await press(ESC);
    await until(() => answers.length > 0, 'the skip');
    expect(answers).toEqual(['no']);
    app.unmount();
  });

  // Esc twice is how the prompt box is cleared, so a double tap is in the fingers. The first Esc closes the text
  // box; the second, arriving right behind it, must not go on to skip the question.
  it('does not skip on a second Esc that comes straight after the one that closed the text box', async () => {
    const { answers, app, press, settled, last } = await show();
    settled();
    await press('4');
    // Long after the box appeared: only the text box closing can make the next Esc too soon.
    now += 60_000;
    await press(ESC);
    await until(() => last().includes(HINT), 'the list again');
    now += APPROVAL_GRACE_MS - 1;
    await press(ESC);
    await press('2');
    expect(answers).toEqual([]);
    expect(last()).toContain(HINT);
    // The arrows are not answers: they move at once, as when the box first appears.
    await press(UP);
    expect(last()).toContain('❯ 3. Flat JSON files');
    now += 1;
    await press(ESC);
    await until(() => answers.length > 0, 'the skip');
    expect(answers).toEqual(['no']);
    app.unmount();
  });

  it('keeps the keys and "Something else" in view in a short terminal, however long the options', async () => {
    // An 80×24 terminal leaves the box 16 rows once the header, the prompt box and the status bar are placed.
    const { app, press, settled, last } = await show(WORST, 80, 16);
    expect(boxRows(last()).length).toBeLessThanOrEqual(16);
    expect(
      Math.max(
        ...last()
          .split('\n')
          .map((l) => stringWidth(l)),
      ),
    ).toBeLessThanOrEqual(80);
    expect(last()).toContain('7. Something else (type your answer)');
    expect(last()).toContain('↑↓ or 1–7 to pick · enter · esc to skip');
    // The option under the cursor is whole; the others are one row each, cut with an ellipsis.
    const words = (frame: string) =>
      boxRows(frame)
        .map((l) => l.replace(/^┃/, '').trim())
        .join(' ');
    expect(words(last())).toContain(`❯ 1. ${WORST.options[0]}`);
    expect(boxRows(last()).filter((l) => /^┃\s+[2-6]\. Option .*…$/.test(l.trimEnd()))).toHaveLength(5);
    // Moving the cursor shows the next option in full.
    settled();
    await press(DOWN);
    expect(words(last())).toContain(`❯ 2. ${WORST.options[1]}`);
    expect(words(last())).not.toContain(WORST.options[0]);
    expect(boxRows(last()).length).toBeLessThanOrEqual(16);
    app.unmount();
  });

  it('fits a short terminal with the text box open, and shows what is typed there', async () => {
    const { app, press, settled, last } = await show(WORST, 80, 16);
    settled();
    await press('7');
    await press('none of these');
    expect(boxRows(last()).length).toBeLessThanOrEqual(16);
    expect(last()).toContain(TYPE_HINT);
    expect(last()).toContain('› none of these');
    expect(last()).toContain('❯ 7. Something else (type your answer)');
    app.unmount();
  });

  it('starts a new question clean when it replaces one whose text box was open with words typed', async () => {
    const { answers, app, press, settled, last, replace } = await show();
    settled();
    await press('4');
    await press('half an answer');
    expect(last()).toContain('› half an answer');
    await replace({ text: 'Tabs or spaces?', options: ['Tabs', 'Spaces'] });
    // The list, on its first row, with no text box.
    expect(last()).toContain('❯ 1. Tabs');
    expect(last()).toContain('↑↓ or 1–3 to pick · enter · esc to skip');
    expect(last()).not.toContain(TYPE_HINT);
    expect(last()).not.toContain('half an answer');
    // Its own text box opens empty.
    settled();
    await press('3');
    expect(last()).toContain(TYPE_HINT);
    expect(last()).not.toContain('half an answer');
    await press('\r');
    expect(answers).toEqual([]);
    await press('Spaces, two of them');
    await press('\r');
    expect(answers).toEqual([{ feedback: 'Spaces, two of them' }]);
    app.unmount();
  });

  it('starts again on the first row, with its own grace, when another question replaces it', async () => {
    const { answers, app, press, settled, letGo, last, replace } = await show();
    settled();
    await press(DOWN);
    await replace({ text: 'Tabs or spaces?', options: ['Tabs', 'Spaces'] });
    expect(last()).toContain('❯ 1. Tabs');
    expect(last()).toContain('↑↓ or 1–3 to pick · enter · esc to skip');
    await press('\r');
    expect(answers).toEqual([]);
    letGo();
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

const FEATURES: AskedQuestion = {
  text: 'Which features should the app have?',
  options: ['Search', 'Dark mode', 'Export to CSV'],
  multiple: true,
};
const TICK_HINT = '↑↓ to move · space or 1–4 to tick · esc to skip';
const SEND_HINT = '↑↓ to move · space or 1–4 to tick · enter to send · esc to skip';
const ADD_HINT = 'Type your answer, then press enter to add it (esc to go back)';

describe('the box of a question that takes several options', () => {
  afterEach(() => setKeyPace(undefined));

  /** The rows of the box without its bar, blank ones left out. */
  const shown = (frame: string) =>
    boxRows(frame)
      .map((l) => l.replace(/^┃ ?/, '').trimEnd())
      .filter((l) => l.trim());
  /** The box on FEATURES, seen long enough to be answered. */
  const seen = async (question = FEATURES, columns?: number, maxRows?: number) => {
    const box = await show(question, columns, maxRows);
    box.settled();
    /** Presses keys one after the other, each let go before the next. */
    const type = async (...keys: string[]) => {
      for (const key of keys) {
        box.letGo();
        await box.press(key);
      }
    };
    /** The rows that are ticked, by their numbers. */
    const ticks = () => [...box.last().matchAll(/(\d)\. \[x\]/g)].map((m) => Number(m[1]));
    return { ...box, type, ticks };
  };

  it('shows a mark on each row, and Enter among the keys once something is ticked', async () => {
    const { last, app, type } = await seen();
    expect(shown(last())).toEqual([
      FEATURES.text,
      '❯ 1. [ ] Search',
      '  2. [ ] Dark mode',
      '  3. [ ] Export to CSV',
      '  4. [ ] Something else (type your answer)',
      TICK_HINT,
    ]);
    await type('3', ' ');
    expect(shown(last())).toEqual([
      FEATURES.text,
      '❯ 1. [x] Search',
      '  2. [ ] Dark mode',
      '  3. [x] Export to CSV',
      '  4. [ ] Something else (type your answer)',
      SEND_HINT,
    ]);
    app.unmount();
  });

  it('sends the ticks on Enter in the order of the question, whatever order they were ticked in', async () => {
    const { answers, app, type } = await seen();
    await type('3', '1');
    expect(answers).toEqual([]);
    await type('\r');
    expect(answers).toEqual([{ picks: { options: [1, 3] } }]);
    app.unmount();
  });

  it('unticks on the same key, and sends nothing on Enter until something is ticked', async () => {
    const { answers, app, type, ticks, last } = await seen();
    await type('\r', ' ', '2');
    expect(ticks()).toEqual([1, 2]);
    await type(' ', '2', '\r', UP, '\r');
    expect(ticks()).toEqual([]);
    expect(last()).toContain('❯ 4. [ ] Something else');
    expect(last()).toContain(TICK_HINT);
    expect(answers).toEqual([]);
    app.unmount();
  });

  it('skips on Esc, whatever is ticked', async () => {
    const { answers, app, type } = await seen();
    await type('1', '2', ESC);
    await until(() => answers.length > 0, 'the skip');
    expect(answers).toEqual(['no']);
    app.unmount();
  });

  it('adds the words typed for "Something else" to the ticks, and shows them in its row', async () => {
    const { answers, app, type, ticks, last } = await seen();
    await type('1', '4');
    expect(last()).toContain(ADD_HINT);
    expect(last()).not.toContain('to tick');
    await type('bigger fonts', '\r');
    expect(answers).toEqual([]);
    expect(ticks()).toEqual([1, 4]);
    expect(shown(last())).toContain('❯ 4. [x] bigger fonts');
    expect(last()).not.toContain('Something else');
    expect(last()).toContain(SEND_HINT);
    await type('\r');
    expect(answers).toEqual([{ picks: { options: [1], words: 'bigger fonts' } }]);
    app.unmount();
  });

  it('sends words alone as a typed answer', async () => {
    const { answers, app, type } = await seen();
    await type(UP, ' ', '  bigger fonts ', '\r', '\r');
    expect(answers).toEqual([{ feedback: 'bigger fonts' }]);
    app.unmount();
  });

  it('keeps the words of an unticked "Something else" for the next time it is ticked, and does not send them', async () => {
    const { answers, app, type, ticks, last } = await seen();
    await type('2', '4', 'bigger fonts', '\r', '4');
    expect(ticks()).toEqual([2]);
    expect(last()).toContain('4. [ ] Something else (type your answer)');
    await type('4');
    expect(last()).toContain('› bigger fonts');
    await type(', and icons', '\r');
    expect(last()).toContain('4. [x] bigger fonts, and icons');
    await type('4', '\r');
    expect(answers).toEqual([{ picks: { options: [2] } }]);
    app.unmount();
  });

  it('changes nothing when Esc closes the text box', async () => {
    const { answers, app, type, ticks, last } = await seen();
    await type('1', '4', 'half an answer', ESC);
    await until(() => last().includes(SEND_HINT), 'the list again');
    expect(ticks()).toEqual([1]);
    expect(last()).toContain('❯ 4. [ ] Something else (type your answer)');
    await type(' ');
    expect(last()).not.toContain('half an answer');
    await type('bigger fonts', '\r', ' ', ' ', ' and more', ESC);
    await until(() => last().includes(SEND_HINT), 'the list once more');
    expect(ticks()).toEqual([1]);
    await type(' ');
    expect(last()).toMatch(/› bigger fonts\s*$/m);
    expect(answers).toEqual([]);
    app.unmount();
  });

  it('keeps the text box open on Enter while nothing is typed', async () => {
    const { app, type, ticks, last } = await seen();
    await type('4', '\r', '   ', '\r');
    expect(last()).toContain(ADD_HINT);
    expect(ticks()).toEqual([]);
    app.unmount();
  });

  it('ticks nothing for a key typed ahead of it, nor for its repeats', async () => {
    const { app, press, last } = await show(FEATURES);
    now += APPROVAL_GRACE_MS - 1;
    await press(' ');
    for (let k = 0; k < 10; k++) {
      now += 90;
      await press(' ');
    }
    await press('   ');
    await press('2');
    expect(last()).toContain('❯ 1. [ ] Search');
    // The 2 is a new press, long after the box was seen.
    expect(last()).toContain('2. [x] Dark mode');
    app.unmount();
  });

  // In a busy moment the last repeats arrive in one read with the key pressed after them.
  it('ticks and sends nothing for a Space held since before the box, with Enter right behind it', async () => {
    const { answers, app, press, last } = await show(FEATURES);
    await press(' ');
    now += 500;
    await press('  \r');
    expect(last()).not.toContain('[x]');
    expect(answers).toEqual([]);
    app.unmount();
  });

  it.each([
    ['Space', ' '],
    ['a digit', '1'],
  ])('ticks once while %s is held down, however its repeats arrive', async (_name, key) => {
    for (const pace of [undefined, { first: 500, every: 84 }]) {
      setKeyPace(pace);
      const { answers, app, press, ticks, letGo } = await seen();
      letGo();
      await press(key);
      expect(ticks()).toEqual([1]);
      now += 500;
      await press(key);
      expect(ticks()).toEqual([1]);
      now += 84;
      await press(key.repeat(2));
      expect(ticks()).toEqual([1]);
      // Enter behind the last repeats, in one read: nothing tells them from a new press.
      now += 84;
      await press(`${key.repeat(3)}\r`);
      expect(ticks()).toEqual([1]);
      expect(answers).toEqual([]);
      letGo();
      await press(key);
      expect(ticks()).toEqual([]);
      app.unmount();
    }
  });

  it('ticks once for a held key whose first repeats come in the same read', async () => {
    const { app, type, ticks } = await seen();
    await type('   ');
    expect(ticks()).toEqual([1]);
    app.unmount();
  });

  it('does not open the text box again while the Space that unticked "Something else" is held', async () => {
    const { app, type, press, ticks, last } = await seen();
    await type('4', 'bigger fonts', '\r', ' ');
    now += 500;
    await press(' ');
    expect(last()).not.toContain(ADD_HINT);
    expect(ticks()).toEqual([]);
    app.unmount();
  });

  it('types nothing of a held key that opened the text box', async () => {
    const { app, type, press, last } = await seen();
    await type('4');
    now += 500;
    await press('4');
    await press('44');
    expect(last()).toContain('› your answer');
    app.unmount();
  });

  it('unticks at once on a second press, where the pace of the keyboard is known', async () => {
    setKeyPace({ first: 500, every: 84 });
    const { app, press, ticks } = await seen();
    await press(' ');
    now += 250;
    await press(' ');
    expect(ticks()).toEqual([]);
    app.unmount();
  });

  it('does not send on the Enter that kept the words, held down or pressed twice', async () => {
    const { answers, app, type, press, ticks, letGo } = await seen();
    await type('4', 'bigger fonts');
    letGo();
    await press('\r\r');
    expect(ticks()).toEqual([4]);
    await press('\r');
    now += APPROVAL_GRACE_MS + 50;
    await press('\r');
    now += 300;
    await press('\r');
    await press('\r\r');
    expect(answers).toEqual([]);
    letGo();
    await press('\r');
    expect(answers).toEqual([{ feedback: 'bigger fonts' }]);
    app.unmount();
  });

  it('acts on keys that arrive in one read, each after what the one before did', async () => {
    const several = await seen();
    await several.press(` ${DOWN} \r`);
    expect(several.answers).toEqual([{ picks: { options: [1, 2] } }]);
    several.app.unmount();
    // Unticked again before Enter: there is nothing to send.
    const none = await seen();
    await none.press(` ${DOWN}${UP} \r`);
    expect(none.answers).toEqual([]);
    expect(none.ticks()).toEqual([]);
    none.app.unmount();
    const digits = await seen();
    await digits.press('31\r');
    expect(digits.answers).toEqual([{ picks: { options: [1, 3] } }]);
    digits.app.unmount();
  });

  it('takes nothing for a tick once the text box has opened, nor for the words once it has closed', async () => {
    const { answers, app, type, press, ticks, last } = await seen();
    await press('4 1\r');
    expect(last()).toContain(ADD_HINT);
    expect(last()).toContain('› your answer');
    await type('bigger fonts\rand icons\r');
    expect(last()).toContain('4. [x] bigger fonts');
    expect(last()).not.toContain('and icons');
    expect(ticks()).toEqual([4]);
    expect(answers).toEqual([]);
    app.unmount();
  });

  it('takes no letter, and no text meant for the prompt', async () => {
    const { answers, app, type, ticks } = await seen();
    await type('1', 'y', 'n', 'e', 'add 2 tests\r');
    expect(ticks()).toEqual([1]);
    expect(answers).toEqual([]);
    app.unmount();
  });

  it('starts another question that takes its place with nothing ticked and no words', async () => {
    const { answers, app, type, ticks, last, replace } = await seen();
    await type('1', '4', 'bigger fonts', '\r');
    await replace({ ...FEATURES, text: 'And which of these?' });
    expect(ticks()).toEqual([]);
    expect(last()).toContain(TICK_HINT);
    await type('4');
    expect(last()).not.toContain('bigger fonts');
    expect(answers).toEqual([]);
    app.unmount();
  });

  it('keeps the marks, the selected row and the keys in view in a short terminal, however long the options', async () => {
    const { app, type, ticks, last } = await seen({ ...WORST, multiple: true }, 80, 16);
    const hint = SEND_HINT.replace('4', '7');
    const words = (frame: string) =>
      boxRows(frame)
        .map((l) => l.replace(/^┃/, '').trim())
        .join(' ');
    const fits = () => {
      expect(boxRows(last()).length).toBeLessThanOrEqual(16);
      const widths = last()
        .split('\n')
        .map((l) => stringWidth(l));
      expect(Math.max(...widths)).toBeLessThanOrEqual(80);
      expect(last().match(/\d\. \[[x ]\] /g)).toHaveLength(7);
    };
    fits();
    await type(' ', DOWN, ' ');
    fits();
    expect(ticks()).toEqual([1, 2]);
    expect(words(last())).toContain(`❯ 2. [x] ${WORST.options[1]}`);
    expect(last()).toContain(hint);
    await type('7', 'none of the others, '.repeat(20), '\r');
    fits();
    expect(ticks()).toEqual([1, 2, 7]);
    expect(last()).toMatch(/❯ 7\. \[x\] none of the others, .*…/);
    expect(last()).toContain(hint);
    app.unmount();
  });

  it('shows a cut option whole on its digit, and ticks it when that is pressed again', async () => {
    const { answers, app, type, press, ticks, last, letGo } = await seen({ ...WORST, multiple: true }, 80, 16);
    await type('3');
    expect(ticks()).toEqual([]);
    expect(last()).toContain('❯ 3. [ ] Option 3');
    // Held down, or pressed before it can have been read, it ticks nothing.
    now += 500;
    await press('3');
    await press('33');
    expect(ticks()).toEqual([]);
    letGo();
    await press('3');
    expect(ticks()).toEqual([3]);
    await type('\r');
    expect(answers).toEqual([{ picks: { options: [3] } }]);
    app.unmount();
  });

  it('sends nothing for keys in one read that move to a cut option and tick it unread', async () => {
    const { answers, app, press, ticks } = await seen({ ...WORST, multiple: true }, 80, 16);
    await press(` ${DOWN} \r`);
    expect(ticks()).toEqual([1]);
    expect(answers).toEqual([]);
    app.unmount();
  });
});
