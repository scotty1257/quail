import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../src/agent/session';
import { SOMETHING_ELSE } from '../src/interaction/question';
import { askUserTool } from '../src/tools/ask';
import { readFileTool } from '../src/tools/fs';
import { exitPlanTool } from '../src/tools/plan';
import { autoAnswersWaiting } from '../src/ui/keys';
import { questionAction, questionHint, questionLayout, questionRows, wrappedLines } from '../src/ui/questionbox';

const BACKEND = {
  text: 'Which backend should the app use?',
  options: ['SQLite: one file, no server to run', 'Postgres: needs a server', 'Flat JSON files'],
};

describe("the question box's rows", () => {
  it('lists the options, then the line that opens a text box', () => {
    expect(questionRows(BACKEND)).toEqual([...BACKEND.options, SOMETHING_ELSE]);
  });

  it('says in its hint how many rows a digit can pick', () => {
    expect(questionHint(BACKEND)).toBe('↑↓ or 1–4 to pick · enter · esc to skip');
    expect(questionHint({ text: 'Tabs or spaces?', options: ['Tabs', 'Spaces'] })).toBe(
      '↑↓ or 1–3 to pick · enter · esc to skip',
    );
  });
});

describe('a key on the question list', () => {
  it('picks the option a digit names', () => {
    expect(questionAction('1', {}, 0, BACKEND)).toEqual({ pick: 1 });
    expect(questionAction('3', {}, 0, BACKEND)).toEqual({ pick: 3 });
  });

  it('opens the text box for the digit of the last row, and for Enter on it', () => {
    expect(questionAction('4', {}, 0, BACKEND)).toEqual({ other: true });
    expect(questionAction('', { return: true }, 3, BACKEND)).toEqual({ other: true });
  });

  it('picks the selected option on Enter', () => {
    expect(questionAction('', { return: true }, 0, BACKEND)).toEqual({ pick: 1 });
    expect(questionAction('', { return: true }, 1, BACKEND)).toEqual({ pick: 2 });
  });

  it('does nothing for a digit past the rows, or 0', () => {
    expect(questionAction('5', {}, 0, BACKEND)).toBeUndefined();
    expect(questionAction('9', {}, 0, BACKEND)).toBeUndefined();
    expect(questionAction('0', {}, 0, BACKEND)).toBeUndefined();
    expect(questionAction('12', {}, 0, BACKEND)).toBeUndefined();
  });

  it('moves the selection with the arrows, wrapping at both ends', () => {
    expect(questionAction('', { downArrow: true }, 0, BACKEND)).toEqual({ move: 1 });
    expect(questionAction('', { downArrow: true }, 3, BACKEND)).toEqual({ move: 0 });
    expect(questionAction('', { upArrow: true }, 2, BACKEND)).toEqual({ move: 1 });
    expect(questionAction('', { upArrow: true }, 0, BACKEND)).toEqual({ move: 3 });
  });

  it('skips the question on Esc', () => {
    expect(questionAction('', { escape: true }, 2, BACKEND)).toEqual({ skip: true });
  });

  // The approval box answers to these letters. A question has no yes or no: a "y" typed for a box that has just
  // been replaced by a question must not choose anything.
  it('does nothing for y, n and e, the letters that answer an approval', () => {
    for (const letter of ['y', 'n', 'e', 'a', ' ']) expect(questionAction(letter, {}, 0, BACKEND)).toBeUndefined();
  });
});

// The most the engine accepts (QUESTION_LIMITS): six options of 200 characters under a 300-character question.
/** Words repeated to exactly `chars` characters, ending on `end` and never on a space. */
const filled = (words: string, chars: number, end: string) =>
  `${words
    .repeat(Math.ceil(chars / words.length))
    .slice(0, chars - 1)
    .replace(/ $/, 's')}${end}`;
const WORST = {
  text: filled('Which of these should the app use ', 300, '?'),
  options: [1, 2, 3, 4, 5, 6].map((n) => filled(`Option ${n} has a great deal to say about itself `, 200, '.')),
};

describe('a question with six options', () => {
  it('numbers "Something else" 7: its digit opens the text box, and 8 does nothing', () => {
    expect(WORST.text).toHaveLength(300);
    expect(WORST.options.every((o) => o.length === 200)).toBe(true);
    expect(questionRows(WORST)).toHaveLength(7);
    expect(questionHint(WORST)).toBe('↑↓ or 1–7 to pick · enter · esc to skip');
    expect(questionAction('6', {}, 0, WORST)).toEqual({ pick: 6 });
    expect(questionAction('7', {}, 0, WORST)).toEqual({ other: true });
    expect(questionAction('8', {}, 0, WORST)).toBeUndefined();
  });
});

describe('wrapping text onto a number of rows', () => {
  it('wraps at words and leaves short text alone', () => {
    expect(wrappedLines('one two three', 20)).toEqual(['one two three']);
    expect(wrappedLines('one two three', 8)).toEqual(['one two', 'three']);
  });

  it('ends the last row it may use with an ellipsis, inside the width', () => {
    expect(wrappedLines('one two three four five', 8, 2)).toEqual(['one two', 'three f…']);
    expect(wrappedLines('one two three', 8, 1)).toEqual(['one two…']);
    expect(wrappedLines('one two three', 8, 2)).toEqual(['one two', 'three']);
  });
});

