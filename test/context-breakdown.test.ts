import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { stripContext } from '../src/attachments';
import {
  allotCells,
  apportion,
  type ContextBreakdown,
  contextGrid,
  contextHeadline,
  contextNotes,
  contextRows,
  shareOf,
  shortTokens,
} from '../src/interaction/contextview';
import { type ContextInput, contextBreakdown, sessionContext } from '../src/telemetry/contextbreakdown';

const tool = (name: string, size = 100) => ({
  type: 'function',
  function: { name, description: 'd'.repeat(size), parameters: { type: 'object', properties: {} } },
});

const input: ContextInput = {
  system: `You are quail.\n\n## How to work\n${'w'.repeat(2000)}\n\n## Tools\nUse them.`,
  tools: [tool('read_file'), tool('edit_file', 1200)],
  messages: [
    {
      role: 'user',
      content: `<conversation_summary>\n${'s'.repeat(600)}\n</conversation_summary>\n\n<context>\nCurrent time: now\n</context>\n\nread the file`,
      images: ['x'],
    },
    { role: 'assistant', content: 'ok', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a' } } }] },
    { role: 'tool', content: `\x1b[31mconst a = 1;\x1b[0m\n${'x'.repeat(4000)}`, tool_name: 'read_file' },
    { role: 'assistant', content: 'done' },
  ],
  model: 'm',
  budget: 10_000,
  lastPromptTokens: 0,
  compactionPoint: 8_000,
};
const breakdown = (over: Partial<ContextInput> = {}) => contextBreakdown({ ...input, ...over }, stripContext);
const sum = (parts: { tokens: number }[]) => parts.reduce((a, p) => a + p.tokens, 0);

/** The rows add up to the headline, and each category's parts to the category. */
function expectToAddUp(b: ContextBreakdown) {
  expect(sum(b.categories)).toBe(b.used);
  for (const c of b.categories) expect(sum(c.parts), c.name).toBe(c.tokens);
}

describe('contextBreakdown', () => {
  it('adds up to the headline before a request, when every number is an estimate', () => {
    const b = breakdown();
    expect(b.measured).toBe(false);
    expectToAddUp(b);
  });

  it.each([1, 137, 5000, 9001, 123_457])('adds up to the %i tokens the server measured', (lastPromptTokens) => {
    const b = breakdown({ lastPromptTokens });
    expect(b).toMatchObject({ used: lastPromptTokens, measured: true });
    expectToAddUp(b);
  });

  it('names what is in each category, largest first', () => {
    const b = breakdown();
    const parts = (id: string) => b.categories.find((c) => c.id === id)?.parts.map((p) => p.name);
    expect(parts('system')).toEqual(['How to work', 'Tools', 'Instructions']);
    expect(parts('tools')).toEqual(['edit_file', 'read_file']);
    expect(parts('messages')).toEqual([
      'Tool results',
      'Earlier conversation (summary)',
      'Tool calls',
      'Your messages',
      'Replies',
    ]);
    expect(parts('added')).toContain('<context>');
  });

  it('fills the budget with the categories, the free space and the buffer', () => {
    for (const lastPromptTokens of [0, 5000, 8000, 9000, 10_000]) {
      expect(sum(contextRows(breakdown({ lastPromptTokens }))), `${lastPromptTokens}`).toBe(10_000);
    }
    expect(breakdown({ lastPromptTokens: 5000 })).toMatchObject({ compactAt: 8000, free: 3000, buffer: 2000 });
    expect(breakdown({ lastPromptTokens: 9000 })).toMatchObject({ free: 0, buffer: 1000 });
    expect(breakdown({ lastPromptTokens: 12_000 })).toMatchObject({ free: 0, buffer: 0 });
  });

  it('has no buffer and names no point when the compaction setting gives none', () => {
    const b = breakdown({ compactionPoint: undefined, lastPromptTokens: 4000 });
    expect(b).toMatchObject({ free: 6000, buffer: 0 });
    expect(b).not.toHaveProperty('compactAt');
  });

  it('leaves out a category with nothing in it', () => {
    expect(breakdown({ tools: [], messages: [] }).categories.map((c) => c.id)).toEqual(['system']);
  });

  it('names the largest items at the measured scale, with no terminal escapes and one short line of a result', () => {
    const small = breakdown().largest;
    expect(small[0].name).toBe('#2 read_file result — const a = 1;');
    const twice = breakdown({ lastPromptTokens: breakdown().used * 2 }).largest;
    expect(twice[0].tokens).toBe(small[0].tokens * 2);
  });

  it('bounds what a list can hold: long names are cut, and past 200 parts the rest are one', () => {
    const b = breakdown({ tools: [...Array.from({ length: 300 }, (_, i) => tool(`t${i}`)), tool('n'.repeat(500))] });
    const parts = b.categories.find((c) => c.id === 'tools')?.parts ?? [];
    expect(parts).toHaveLength(200);
    expect(parts.at(-1)?.name).toBe('102 more');
    expect(Math.max(...parts.map((p) => p.name.length))).toBeLessThanOrEqual(80);
    expectToAddUp(b);
  });
});

describe('the words round the numbers', () => {
  it('says how full the context is, and when that is only an estimate', () => {
    expect(contextHeadline(breakdown({ lastPromptTokens: 2100 }))).toBe('About 2.1k of 10k usable tokens (21%)');
    expect(contextHeadline(breakdown())).toMatch(/\(\d+%\) · estimated, no request yet$/);
  });

  it('says where quail starts summarizing, and whether images are in the count', () => {
    expect(contextNotes(breakdown())).toEqual([
      'quail summarizes older turns past 8.0k tokens.',
      'Plus 1 image, not counted here.',
    ]);
    expect(contextNotes(breakdown({ lastPromptTokens: 900 }))[1]).toBe(
      'The total includes 1 image, spread over the rows.',
    );
  });

  it('shortens counts, and never calls a little nothing', () => {
    expect([0, 640, 6240, 9949, 9950, 21_400].map(shortTokens)).toEqual(['0', '640', '6.2k', '9.9k', '10k', '21k']);
    expect([0, 1, 170, 1000].map((n) => shareOf(n, 1000))).toEqual(['0%', '<1%', '17%', '100%']);
  });
});

describe('apportion', () => {
  it('shares out whole numbers in proportion that add up exactly', () => {
    expect(apportion([1, 1, 1], 100).sort()).toEqual([33, 33, 34]);
    expect(apportion([0, 3], 7)).toEqual([0, 7]);
    expect(apportion([0, 0], 7)).toEqual([0, 0]);
    expect(apportion([], 7)).toEqual([]);
  });
});

describe('allotCells', () => {
  it('gives each category cells by its share of the total, summing to the grid size', () => {
    expect(allotCells([10, 30, 60], 100)).toEqual([10, 30, 60]);
    expect(allotCells([1, 1, 1], 100).sort()).toEqual([33, 33, 34]);
  });
  it('shows a small but nonzero category as one cell, and an empty one as none', () => {
    expect(allotCells([1, 0, 999], 100)).toEqual([1, 0, 99]);
  });
  it('allots nothing when there is nothing to show', () => {
    expect(allotCells([0, 0], 100)).toEqual([0, 0]);
  });
});

describe('contextGrid', () => {
  it('lays the cells out line by line, in the order of the rows', () => {
    const rows = [
      { id: 'system' as const, name: 'System prompt', tokens: 25, parts: [] },
      { id: 'free' as const, name: 'Free space', tokens: 75, parts: [] },
    ];
    const grid = contextGrid(rows, { columns: 10, lines: 10 });
    expect(grid.map((l) => l.length)).toEqual(Array(10).fill(10));
    expect(grid[2]).toEqual([...Array(5).fill('system'), ...Array(5).fill('free')]);
    expect(grid.flat().filter((id) => id === 'system')).toHaveLength(25);
  });
});

describe('sessionContext', () => {
  const session = (over: Partial<Session>) =>
    ({ contextSnapshot: () => input, nothingToCompact: false, ...over }) as unknown as Session;

  it('says that /compact would find nothing, and that the model is a hosted one, and is silent otherwise', () => {
    const plain = sessionContext(session({ model: 'local/ornith' }));
    expect(plain).toEqual(breakdown());
    expect(sessionContext(session({ model: 'local/ornith', nothingToCompact: true }))).toEqual({
      ...plain,
      nothingToCompact: true,
    });
    expect(sessionContext(session({ model: 'openrouter/anthropic/claude' }))).toEqual({ ...plain, hosted: true });
  });
});
