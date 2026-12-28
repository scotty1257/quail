import { describe, expect, it } from 'vitest';
import type { ApprovalAnswer } from '../src/agent/events';
import { acceptedAnswers, approvalChoices, toolVerb } from '../src/interaction/approvals';
import {
  answerSummary,
  NO_ANSWER,
  pickedOption,
  pickedOptions,
  QUESTION_LIMITS,
  type Question,
  questionResult,
  questionText,
  readQuestion,
  SOMETHING_ELSE,
} from '../src/interaction/question';

/** The cleaned question, failing the test with the error's text when the arguments were refused. */
function read(args: Record<string, unknown>): Question {
  const r = readQuestion(args);
  if ('error' in r) throw new Error(r.error);
  return r.question;
}

/** The error a call's arguments get, failing the test when they were accepted. */
function refused(args: Record<string, unknown>): string {
  const r = readQuestion(args);
  if ('question' in r) throw new Error(`accepted: ${JSON.stringify(r.question)}`);
  return r.error;
}

describe('readQuestion', () => {
  it('keeps a clean question as it was sent', () => {
    expect(read({ question: 'Which backend?', options: ['SQLite', 'Postgres'] })).toEqual({
      text: 'Which backend?',
      options: ['SQLite', 'Postgres'],
    });
  });

  it('removes a leading list marker from each option', () => {
    const q = read({ question: 'Which backend?', options: ['1. SQLite', '- Postgres', 'a) JSON files'] });
    expect(q.options).toEqual(['SQLite', 'Postgres', 'JSON files']);
  });

  it('removes the other markers a model writes, and leaves an option that only starts like one', () => {
    const marked = read({
      question: 'Which?',
      options: ['2) Two', '* Star', '• Bullet', '(b) Bracketed', 'B. Lettered'],
    });
    expect(marked.options).toEqual(['Two', 'Star', 'Bullet', 'Bracketed', 'Lettered']);
    const plain = ['3.5 GB of RAM', 'a good one', 'e.g. the default', '-1 as the sentinel'];
    expect(read({ question: 'Which?', options: plain }).options).toEqual(plain);
  });

  // A marker with nothing after it has no space to match on, so it used to survive as an option the user could pick.
  it('drops an option that is only a list marker', () => {
    for (const marker of ['-', '*', '•', '–', '—', '1.', '2)', '12.', 'a)', 'B.', '(b)', ' - ', '1. \t'])
      expect(read({ question: 'Which?', options: ['SQLite', marker, 'Postgres'] }).options, marker).toEqual([
        'SQLite',
        'Postgres',
      ]);
    expect(refused({ question: 'Which?', options: ['-', '*'] })).toContain('Give 2 to 4 options');
    expect(refused({ question: 'Which?', options: '1.\n2.\n3.' })).toContain('got 0');
    expect(refused({ question: 'Which?', options: ['1.', '2) Postgres'] })).toContain('got 1');
  });

  it('keeps an option that starts like a marker and says something', () => {
    const plain = ['-O2 flag', '1.5 GB', '*.ts files', 'a)bc', '1', 'a', '--', '1.)', '(1'];
    expect(read({ question: 'Which?', options: plain.slice(0, 5) }).options).toEqual(plain.slice(0, 5));
    expect(read({ question: 'Which?', options: plain.slice(5) }).options).toEqual(plain.slice(5));
  });

  it('splits options sent as one string on its lines', () => {
    expect(read({ question: 'Which backend?', options: 'SQLite\nPostgres' }).options).toEqual(['SQLite', 'Postgres']);
    expect(read({ question: 'Which backend?', options: '1. SQLite\r\n2. Postgres\n' }).options).toEqual([
      'SQLite',
      'Postgres',
    ]);
  });

  it('reads options sent as a JSON array in a string', () => {
    expect(read({ question: 'Which backend?', options: '["SQLite", "Postgres"]' }).options).toEqual([
      'SQLite',
      'Postgres',
    ]);
  });

  it('drops empty and repeated options', () => {
    const q = read({ question: 'Which?', options: ['SQLite', '', '  ', 'Postgres', 'sqlite', '- SQLite'] });
    expect(q.options).toEqual(['SQLite', 'Postgres']);
    expect(read({ question: 'Which?', options: 'SQLite\n\nPostgres\n\nSQLite' }).options).toEqual([
      'SQLite',
      'Postgres',
    ]);
  });

  it('drops a final option that only says Other or Something else', () => {
    for (const last of [
      'Other',
      'other',
      'OTHER',
      'Something else',
      'something else',
      'Other (please specify)',
      'Something else (type your answer)',
      'Something else [describe it]',
      '4. Other',
      'Other...',
      'Other:',
    ])
      expect(read({ question: 'Which?', options: ['SQLite', 'Postgres', last] }).options, last).toEqual([
        'SQLite',
        'Postgres',
      ]);
  });

  it('keeps an option that says more than Other, and an Other that is not last', () => {
    expect(read({ question: 'Which?', options: ['SQLite', 'Other databases'] }).options).toEqual([
      'SQLite',
      'Other databases',
    ]);
    expect(read({ question: 'Which?', options: ['Other', 'SQLite', 'Postgres'] }).options).toEqual([
      'Other',
      'SQLite',
      'Postgres',
    ]);
  });

  it('refuses fewer than two options, saying what to send', () => {
    expect(refused({ question: 'Which?', options: ['SQLite'] })).toContain('Give 2 to 4 options');
    expect(refused({ question: 'Which?', options: [] })).toContain('Give 2 to 4 options');
    expect(refused({ question: 'Which?' })).toContain('Give 2 to 4 options');
    expect(refused({ question: 'Which?', options: 42 })).toContain('Give 2 to 4 options');
    // One real option is left once the repeat and the final "Other" are dropped.
    expect(refused({ question: 'Which?', options: ['SQLite', 'SQLite', 'Other'] })).toContain('Give 2 to 4 options');
  });

  it('accepts up to six options and refuses seven', () => {
    const six = ['A1', 'B2', 'C3', 'D4', 'E5', 'F6'];
    expect(read({ question: 'Which?', options: six }).options).toEqual(six);
    expect(QUESTION_LIMITS.maxOptions).toBe(6);
    expect(refused({ question: 'Which?', options: [...six, 'G7'] })).toContain('Give 2 to 4 options');
  });

  it('refuses a missing or empty question, saying what to send', () => {
    for (const question of [undefined, '', '   ', 42, '\u0007'])
      expect(refused({ question, options: ['SQLite', 'Postgres'] })).toContain('Give 2 to 4 options');
  });

  it('strips control characters from the question and the options', () => {
    const q = read({ question: 'A\u001b[31mB\u0007?', options: ['A\u001b[31mB\u0007', 'C\u0000D', 'E‮F'] });
    expect(q.text).toBe('AB?');
    expect(q.options).toEqual(['AB', 'CD', 'EF']);
  });

  it('puts a question written over several lines on one line', () => {
    expect(read({ question: 'Which backend\nshould the app use?', options: ['SQLite', 'Postgres'] }).text).toBe(
      'Which backend should the app use?',
    );
  });

  it('caps a long question at 300 characters and a long option at 200', () => {
    const q = read({ question: 'q'.repeat(400), options: ['a'.repeat(250), 'b'] });
    expect(q.text).toBe('q'.repeat(300));
    expect(q.options[0]).toBe('a'.repeat(200));
    expect(QUESTION_LIMITS).toMatchObject({ questionChars: 300, optionChars: 200 });
  });

  it('does not count options that differ only past the cap as different', () => {
    const long = 'a'.repeat(200);
    expect(refused({ question: 'Which?', options: [`${long}1`, `${long}2`] })).toContain('Give 2 to 4 options');
  });

  it('says that several options may be ticked only when multiple is true, and leaves the key out otherwise', () => {
    const args = { question: 'Which features?', options: ['Search', 'Dark mode'] };
    expect(read({ ...args, multiple: true })).toEqual({
      text: 'Which features?',
      options: ['Search', 'Dark mode'],
      multiple: true,
    });
    // Loose spellings ("true") are the registry's to read, before this: here only the flag itself counts.
    for (const multiple of [false, undefined, null, 'true', 'false', 1, 0, {}, [true]])
      expect(read({ ...args, multiple }), JSON.stringify(multiple)).not.toHaveProperty('multiple');
    expect(read(args)).not.toHaveProperty('multiple');
  });
});

