import { renderToString } from 'ink';
import type { Message } from 'ollama';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { Session } from '../src/agent/session';
import { NO_ANSWER, QUESTION_LIMITS, questionResult, readQuestion } from '../src/interaction/question';
import { askUserTool } from '../src/tools/ask';
import { ToolLine } from '../src/ui/components';
import { replayItems } from '../src/ui/transcript';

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

/**
 * The row /resume draws for a saved ask_user call whose result is `content` (none when undefined): the saved
 * conversation goes through replayItems, as the terminal reopens it, and the item it gives is drawn.
 */
function replayedRow(content: string | undefined, question = QUESTION): string {
  const call = { function: { name: 'ask_user', arguments: { question, options: ['1. SQLite', '2. Postgres'] } } };
  const messages = [
    { role: 'user', content: 'build the app' },
    { role: 'assistant', content: '', tool_calls: [call] },
    ...(content === undefined ? [] : [{ role: 'tool', content, tool_name: 'ask_user' }]),
  ] as Message[];
  const session = {
    conversation: Conversation.load({ messages }),
    tools: [askUserTool] as unknown as Session['tools'],
  };
  const item = replayItems(session, 100).find((i) => i.kind === 'tool');
  if (item?.kind !== 'tool') throw new Error('expected a tool item');
  const { name, label, risk, result } = item;
  const props = { name, label, risk, result, compact: true };
  return plain(renderToString(createElement(ToolLine, props as never), { columns: 100 }));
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

  // Built as the engine builds it: the row draws the summary questionResult gives for the words the user typed.
  it('draws a long typed answer shortened, in a few rows where it took about forty', () => {
    const pasted = 'word '.repeat(600).trim();
    const result = questionResult({ text: QUESTION, options: ['SQLite', 'Postgres'] }, { feedback: pasted });
    const lines = row({ result, columns: 80, compact: true }).trimEnd().split('\n');
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(lines[0].startsWith(`● Ask ${QUESTION} → word word`)).toBe(true);
    expect(lines.map((l) => l.trim()).join(' ')).toBe(
      `● Ask ${QUESTION} → ${pasted.slice(0, QUESTION_LIMITS.questionChars).trimEnd()}`,
    );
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

  // A reopened conversation keeps no tool's output, but a question's saved result is the answer itself: the row reads
  // as it did when the question was answered, and never "earlier".
  it('draws a question from before the conversation was reopened with its answer, as it drew it live', () => {
    const live = `● Ask ${QUESTION} → ${ANSWER}`;
    expect(replayedRow(`The user chose: ${ANSWER}`)).toBe(live);
    expect(row({ compact: true })).toBe(live);
    expect(replayedRow('The user answered in their own words: Use DuckDB,\nit reads Parquet')).toBe(
      `● Ask ${QUESTION} → Use DuckDB, it reads Parquet`,
    );
    expect(replayedRow(NO_ANSWER)).toBe(`● Ask ${QUESTION} → no answer`);
  });

  it('draws the reopened question as it was shown, whatever the saved call holds', () => {
    const raw = `  Which\u001b[31m backend\n\tshould the app\u0007 use?\u202E `;
    expect(replayedRow(`The user chose: ${ANSWER}`, raw)).toBe(`● Ask ${QUESTION} → ${ANSWER}`);
    expect(replayedRow('The user chose: SQ\u001b]0;title\u0007Lite\u202E')).toBe(`● Ask ${QUESTION} → SQLite`);
  });

  it('draws a reopened question that quail refused to ask as it drew it live: failed, with why under it', () => {
    const read = readQuestion({ question: QUESTION, options: ['SQLite'] });
    const refused = 'error' in read ? read.error : '';
    const live = row({ result: { output: refused, isError: true, summary: 'bad arguments' }, compact: true });
    expect(live.split('\n').slice(0, 2)).toEqual([`✗ Ask ${QUESTION}`, '  ⎿ bad arguments']);
    expect(replayedRow(refused)).toBe(live);
  });

  it('draws a reopened question that was never answered as any earlier call', () => {
    expect(replayedRow('ask_user needs at least 2 different options and got 1.')).toBe(`● Ask ${QUESTION} · earlier`);
    expect(replayedRow('Interrupted before it ran.').split('\n')[0]).toBe(`✗ Ask ${QUESTION}`);
    // A call saved with no result is given one when the conversation is loaded: it was cut off.
    expect(replayedRow(undefined).split('\n').slice(0, 2)).toEqual([`✗ Ask ${QUESTION}`, '  ⎿ interrupted']);
  });
});
