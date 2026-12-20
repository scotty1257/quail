import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../src/agent/session';
import { SOMETHING_ELSE } from '../src/interaction/question';
import { askUserTool } from '../src/tools/ask';
import { readFileTool } from '../src/tools/fs';
import { exitPlanTool } from '../src/tools/plan';
import { autoAnswersWaiting } from '../src/ui/keys';
import { questionAction, questionHint, questionRows } from '../src/ui/questionbox';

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