describe('questionText', () => {
  // ask_user's label is this, so a refused or replayed call's row names the question as the box would have shown it.
  it('gives the text readQuestion gives, for arguments it accepts and for ones it refuses', () => {
    const raw = '  Which\u001b[31m backend\n\tshould the app\u0007 use?\u202E ';
    expect(questionText(raw)).toBe('Which backend should the app use?');
    expect(read({ question: raw, options: ['SQLite', 'Postgres'] }).text).toBe(questionText(raw));
    expect(questionText('q'.repeat(400))).toBe('q'.repeat(300));
  });

  it('gives no text for a value that holds none', () => {
    for (const value of [undefined, null, 42, {}, ['Which?'], '', ' \n ', '\u0007'])
      expect(questionText(value)).toBe('');
  });
});

describe('pickedOption', () => {
  const q: Question = { text: 'Which backend?', options: ['SQLite', 'Postgres', 'JSON files'] };

  it('names the option a 1-based pick stands for', () => {
    expect(pickedOption(q, 1)).toBe('SQLite');
    expect(pickedOption(q, 3)).toBe('JSON files');
  });

  it('names none for a pick that is out of range or not a whole number', () => {
    for (const pick of [0, 4, 9, -1, 1.5, Number.NaN, '1', null, undefined, {}])
      expect(pickedOption(q, pick), String(pick)).toBeUndefined();
  });
});