describe('fitting the question box in the rows it has', () => {
  /** Rows the title and the list take together. */
  const height = (l: { title: string[]; rows: string[][] }) =>
    l.title.length + l.rows.reduce((n, r) => n + r.length, 0);
  const cut = (lines: string[]) => lines.at(-1)?.endsWith('…') ?? false;
  const words = (lines: string[]) => lines.join(' ');
  // An 80-column terminal: the box is 77 columns wide inside the transcript's margins, and has 16 rows of 24.
  const SCREEN = { width: 77, maxRows: 16 };

  it('draws everything whole when it fits', () => {
    const fit = questionLayout(BACKEND, { sel: 0, ...SCREEN });
    expect(fit.title).toEqual([BACKEND.text]);
    expect(fit.rows).toEqual(questionRows(BACKEND).map((row) => [row]));
  });

  it('wraps a long option whole while there are rows for it', () => {
    const fit = questionLayout({ text: 'Which?', options: [WORST.options[0], 'The short one'] }, { sel: 1, ...SCREEN });
    expect(fit.rows[0].length).toBeGreaterThan(1);
    expect(words(fit.rows[0])).toBe(WORST.options[0]);
  });

  it('cuts the options the cursor is not on to one row each, and keeps the one it is on whole', () => {
    for (const sel of [0, 3, 5]) {
      const fit = questionLayout(WORST, { sel, ...SCREEN });
      expect(words(fit.rows[sel])).toBe(WORST.options[sel]);
      for (const [k, row] of fit.rows.entries()) {
        if (k === sel) continue;
        expect(row).toHaveLength(1);
        // "Something else" is short: one row holds all of it.
        expect(cut(row)).toBe(k < WORST.options.length);
      }
      expect(fit.rows[6]).toEqual([SOMETHING_ELSE]);
      // The blank rows went first; one row is for the keys.
      expect(fit.spaced).toBe(false);
      expect(height(fit)).toBeLessThanOrEqual(SCREEN.maxRows - 1);
    }
  });

  it('cuts the question too when the option under the cursor would still not fit', () => {
    const fit = questionLayout(WORST, { sel: 0, width: 77, maxRows: 13 });
    expect(cut(fit.title)).toBe(true);
    expect(fit.title.length).toBeGreaterThan(1);
    const tight = questionLayout(WORST, { sel: 0, width: 77, maxRows: 10 });
    expect(cut(tight.title)).toBe(true);
    expect(cut(tight.rows[0])).toBe(true);
    expect(tight.title.length).toBeGreaterThanOrEqual(1);
    expect(tight.rows[0].length).toBeGreaterThanOrEqual(1);
    expect(tight.hint).toBe(false);
    expect(height(tight)).toBeLessThanOrEqual(10);
  });

  it('leaves out the line of keys before it cuts the question', () => {
    const text = `Which way should this go? ${'It is used in many places. '.repeat(3).trim()}`;
    const six = { text, options: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'] };
    const roomy = questionLayout(six, { sel: 0, width: 77, maxRows: 10 });
    expect(roomy).toMatchObject({ hint: true, spaced: false });
    const tight = questionLayout(six, { sel: 0, width: 77, maxRows: 9 });
    expect(tight.hint).toBe(false);
    expect(words(tight.title)).toBe(text);
  });

  it('leaves room for the text box while an answer is typed', () => {
    const fit = questionLayout(WORST, { sel: 6, typing: true, ...SCREEN });
    expect(fit.rows.slice(0, 6).every((row) => row.length === 1 && cut(row))).toBe(true);
    expect(fit.rows[6]).toEqual([SOMETHING_ELSE]);
    // One row says what to do and three are for the text box.
    expect(height(fit)).toBeLessThanOrEqual(SCREEN.maxRows - 4);
  });

  it('keeps every row inside the columns it has: the title in the box, an option after its number', () => {
    for (const width of [77, 40, 24]) {
      const fit = questionLayout(WORST, { sel: 2, width, maxRows: 16 });
      expect(Math.max(...fit.title.map((l) => stringWidth(l)))).toBeLessThanOrEqual(width - 3);
      expect(Math.max(...fit.rows.flat().map((l) => stringWidth(l)))).toBeLessThanOrEqual(width - 8);
    }
  });

  it('gives the question and every row one line at least, however few rows there are', () => {
    const fit = questionLayout(WORST, { sel: 1, width: 77, maxRows: 4 });
    expect(fit.title).toHaveLength(1);
    expect(fit.rows.every((row) => row.length === 1)).toBe(true);
  });
});

describe('turning auto mode on while something waits', () => {
  const allow: ApprovalRequest = { tool: readFileTool, label: 'a.txt', args: { path: 'a.txt' }, risk: 'safe' };

  it('allows a waiting call', () => {
    expect(autoAnswersWaiting(allow)).toBe(true);
  });

  it('leaves a call that asks even in auto mode, and a plan, to the user', () => {
    expect(autoAnswersWaiting({ ...allow, reason: 'it reads a secret' })).toBe(false);
    expect(autoAnswersWaiting({ ...allow, tool: exitPlanTool, label: '', args: { plan: 'Do it.' } })).toBe(false);
  });

  it('never answers a question: only the user can choose', () => {
    const question: ApprovalRequest = {
      tool: askUserTool,
      label: BACKEND.text,
      args: {},
      risk: 'safe',
      question: BACKEND,
    };
    expect(autoAnswersWaiting(question)).toBe(false);
  });
});
