import { describe, expect, it } from 'vitest';
import { stripContext } from '../src/attachments';
import type { ContextInput } from '../src/telemetry/contextbreakdown';
import { contextReport } from '../src/telemetry/perf';

const tool = (name: string, description: string) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties: {} } },
});

describe('contextReport', () => {
  const big = 'x'.repeat(4000);
  const input: ContextInput = {
    system: [
      'You are quail.',
      '',
      '## How to work',
      'w'.repeat(2000),
      '',
      '## More tools',
      'These run through call_tool:',
      '- web_fetch: Fetch a page.',
    ].join('\n'),
    tools: [tool('read_file', 'Read a file.'), tool('edit_file', `Edit a file. ${'e'.repeat(1200)}`)],
    messages: [
      {
        role: 'user',
        content: `<context>\nCurrent time: now\n</context>\n\n<git_status>\n${'M a.ts\n'.repeat(100)}</git_status>\n\nread the file`,
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
      },
      { role: 'tool', content: `const a = 1;\n${big}`, tool_name: 'read_file' },
      { role: 'assistant', content: 'done' },
    ],
    model: 'm',
    budget: 10_000,
    lastPromptTokens: 0,
    compactionPoint: 8_000,
  };
  const out = contextReport(input, stripContext);
  it('breaks usage down by kind', () => {
    expect(out).toContain('| █ System prompt |');
    expect(out).toContain('| ▒ Tool results |');
    expect(out).toContain('| ░ Added context');
    expect(out).toContain('estimated, no request yet');
  });
  it('lists the largest items', () => {
    expect(out).toMatch(/\*\*Largest items\*\*[\s\S]*read_file result — const a = 1;/);
  });
  it('draws a 10 by 10 grid with a legend', () => {
    const grid = out.match(/```\n([\s\S]*?)\n```/)?.[1].split('\n') ?? [];
    expect(grid).toHaveLength(10);
    expect(grid.join('').replace(/ /g, '')).toHaveLength(100);
    expect(grid[9].endsWith('× × ×')).toBe(true);
    expect(out).toMatch(/█ system prompt, ▓ tool schemas, ▒ messages/);
  });
  it('shows free space and the compaction buffer as shares of the budget', () => {
    expect(out).toMatch(/\| · Free space \| [\d.]+k \|/);
    expect(out).toContain('| × Compaction buffer | 2.0k | 20% |');
    expect(out).toContain('quail summarizes older turns past 8.0k tokens');
  });
  it('lists each tool schema, largest first', () => {
    expect(out).toMatch(/\*\*Tool schemas\*\*\n\n- \d+ · edit_file\n- \d+ · read_file/);
  });
  it('splits the system prompt into its parts, largest first', () => {
    expect(out).toMatch(
      /\*\*System prompt\*\*\n\n- [\d.k]+ · How to work\n- \d+ · More tools \(names only[^\n]*\n- \d+ · Instructions/,
    );
    expect(out).toContain('More tools (names only');
  });
  it('splits added context by its tags', () => {
    expect(out).toMatch(/\*\*Added context\*\*\n\n- \d+ · `<git_status>`\n- \d+ · `<context>`/);
  });
  it('caps a long tool list', () => {
    const many = contextReport(
      { ...input, tools: Array.from({ length: 14 }, (_, i) => tool(`t${i}`, 'x'.repeat(100 + i * 10))) },
      stripContext,
    );
    expect(many).toContain('- …and 4 more, ');
    expect(many).not.toContain('· t0\n');
  });
  it('scales the table to the measured prompt, so its rows agree with the headline', () => {
    const measured = contextReport({ ...input, lastPromptTokens: 5000 }, stripContext);
    expect(measured).toContain('About 5.0k of 10k usable tokens (50%)');
    const rows = [...measured.matchAll(/^\| [█▓▒░] [^|]+\| ([\d.]+)(k?) \|/gm)].map(
      ([, n, k]) => Number(n) * (k ? 1000 : 1),
    );
    // Each row is rounded to a tenth of a thousand.
    expect(Math.abs(rows.reduce((a, n) => a + n, 0) - 5000)).toBeLessThan(200);
  });
  it('leaves out the buffer row when no compaction point is known', () => {
    const none = contextReport({ ...input, compactionPoint: undefined }, stripContext);
    expect(none).not.toContain('Compaction buffer');
    expect(none).toContain('Free space');
  });
});
