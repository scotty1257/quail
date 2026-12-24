import { describe, expect, it } from 'vitest';
import { inputView, wrapInput } from '../src/ui/inputview';

const INVERSE = '\x1b[7m';
const PLAIN = '\x1b[27m';
/** The text as the prompt box colours it, with the cursor on the character at `at`. */
const drawn = (text: string, at: number) =>
  `${text.slice(0, at)}${INVERSE}${text[at] && text[at] !== '\n' ? text[at] : ' '}${PLAIN}${text.slice(text[at] === '\n' ? at : at + 1)}`;

/** The row wrapInput says the cursor is on, and the one that has the highlighted character. */
function cursorRow(text: string, at: number, width: number) {
  const { rows, cursor } = wrapInput(drawn(text, at), text.slice(0, at), width);
  return { said: cursor, drawn: rows.findIndex((r) => r.includes(INVERSE)) };
}

describe('the prompt text as screen rows', () => {
  it('knows the row of the cursor at every place in a wrapped text of several lines', () => {
    const text = 'one two three four five\n\nsupercalifragilisticexpialidocious and more\nlast';
    for (let at = 0; at <= text.length; at++) {
      const row = cursorRow(text, at, 11);
      expect(row.said, `at ${at}`).toBe(row.drawn);
    }
  });

  it('counts an accent written as its own character with its letter', () => {
    // A file name from macOS: ten e's with the accent apart, which wrapping writes as ten letters.
    const text = `${'e\u0301'.repeat(10)} end`;
    expect(wrapInput(text, text, 5).cursor).toBe(wrapInput(text, text, 5).rows.length - 1);
    expect(wrapInput(text, 'e\u0301'.repeat(6), 5).cursor).toBe(1);
  });

  it('leaves the lines whole when the box has no width', () => {
    const long = 'word '.repeat(100);
    expect(wrapInput(`${long}\nb`, '', Number.POSITIVE_INFINITY).rows).toEqual([long, 'b']);
  });
});

describe('the rows the prompt box shows', () => {
  const text = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join('\n');
  const upTo = (row: number) => text.split('\n').slice(0, row).join('\n');
  const view = (row: number, top: number) => inputView(text, upTo(row), { width: 40, max: 5, top });

  it('is the end of the text with the cursor there', () => {
    expect(view(20, 0)).toEqual({
      rows: ['row 16', 'row 17', 'row 18', 'row 19', 'row 20'],
      top: 15,
      above: 15,
      below: 0,
    });
  });

  it('stays still while the cursor moves inside it and follows it out', () => {
    expect(view(17, 15).top).toBe(15);
    expect(view(16, 15).top).toBe(15);
    expect(view(15, 15)).toMatchObject({ top: 14, above: 14, below: 1 });
    expect(view(1, 14)).toMatchObject({ top: 0, above: 0, below: 15 });
  });

  it('shows a short text whole', () => {
    expect(inputView('a\nb', 'a\nb', { width: 40, max: 5, top: 3 })).toEqual({
      rows: ['a', 'b'],
      top: 0,
      above: 0,
      below: 0,
    });
  });
});