const FEATURES: Question = {
  text: 'Which features should the app have?',
  options: ['Search', 'Dark mode', 'Export to CSV'],
  multiple: true,
};

/** Lists that tick nothing a question of three options could have: every surface and the broker refuse them. */
const BAD_TICKS: unknown[] = [
  [],
  [1, 1],
  [3, 1, 3],
  [0],
  [4],
  [1, 4],
  [-1],
  [1.5],
  [Number.NaN],
  [Number.POSITIVE_INFINITY],
  ['1'],
  [1, '2'],
  [null],
  [[1]],
  // Lists with a hole, which every() and forEach() step over.
  new Array(1),
  Object.assign(new Array(3), { 0: 1, 2: 2 }),
  1,
  '1',
  { 0: 1, length: 1 },
  null,
  undefined,
];

describe('pickedOptions', () => {
  it("names the ticked options in the question's order, whatever order they were ticked in", () => {
    expect(pickedOptions(FEATURES, [3, 1])).toEqual(['Search', 'Export to CSV']);
    expect(pickedOptions(FEATURES, [2])).toEqual(['Dark mode']);
    expect(pickedOptions(FEATURES, [2, 3, 1])).toEqual(FEATURES.options);
  });

  it('names none for a list that is empty, repeats a number, or holds one that names no option', () => {
    for (const options of BAD_TICKS) expect(pickedOptions(FEATURES, options), JSON.stringify(options)).toBeUndefined();
  });
});

describe('questionResult', () => {
  const q: Question = { text: 'Which backend?', options: ['SQLite', 'Postgres', 'JSON files'] };

  it('tells the model which option was chosen', () => {
    expect(questionResult(q, { pick: 2 })).toEqual({ output: 'The user chose: Postgres', summary: 'Postgres' });
  });

  it("tells the model the user's own words", () => {
    expect(questionResult(q, { feedback: 'Use DuckDB' })).toEqual({
      output: 'The user answered in their own words: Use DuckDB',
      summary: 'Use DuckDB',
    });
    expect(questionResult(q, { feedback: '  Use DuckDB \n' }).output).toBe(
      'The user answered in their own words: Use DuckDB',
    );
  });

  it('says nobody answered for every other answer', () => {
    const others: ApprovalAnswer[] = [
      'no',
      'yes',
      'always',
      'project',
      { pick: 9 },
      { pick: 0 },
      { pick: 1.5 },
      { feedback: '  ' },
      { edit: { question: 'Another?' } },
    ];
    for (const answer of others)
      expect(questionResult(q, answer), JSON.stringify(answer)).toEqual({ output: NO_ANSWER, summary: 'no answer' });
    expect(NO_ANSWER).toBe('No answer was given. Choose the option you think is best, and say which one you chose.');
  });
});

