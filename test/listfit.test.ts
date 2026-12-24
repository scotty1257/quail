import { Box, renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { planWindow } from '../src/tools/plan';
import type { PlanStep } from '../src/tools/registry';
import { Select } from '../src/ui/components';
import { fitPicker, type PickerState } from '../src/ui/modelpicker';
import { abovePrompt, listFit, promptLines, textRows } from '../src/ui/viewport';

describe('listFit', () => {
  const fitted = (rows: number, want = 12) => listFit({ rows, around: 4, blanks: 2, want, least: 6 });
  it('gives a list what it wants when there is room, blank lines included', () => {
    expect(fitted(30)).toEqual({ rows: 12, spaced: true });
    expect(fitted(9, 3)).toEqual({ rows: 3, spaced: true });
    expect(fitted(Number.POSITIVE_INFINITY)).toEqual({ rows: 12, spaced: true });
  });
  it('takes rows from the list, then the blank lines, and keeps one row', () => {
    expect(fitted(12)).toEqual({ rows: 6, spaced: true });
    expect(fitted(11)).toEqual({ rows: 7, spaced: false });
    expect(fitted(6)).toEqual({ rows: 2, spaced: false });
    expect(fitted(2)).toEqual({ rows: 1, spaced: false });
  });
});

describe('what stands between a panel and the prompt box', () => {
  const above = (over: Partial<Parameters<typeof abovePrompt>[0]>) =>
    abovePrompt({ room: 17, open: false, queued: 0, plan: 0, busyLine: false, prompt: 8, ...over });

  it('counts the spinner, the plan and the queued follow-ups', () => {
    expect(above({})).toEqual({ queued: 0, plan: 0, rows: 0 });
    expect(above({ busyLine: true, plan: 3, queued: 2 })).toEqual({ queued: 2, plan: 3, rows: 2 + 4 + 2 });
  });

  it('shows the newest of a long queue after a line that counts it', () => {
    expect(above({ queued: 5 })).toMatchObject({ queued: 5, rows: 5 });
    expect(above({ queued: 12 })).toMatchObject({ queued: 4, rows: 5 });
  });

  it('makes way for an open panel: one line for the queue, and the plan only where there is plenty', () => {
    expect(above({ open: true, queued: 1 })).toMatchObject({ queued: 1, rows: 1 });
    expect(above({ open: true, queued: 5, plan: 6 })).toEqual({ queued: 0, plan: 0, rows: 1 });
    expect(above({ open: true, room: 40, plan: 6 })).toEqual({ queued: 0, plan: 6, rows: 7 });
  });

  it('shows as many steps of a long plan as leave the prompt box room to grow, under a line that counts them', () => {
    // 17 rows, less the spinner's 2 and the 7 the prompt box may still take: 8, one of them blank.
    expect(above({ busyLine: true, plan: 7 })).toEqual({ queued: 0, plan: 7, rows: 2 + 7 + 1 });
    expect(above({ busyLine: true, plan: 8 })).toEqual({ queued: 0, plan: 6, rows: 2 + 1 + 6 + 1 });
    expect(above({ busyLine: true, plan: 40, queued: 5 })).toEqual({ queued: 5, plan: 1, rows: 5 + 2 + 1 + 1 + 1 });
    expect(above({ busyLine: true, plan: 40, room: 11 })).toEqual({ queued: 0, plan: 0, rows: 2 });
  });
});

describe('the steps of a plan that show', () => {
  const plan = (current: number, total = 18): PlanStep[] =>
    Array.from({ length: total }, (_, i) => ({
      text: `step ${i + 1}`,
      status: i + 1 < current ? 'done' : i + 1 === current ? 'in_progress' : 'pending',
    }));
  const shown = (steps: PlanStep[], rows: number) => {
    const window = planWindow(steps, rows);
    return { at: window.at, texts: window.steps.map((s) => s.text) };
  };

  it('are those around the current one', () => {
    expect(shown(plan(9), 5)).toEqual({ at: 9, texts: [7, 8, 9, 10, 11].map((n) => `step ${n}`) });
    expect(shown(plan(9), 1)).toMatchObject({ at: 9, texts: ['step 9'] });
    expect(shown(plan(1), 3)).toMatchObject({ at: 1, texts: ['step 1', 'step 2', 'step 3'] });
    expect(shown(plan(18), 3)).toMatchObject({ at: 18, texts: ['step 16', 'step 17', 'step 18'] });
    expect(shown(plan(2, 3), 3).texts).toHaveLength(3);
  });

  it('are those around the first one not done while none is in progress', () => {
    const between = plan(9).map((s) => (s.status === 'in_progress' ? { ...s, status: 'pending' as const } : s));
    expect(shown(between, 3)).toMatchObject({ at: 9, texts: ['step 8', 'step 9', 'step 10'] });
  });
});

describe('the sizes text is laid out for', () => {
  it('gives the prompt box a third of the window', () => {
    expect([24, 16, 2].map(promptLines)).toEqual([8, 5, 1]);
  });
  it('counts wrapped rows', () => {
    expect(textRows(['one two three', '', 'four'], 7)).toBe(4);
  });
});

/** A picker as `/resume` opens it, drawn in the margins the app gives it, as lines without their colours. */
function picker(o: { columns: number; rows: number; initial: number; detail?: boolean }) {
  const items = Array.from({ length: 15 }, (_, i) => ({
    label: `Conversation ${i + 1} about something with a rather long title that goes on`,
    value: i,
    hint: 'chat · 2h ago',
    ...(o.detail === false ? {} : { detail: 'The user asked for the history of a thing in detail, with examples.' }),
  }));
  const select = createElement(Select<number>, {
    title: 'Resume a session',
    items,
    onSelect() {},
    onCancel() {},
    initial: o.initial,
    width: o.columns,
    rows: o.rows,
  });
  const out = renderToString(createElement(Box, { width: o.columns, flexDirection: 'column' }, select), {
    columns: o.columns,
  });
  return out.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
}

describe('a picker on a short or narrow screen', () => {
  // The rows an 80×18, 80×16 and 40×24 window leave a panel over the prompt box.
  it.each([
    [77, 11],
    [77, 9],
    [37, 18],
    [37, 9],
  ])('shows the highlighted row and the keys in %i×%i, wherever the cursor is', (columns, rows) => {
    for (let initial = 0; initial < 15; initial++) {
      const lines = picker({ columns, rows, initial });
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines.filter((l) => l.includes('❯'))).toHaveLength(1);
      expect(lines.join(' ').replace(/[┃\s]+/g, ' ')).toContain('enter confirm · esc cancel');
    }
  });

  it('keeps its blank lines when it has few rows to show', () => {
    const one = createElement(Select<number>, {
      title: 'Rewind to before…',
      items: [{ label: 'edit it', value: 1 }],
      onSelect() {},
      onCancel() {},
      width: 77,
      rows: 9,
    });
    // The padding, the title, the row and the keys.
    expect(renderToString(one, { columns: 77 }).split('\n')).toHaveLength(5);
  });

  it('is as tall as it was where there is room', () => {
    // Twelve lines of rows, the title, the keys and the padding.
    expect(picker({ columns: 120, rows: 40, initial: 0 })).toHaveLength(16);
    expect(picker({ columns: 120, rows: 40, initial: 0, detail: false })).toHaveLength(16);
  });
});

describe('the model picker on a short screen', () => {
  const details = {
    id: 'someone/some-model-GGUF',
    author: 'someone',
    gated: false,
    downloads: 1200,
    likes: 3,
    summary: 'A model that does many things, described at length. '.repeat(4).trim(),
    quants: Array.from({ length: 12 }, (_, i) => ({ name: `Q${i + 1}_K`, files: [], size: 1e9, complete: true })),
    projectors: [],
  };
  const state = (cursor: number): PickerState => ({
    entries: [],
    stack: [{ name: 'details', details, cursor, vision: false }],
    seq: 0,
  });

  it('shows fewer quants so that the chosen one and the keys fit under a long summary', () => {
    for (let cursor = 0; cursor < 12; cursor++) {
      const screen = fitPicker(state(cursor), { width: 70, visible: 8, rows: 12 });
      const around = screen.lines.filter((l) => l.selected === undefined).map((l) => l.text);
      const listed = screen.lines.filter((l) => l.selected !== undefined);
      expect(textRows([screen.title, screen.footer, ...around], 72) + listed.length).toBeLessThanOrEqual(12);
      expect(listed.filter((l) => l.selected)).toHaveLength(1);
    }
  });
});
