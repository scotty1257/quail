import { describe, expect, it } from 'vitest';
import type { CardDisplay } from '../src/interaction/card';
import { inView } from './page-view';

/*
 * One card of every kind that holds words in Hebrew, as the page draws it. A name, a path, a line of a file and a
 * JSON value stand in the order they were written; a sentence reads in the direction of its own first letter.
 */

/** Two Hebrew words around an English one. Read as a sentence they start at the right. */
const SENTENCE = 'אבג abc דהו';
const FROM_THE_RIGHT = ['דהו', 'abc', 'אבג'];

interface Case {
  card: CardDisplay;
  /** What each part of the card draws, by its selector: its pieces from left to right. */
  drawn: Record<string, string[]>;
}

const CASES: { [K in CardDisplay['kind']]: Case } = {
  table: {
    card: {
      kind: 'table',
      title: SENTENCE,
      columns: [{ label: SENTENCE }, { label: 'B' }],
      rows: [[SENTENCE, SENTENCE]],
    },
    drawn: {
      '.tool-card-title': FROM_THE_RIGHT,
      '.card-sort-name': FROM_THE_RIGHT,
      'td:first-child': FROM_THE_RIGHT,
      'td:last-child': FROM_THE_RIGHT,
    },
  },
  calc: {
    card: { kind: 'calc', lines: [{ expression: '12 + 3', result: '15' }] },
    drawn: { '.card-calc-expression .katex-html': ['12', '+', '3'] },
  },
  page: {
    card: {
      kind: 'page',
      url: 'https://example.com/post',
      site: 'אבג',
      title: SENTENCE,
      description: SENTENCE,
      words: 900,
      minutes: 4,
    },
    drawn: {
      '.card-page-title': FROM_THE_RIGHT,
      '.card-page-about': FROM_THE_RIGHT,
      '.card-page-facts': ['אבג', '4 min read'],
    },
  },
  list: {
    card: { kind: 'list', of: 'todos', items: [{ id: 1, text: SENTENCE, due: 'זחט' }] },
    drawn: { '.card-todo-text': FROM_THE_RIGHT, '.card-todo': ['אבג', 'זחט'] },
  },
  matches: {
    card: {
      kind: 'matches',
      files: [
        {
          path: 'אבג/דהו.ts',
          hits: [
            { line: 1, text: 'x = אבג * דהו;', spans: [[10, 13]] },
            // A match inside a word, whose letters still read from the right.
            { line: 2, text: 'אבגדהו', spans: [[0, 3]] },
          ],
        },
      ],
      total: 2,
    },
    drawn: {
      '.card-path': ['אבג', 'דהו', '.ts'],
      '.card-match-line:first-child .card-match-text': ['x', 'אבג', '*', 'דהו', ';'],
      '.card-match-line:last-child .card-match-text': ['דהו', 'אבג'],
    },
  },
  problems: {
    card: {
      kind: 'problems',
      items: [{ file: 'אבג/דהו.ts', line: 12, column: 5, severity: 'error', message: SENTENCE, code: 'TS1' }],
    },
    drawn: {
      '.card-problem p:first-child': ['Error:', ...FROM_THE_RIGHT],
      '.card-path': ['אבג', 'דהו', '.ts:12:5'],
    },
  },
  json: {
    card: { kind: 'json', text: '{"אבג":"דהו","list":["זחט"]}' },
    drawn: { '.card-json-leaf': ['אבג', ':', 'דהו'] },
  },
  clock: {
    card: {
      kind: 'clock',
      at: Date.UTC(2026, 11, 23, 17, 14),
      zones: [{ label: SENTENCE, timeZone: 'Asia/Jerusalem' }],
    },
    drawn: { '.card-clock-place': FROM_THE_RIGHT },
  },
  graph: {
    card: { kind: 'graph', formulas: ['x + 1'], x: [-1, 1], y: [-1, 3] },
    drawn: { '.card-graph-key .katex-html': ['x', '+', '1'] },
  },
};

describe.runIf(process.platform === 'darwin')('the words of a card on the page', { timeout: 60_000 }, () => {
  it.each(Object.entries(CASES))('of the kind %s read in the right order', async (_, { card, drawn }) => {
    const got = await inView(`
      const card = T.draw('CardView', { card: ${JSON.stringify(card)}, slot: { place: 'answer' }, timeZone: 'UTC', locale: 'en-US' });
      const wanted = ${JSON.stringify(drawn)};
      return Object.fromEntries(Object.entries(wanted).map(([part, pieces]) => [part, drawn(card.querySelector(part), pieces)]));
    `);
    expect(got).toEqual(drawn);
  });
});