describe('questionResult for a question that takes several options', () => {
  const ticked = (options: number[], words?: string) => questionResult(FEATURES, { picks: { options, words } });

  it("tells the model every ticked option, in the question's order", () => {
    expect(ticked([3, 1])).toEqual({
      output: 'The user chose these options:\n- Search\n- Export to CSV',
      summary: 'Search; Export to CSV',
    });
    expect(ticked([2])).toEqual({ output: 'The user chose these options:\n- Dark mode', summary: 'Dark mode' });
  });

  it("adds the user's own words on a last line, and none for words that are blank", () => {
    expect(ticked([3, 1], '  bigger fonts \n')).toEqual({
      output:
        'The user chose these options:\n- Search\n- Export to CSV\nThey also answered in their own words: bigger fonts',
      summary: 'Search; Export to CSV; bigger fonts',
    });
    expect(ticked([1], ' \n ')).toEqual(ticked([1]));
    expect(ticked([1], '')).toEqual(ticked([1]));
  });

  it('reads words alone and a skip as for any question', () => {
    expect(questionResult(FEATURES, { feedback: 'none of these' })).toEqual({
      output: 'The user answered in their own words: none of these',
      summary: 'none of these',
    });
    expect(questionResult(FEATURES, 'no')).toEqual({ output: NO_ANSWER, summary: 'no answer' });
  });

  it('says nobody answered for ticks that name no option, words beside them or not', () => {
    for (const options of BAD_TICKS)
      for (const words of [undefined, 'bigger fonts'])
        expect(
          questionResult(FEATURES, { picks: { options, words } } as ApprovalAnswer),
          JSON.stringify(options),
        ).toEqual({ output: NO_ANSWER, summary: 'no answer' });
  });

  it('takes one pick for a single question alone, and ticks for a multiple one alone', () => {
    const { multiple: _multiple, ...single } = FEATURES;
    expect(questionResult(FEATURES, { pick: 1 }).output).toBe(NO_ANSWER);
    expect(questionResult(single, { picks: { options: [1] } }).output).toBe(NO_ANSWER);
    expect(questionResult(single, { pick: 1 }).output).toBe('The user chose: Search');
  });
});

