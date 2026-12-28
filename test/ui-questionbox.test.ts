import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../src/agent/session';
import { SOMETHING_ELSE } from '../src/interaction/question';
import { askUserTool } from '../src/tools/ask';
import { readFileTool } from '../src/tools/fs';
import { exitPlanTool } from '../src/tools/plan';
import { autoAnswersWaiting } from '../src/ui/keys';
import {
  isRowCut,
  keysInRead,
  NO_TICKS,
  questionAction,
  questionHint,
  questionLayout,
  questionRows,
  type Ticks,
  tickMark,
  ticksAnswer,
  toggled,
  typeHint,
  withWords,
  wrappedLines,
} from '../src/ui/questionbox';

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

const FEATURES = {
  text: 'Which features should the app have?',
  options: ['Search', 'Dark mode', 'Export to CSV'],
  multiple: true as const,
};
/** Ticks on `rows` (0-based), with `words` typed for the last row. */
const ticked = (rows: number[], words = ''): Ticks => ({ rows, words });

describe('a question that takes several options', () => {
  it('marks each row as ticked or not', () => {
    expect([0, 1, 2, 3].map((row) => tickMark(ticked([0, 2]), row))).toEqual(['[x] ', '[ ] ', '[x] ', '[ ] ']);
  });

  it('names its keys, and Enter only once something is ticked', () => {
    expect(questionHint(FEATURES)).toBe('↑↓ to move · space or 1–4 to tick · esc to skip');
    expect(questionHint(FEATURES, true)).toBe('↑↓ to move · space or 1–4 to tick · enter to send · esc to skip');
  });

  it('says over its text box that Enter adds the words, where a single question sends them', () => {
    expect(typeHint(FEATURES)).toBe('Type your answer, then press enter to add it (esc to go back)');
    expect(typeHint(BACKEND)).toBe('Type your answer, then press enter (esc to go back)');
  });

  it('ticks and unticks the selected row on Space, and the row a digit names', () => {
    expect(questionAction(' ', {}, 1, FEATURES)).toEqual({ toggle: 1 });
    expect(questionAction(' ', {}, 1, FEATURES, ticked([1]))).toEqual({ toggle: 1 });
    expect(questionAction('3', {}, 0, FEATURES)).toEqual({ toggle: 2 });
    expect(questionAction('3', {}, 0, FEATURES, ticked([2]))).toEqual({ toggle: 2 });
    for (const key of ['0', '5', '12', 'y', 'n', 'e', 'x']) {
      expect(questionAction(key, {}, 0, FEATURES)).toBeUndefined();
    }
  });

  it('opens the text box to tick "Something else", and unticks it like any other row', () => {
    expect(questionAction(' ', {}, 3, FEATURES)).toEqual({ other: true });
    expect(questionAction('4', {}, 0, FEATURES)).toEqual({ other: true });
    expect(questionAction('4', {}, 0, FEATURES, ticked([0], 'kept words'))).toEqual({ other: true });
    expect(questionAction(' ', {}, 3, FEATURES, ticked([3], 'bigger fonts'))).toEqual({ toggle: 3 });
    expect(questionAction('4', {}, 0, FEATURES, ticked([3], 'bigger fonts'))).toEqual({ toggle: 3 });
  });

  it('sends on Enter once something is ticked, whichever row is selected, and does nothing before', () => {
    for (const sel of [0, 3]) {
      expect(questionAction('\r', { return: true }, sel, FEATURES)).toBeUndefined();
      expect(questionAction('\r', { return: true }, sel, FEATURES, ticked([1]))).toEqual({ send: true });
    }
  });

  it('skips on Esc and moves with the arrows, as any question', () => {
    expect(questionAction('', { escape: true }, 0, FEATURES, ticked([1]))).toEqual({ skip: true });
    expect(questionAction('', { upArrow: true }, 0, FEATURES)).toEqual({ move: 3 });
    expect(questionAction('', { downArrow: true }, 3, FEATURES)).toEqual({ move: 0 });
  });

  it('sends the options in the order of the question, and the words only while their row is ticked', () => {
    const picked = toggled(toggled(NO_TICKS, 2), 0);
    expect(ticksAnswer(FEATURES, picked)).toEqual({ picks: { options: [1, 3] } });
    const worded = withWords(picked, FEATURES, 'bigger fonts');
    expect(ticksAnswer(FEATURES, worded)).toEqual({ picks: { options: [1, 3], words: 'bigger fonts' } });
    const unticked = toggled(worded, 3);
    expect(unticked.words).toBe('bigger fonts');
    expect(ticksAnswer(FEATURES, unticked)).toEqual({ picks: { options: [1, 3] } });
  });

  it('sends words with no option ticked as a typed answer, and has nothing to send without a tick', () => {
    const worded = withWords(NO_TICKS, FEATURES, 'bigger fonts');
    expect(ticksAnswer(FEATURES, worded)).toEqual({ feedback: 'bigger fonts' });
    expect(ticksAnswer(FEATURES, toggled(worded, 3))).toBeUndefined();
    expect(ticksAnswer(FEATURES, NO_TICKS)).toBeUndefined();
  });

  it('shows the words on one line in the last row while it is ticked, with nothing a terminal must not draw', () => {
    const words = 'bigger fonts\n\n  and\tmore \x1b[31mcolour';
    expect(questionRows(FEATURES, ticked([3], words))).toEqual([...FEATURES.options, 'bigger fonts and more colour']);
    expect(questionRows(FEATURES, ticked([0], words)).at(-1)).toBe(SOMETHING_ELSE);
    // Words that show as nothing would leave a row with only its number.
    expect(questionRows(FEATURES, ticked([3], '\x1b[31m')).at(-1)).toBe(SOMETHING_ELSE);
  });
});

