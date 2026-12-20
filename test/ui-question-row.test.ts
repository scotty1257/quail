import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import { ToolLine } from '../src/ui/components';

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

const QUESTION = 'Which backend should the app use?';
const ANSWER = 'SQLite: one file, no server to run';
const LONG_QUESTION =
  'Which of the storage backends that the project could plausibly use should the app be built on, given who uses it?';
const LONG_ANSWER =
  'Flat JSON files: simplest, slow past a few thousand rows, but there is nothing to install and nothing to run';

/**
 * A finished ask_user call as the transcript draws it: the engine labels it with the question, and its summary is the
 * answer.
 */
function row(o: { label?: string; summary?: string; columns?: number; compact?: boolean; result?: object }) {
  const result = o.result ?? { output: `The user chose: ${o.summary ?? ANSWER}`, summary: o.summary ?? ANSWER };
  const props = { name: 'ask_user', label: o.label ?? QUESTION, risk: 'safe', result, compact: o.compact };
  return plain(renderToString(createElement(ToolLine, props as never), { columns: o.columns ?? 100 }));
}

describe("a question's row in the transcript", () => {
  it('reads as the question and the answer on one row, in code mode and outside it', () => {
    const expected = `● Ask ${QUESTION} → ${ANSWER}`;
    expect(row({ compact: true })).toBe(expected);
    // Outside code mode a finished call has a blank line under it.
    expect(row({ compact: false })).toBe(`${expected}\n`);
  });

  // The usual row cuts a long label in the middle and never shrinks the summary: at 60 columns this question read
  // "Which ba…app use?", and beside a long answer it was dropped altogether.
  it('wraps a long question and a long answer whole, where another call would be cut to fit', () => {
    for (const compact of [true, false]) {
      const out = row({ label: LONG_QUESTION, summary: LONG_ANSWER, columns: 40, compact });
      const lines = out.trimEnd().split('\n');
      expect(Math.max(...lines.map((l) => stringWidth(l)))).toBeLessThanOrEqual(40);
      expect(out).not.toContain('…');
      const words = lines.map((l) => l.trim()).join(' ');
      expect(words).toBe(`● Ask ${LONG_QUESTION} → ${LONG_ANSWER}`);
      // The rows after the first sit under the verb, clear of the dot.
      expect(lines.slice(1).every((l) => l.startsWith('  '))).toBe(true);
    }
  });

  it('keeps the question whole at the width the usual row cut it', () => {
    const words = row({ columns: 60, compact: true })
      .split('\n')
      .map((l) => l.trim())
      .join(' ');
    expect(words).toBe(`● Ask ${QUESTION} → ${ANSWER}`);
  });

  it('says when nobody answered', () => {
    const skipped = { output: 'No answer was given. Choose the option you think is best.', summary: 'no answer' };
    expect(row({ result: skipped, compact: true })).toBe(`● Ask ${QUESTION} → no answer`);
  });

  it('leaves out how long the user took to answer', () => {
    const props = {
      name: 'ask_user',
      label: QUESTION,
      risk: 'safe',
      result: { output: `The user chose: ${ANSWER}`, summary: ANSWER },
      ms: 42_000,
      compact: true,
    };
    expect(plain(renderToString(createElement(ToolLine, props as never), { columns: 100 }))).not.toContain('42');
  });

  it('draws a question that was refused as any failed call, with what went wrong under it', () => {
    const refused = {
      output: 'ask_user needs at least 2 different options and got 1.',
      isError: true,
      summary: 'bad arguments',
    };
    const lines = row({ result: refused, compact: true }).split('\n');
    expect(lines[0]).toBe(`✗ Ask ${QUESTION}`);
    expect(lines[1]).toBe('  ⎿ bad arguments');
  });

  // A reopened conversation does not keep what a tool said (its rows end as "earlier", with no output), so there is
  // no answer to put after the arrow.
  it('draws a question from before the conversation was reopened as any earlier call', () => {
    const earlier = { output: '', summary: 'earlier' };
    expect(row({ result: earlier, compact: true })).toBe(`● Ask ${QUESTION} · earlier`);
  });
});