describe('answerSummary', () => {
  const q: Question = { text: 'Which backend?', options: ['SQLite: one file, no server to run', 'Postgres'] };

  // The saved result is all a reopened conversation has of an answer: reading it back must give the row's summary.
  it('reads back the summary of every kind of answer from the result the model read', () => {
    const answers: ApprovalAnswer[] = [
      { pick: 1 },
      { pick: 2 },
      { feedback: 'Use DuckDB' },
      { feedback: '  Use DuckDB,\n  it reads Parquet \n' },
      { feedback: 'The user chose: Postgres' },
      { feedback: 'A\u001b[31mB\u0007 C' },
      'no',
      'yes',
      { pick: 9 },
      { feedback: '  ' },
    ];
    for (const answer of answers) {
      const { output, summary } = questionResult(q, answer);
      expect(answerSummary(output), JSON.stringify(answer)).toBe(summary);
    }
  });

  it('gives the option, the typed words on one line, or that nobody answered', () => {
    expect(answerSummary('The user chose: Postgres')).toBe('Postgres');
    expect(answerSummary('The user answered in their own words: Use DuckDB,\nit reads Parquet')).toBe(
      'Use DuckDB, it reads Parquet',
    );
    expect(answerSummary(NO_ANSWER)).toBe('no answer');
  });

  it('never gives text a surface must not draw, since a saved result is read from disk', () => {
    expect(answerSummary('The user chose: A\u001b[31mB\u0007\u202EC')).toBe('ABC');
    expect(questionResult(q, { feedback: 'A\u001b[31mB\u0007\u202EC' }).summary).toBe('ABC');
    // Words with nothing to draw are not an empty row.
    expect(answerSummary('The user answered in their own words: \u0007')).toBe('no answer');
    expect(questionResult(q, { feedback: '\u0007' }).summary).toBe('no answer');
  });

  // A 3,000-character paste into "Something else" was drawn whole: about forty rows of transcript for one answer.
  it('shortens a long typed answer to the length a question may have, and the model still reads all of it', () => {
    const pasted = 'word '.repeat(600).trim();
    const { output, summary } = questionResult(q, { feedback: pasted });
    expect(output).toBe(`The user answered in their own words: ${pasted}`);
    expect(summary).toBe(pasted.slice(0, QUESTION_LIMITS.questionChars).trimEnd());
    expect(summary.length).toBeLessThanOrEqual(QUESTION_LIMITS.questionChars);
    // A reopened conversation reads the same short form back from the whole saved text.
    expect(answerSummary(output)).toBe(summary);
  });

  it('shortens a long answer written over many lines as one line, and never cuts an emoji in half', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
    const typed = questionResult(q, { feedback: lines });
    expect(typed.output).toContain('line 200');
    expect(typed.summary).not.toContain('\n');
    expect(typed.summary.startsWith('line 1 line 2 line 3')).toBe(true);
    expect(typed.summary.length).toBeLessThanOrEqual(QUESTION_LIMITS.questionChars);
    expect(answerSummary(typed.output)).toBe(typed.summary);

    const emoji = `${'a'.repeat(QUESTION_LIMITS.questionChars - 1)}😀 and more`;
    const cut = questionResult(q, { feedback: emoji });
    expect(cut.summary).toBe('a'.repeat(QUESTION_LIMITS.questionChars - 1));
    expect(answerSummary(cut.output)).toBe(cut.summary);
  });

  it('leaves a typed answer that fits, and a chosen option, whole', () => {
    const fits = 'a'.repeat(QUESTION_LIMITS.questionChars);
    expect(questionResult(q, { feedback: fits }).summary).toBe(fits);
    const longest: Question = { text: 'Which?', options: ['o'.repeat(QUESTION_LIMITS.optionChars), 'b'] };
    expect(questionResult(longest, { pick: 1 }).summary).toBe(longest.options[0]);
  });

  // The words are the user's own text, so a line of them can look like an option or like the lead of the words.
  it('reads ticked options and the words beside them back, whatever the words hold', () => {
    const words = [
      undefined,
      'bigger fonts',
      '- Dark mode',
      'bigger fonts\n- Dark mode\n- a third thing',
      '- one\r\n- two\r\n\r\nthree',
      'They also answered in their own words: x\n- Dark mode',
      'The user chose these options:\n- Dark mode',
      'The user chose: Dark mode',
      NO_ANSWER,
      'A\u001b[31mB\u0007 C',
      '\u0007',
      'word '.repeat(600),
    ];
    for (const text of words) {
      const { output, summary } = questionResult(FEATURES, { picks: { options: [3, 1], words: text } });
      expect(answerSummary(output), JSON.stringify(text)).toBe(summary);
      expect(summary.startsWith('Search; Export to CSV'), JSON.stringify(text)).toBe(true);
      expect(summary, JSON.stringify(text)).not.toMatch(/[\n\r\u0007\u001b]/);
    }
    // An option that reads like the lead of the words is still an option: its line starts with "- ".
    const odd: Question = { ...FEATURES, options: ['They also answered in their own words: x', '- b'] };
    const both = questionResult(odd, { picks: { options: [1, 2] } });
    expect(both.summary).toBe('They also answered in their own words: x; - b');
    expect(answerSummary(both.output)).toBe(both.summary);
  });

  it('puts words of several lines on the row as one line, after the options and never as one of them', () => {
    const { summary } = questionResult(FEATURES, { picks: { options: [1], words: 'bigger fonts\n- Dark mode' } });
    expect(summary).toBe('Search; bigger fonts - Dark mode');
  });

  it('shows every ticked option whole and shortens only the words, which are left out when nothing can be drawn', () => {
    const { maxOptions, optionChars, questionChars } = QUESTION_LIMITS;
    const options = Array.from({ length: maxOptions }, (_, i) => `${i}`.repeat(optionChars));
    const all = options.map((_, i) => i + 1);
    const { output, summary } = questionResult(
      { ...FEATURES, options },
      { picks: { options: all, words: 'w'.repeat(questionChars + 50) } },
    );
    expect(summary).toBe([...options, 'w'.repeat(questionChars)].join('; '));
    expect(output).toContain('w'.repeat(questionChars + 50));
    expect(answerSummary(output)).toBe(summary);
    expect(questionResult(FEATURES, { picks: { options: [2], words: '\u0007' } }).summary).toBe('Dark mode');
  });

  it('never gives a control character or an empty row for ticks read from disk', () => {
    expect(answerSummary('The user chose these options:\n- A\u001b[31mB\u0007\n- C\u202ED')).toBe('AB; CD');
    expect(answerSummary('The user chose these options:\n- \u0007')).toBe('no answer');
  });

  it('gives nothing for ticks that questionResult did not write', () => {
    for (const output of [
      'The user chose these options:',
      'The user chose these options:\n',
      'The user chose these options:\nSearch',
      'The user chose these options: Search',
      'The user chose these options:\n- Search\n',
      'The user chose these options:\n- Search\nand more',
      'The user chose these options:\nThey also answered in their own words: bigger fonts',
      '(ran as ask_user)\nThe user chose these options:\n- Search',
    ])
      expect(answerSummary(output), output).toBeUndefined();
  });

  it('gives nothing for a result that is not an answer', () => {
    for (const output of [
      '',
      'ask_user needs at least 2 different options and got 1. Give 2 to 4 options, one short line each.',
      'Interrupted before it ran.',
      'You already asked this. The user chose: Postgres',
      `${NO_ANSWER} `,
      'the user chose: Postgres',
      // The line quail puts first for a call made under another name is the caller's to remove (asAnswered).
      '(ran as ask_user)\nThe user chose: Postgres',
    ])
      expect(answerSummary(output), output).toBeUndefined();
  });
});

