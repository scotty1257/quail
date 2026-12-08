import { renderToString } from 'ink';
import { createElement } from 'react';
import stringWidth from 'string-width';
import { describe, expect, it, vi } from 'vitest';
import { ToolLine } from '../src/ui/components';

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
const render = (props: Record<string, unknown>, columns: number) =>
  plain(renderToString(createElement(ToolLine, props as never), { columns }));

const longCurl = `curl -sSL https://example.com/a/very/long/path/${'segment-'.repeat(20)}end`;

describe('a tool line wider than the terminal', () => {
  // The dot and the verb are flex children that shrank with the label: a 2-column dot got 1 column and wrapped.
  it('keeps the dot, the verb and a space before the label on one line', () => {
    const out = render({ name: 'run_command', label: 'cd sign_in && npm install', risk: 'exec' }, 30);
    const lines = out.split('\n');
    expect(lines[0].startsWith('● Run cd')).toBe(true);
    expect(lines.slice(0, -1).every((l) => l.trim() !== '')).toBe(true);
    expect(lines.at(-1)).toBe('');
  });

  it('cuts a long label to one line with an ellipsis, and keeps the result under it', () => {
    const out = render(
      { name: 'run_command', label: longCurl, risk: 'exec', result: { output: 'x', summary: 'exit 0' } },
      40,
    );
    const lines = out.split('\n');
    expect(lines[0].startsWith('● Run curl')).toBe(true);
    expect(lines[0]).toContain('…');
    expect(stringWidth(lines[0])).toBeLessThanOrEqual(40);
    expect(lines[1].startsWith('  ⎿')).toBe(true);
  });

  it('cuts a long label to one line when there is no result yet', () => {
    const out = render({ name: 'run_command', label: longCurl, risk: 'exec' }, 40);
    const lines = out.split('\n');
    expect(lines[0].startsWith('● Run curl')).toBe(true);
    expect(lines[0]).toContain('…');
    expect(stringWidth(lines[0])).toBeLessThanOrEqual(40);
  });

  it('keeps the spinner, the verb and the elapsed time of a running tool on one line', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:10Z'));
    try {
      const since = Date.now() - 5000;
      const out = render({ name: 'run_command', label: longCurl, risk: 'exec', running: true, since, frame: 0 }, 30);
      const first = out.split('\n')[0];
      expect(first).toMatch(/^\S Run /);
      expect(first.endsWith('5s')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
