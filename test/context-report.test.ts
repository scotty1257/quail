import { describe, expect, it } from 'vitest';
import { stripContext } from '../src/attachments';
import { contextReport } from '../src/telemetry/perf';

describe('contextReport', () => {
  const big = 'x'.repeat(4000);
  const out = contextReport(
    {
      system: 'You are quail.',
      tools: [{ name: 'read_file' }],
      messages: [
        { role: 'user', content: `<context>\nCurrent time: now\n</context>\n\nread the file` },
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
    },
    stripContext,
  );
  it('breaks usage down by kind', () => {
    expect(out).toContain('| System prompt |');
    expect(out).toContain('| Tool results |');
    expect(out).toContain('| Added context');
    expect(out).toContain('estimated, no request yet');
  });
  it('lists the largest items', () => {
    expect(out).toMatch(/\*\*Largest items\*\*[\s\S]*read_file result — const a = 1;/);
  });
});