describe('a question as an approval request', () => {
  const req = {
    tool: { name: 'ask_user' },
    args: {},
    question: { text: 'Which backend?', options: ['SQLite', 'Postgres'] },
  };

  it('accepts a pick, feedback and no, and nothing that grants', () => {
    expect(acceptedAnswers(req)).toEqual(['pick', 'feedback', 'no']);
  });

  it('accepts ticks in place of a pick when several options may be ticked, and nothing that grants', () => {
    const many = { ...req, question: { ...req.question, multiple: true as const } };
    expect(acceptedAnswers(many)).toEqual(['picks', 'feedback', 'no']);
    expect(acceptedAnswers({ ...many, tool: { name: 'run_command' }, rule: 'run_command(ls*)' })).toEqual([
      'picks',
      'feedback',
      'no',
    ]);
    expect(approvalChoices(many)).toEqual([]);
  });

  it('lists no approval choices: its options are the question’s', () => {
    expect(approvalChoices(req)).toEqual([]);
  });

  it('is a question whatever tool it names', () => {
    const asEdit = { ...req, tool: { name: 'run_command' }, args: { command: 'ls' }, rule: 'run_command(ls*)' };
    expect(acceptedAnswers(asEdit)).toEqual(['pick', 'feedback', 'no']);
  });

  it('has a verb for the transcript, and a fixed last line for the box', () => {
    expect(toolVerb.ask_user).toBe('Ask');
    expect(SOMETHING_ELSE).toBe('Something else (type your answer)');
  });
});