describe('the keys of one read of the terminal', () => {
  const plain = {};
  const enter = { return: true };

  it('gives Space, digits and Enter that came together one by one, a key held down once', () => {
    expect(keysInRead(' \r', plain, FEATURES)).toEqual([
      { input: ' ', key: plain },
      { input: '\r', key: enter },
    ]);
    expect(keysInRead('12', plain, FEATURES).map((k) => k.input)).toEqual(['1', '2']);
    expect(keysInRead('   ', plain, FEATURES).map((k) => k.input)).toEqual([' ']);
    expect(keysInRead('  \r\r', plain, FEATURES).map((k) => k.input)).toEqual([' ', '\r']);
  });

  // It was meant for the prompt: "fix 2 tests" and Enter must neither tick the second option nor send it.
  it('leaves text in one piece, which does nothing', () => {
    for (const text of ['fix 2 tests\r', 'y\r', '2 cats']) {
      expect(keysInRead(text, plain, FEATURES)).toEqual([{ input: text, key: plain }]);
      expect(questionAction(text, plain, 0, FEATURES, ticked([0]))).toBeUndefined();
    }
  });

  it('leaves every read as it is for a question that takes one option', () => {
    expect(keysInRead('2\r', plain, BACKEND)).toEqual([{ input: '2\r', key: plain }]);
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

  describe('of a question that takes several options', () => {
    const MANY = { ...WORST, multiple: true as const };

    it('leaves room for the marks: a row is four columns narrower', () => {
      for (const width of [77, 40, 24]) {
        const fit = questionLayout(MANY, { sel: 2, width, maxRows: 40 });
        expect(Math.max(...fit.title.map((l) => stringWidth(l)))).toBeLessThanOrEqual(width - 3);
        expect(Math.max(...fit.rows.flat().map((l) => stringWidth(l)))).toBeLessThanOrEqual(width - 12);
      }
    });

    it('fits the worst question in the rows it has without the marks, every row still there', () => {
      for (let maxRows = 9; maxRows <= 40; maxRows++) {
        for (const sel of [0, 5, 6]) {
          const fit = questionLayout(MANY, { sel, width: 77, maxRows });
          expect(height(fit) + (fit.hint ? 1 : 0) + (fit.spaced ? 2 : 0)).toBeLessThanOrEqual(maxRows);
          expect(fit.rows.every((row) => row.length > 0)).toBe(true);
        }
      }
      const fit = questionLayout(MANY, { sel: 3, ...SCREEN });
      expect(fit.hint).toBe(true);
      expect(words(fit.rows[3])).toBe(MANY.options[3]);
    });

    it('is cut the same whatever is ticked, so a tick never moves the rows', () => {
      // At 60 columns the keys take a second line once Enter is one of them.
      for (const width of [77, 60]) {
        for (let maxRows = 9; maxRows <= 40; maxRows++) {
          const before = questionLayout(MANY, { sel: 0, width, maxRows });
          expect(questionLayout(MANY, { sel: 0, ticks: ticked([0, 1]), width, maxRows })).toEqual(before);
        }
      }
    });

    it('gives long words of the user one line, cut with an ellipsis, also under the cursor', () => {
      const ticks = ticked([6], 'a pasted page of text\n'.repeat(200));
      for (const o of [
        { sel: 6, ...SCREEN },
        { sel: 0, width: 77, maxRows: 40 },
      ]) {
        const fit = questionLayout(MANY, { ...o, ticks });
        expect(fit.rows[6]).toHaveLength(1);
        expect(cut(fit.rows[6])).toBe(true);
        // There is no more of it to see, so its number unticks it at once.
        expect(isRowCut(MANY, 6, fit, o.width, ticks)).toBe(false);
      }
    });

    it('counts the marks when it says that a row is cut', () => {
      // 69 columns after "❯ 1. " in a box 77 wide, and 65 after "❯ 1. [ ] ".
      const options = ['x'.repeat(66), 'Short'];
      const one = { text: 'Which?', options };
      const several = { ...one, multiple: true as const };
      const tight = { sel: 1, width: 77, maxRows: 5 };
      expect(isRowCut(one, 0, questionLayout(one, tight), 77)).toBe(false);
      expect(isRowCut(several, 0, questionLayout(several, tight), 77)).toBe(true);
    });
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
