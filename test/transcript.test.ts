import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { type Item, lastToolOutput, replayItems } from '../src/ui/transcript';

const tools = [
  { name: 'read_file', risk: 'safe', label: (a: { path: string }) => a.path },
  {
    name: 'boom',
    risk: 'write',
    label: () => {
      throw new Error('bad args');
    },
  },
] as unknown as Session['tools'];

describe('replayItems', () => {
  it('turns a stored conversation back into transcript items', () => {
    const messages = [
      { role: 'user', content: '<context>\nnow\n</context>\n\nhi there' },
      { role: 'user', content: '[automatic check] failed\nmore' },
      {
        role: 'assistant',
        content: 'Reading it.',
        tool_calls: [
          { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
          { function: { name: 'call_tool', arguments: { name: 'read_file', arguments: { path: 'b.ts' } } } },
          { function: { name: 'boom', arguments: {} } },
          { function: { name: 'gone', arguments: {} } },
        ],
      },
      { role: 'tool', content: 'file body' },
    ] as Session['messages'];
    const items = replayItems({ messages, tools }, 80);
    expect(items.map((i) => i.kind)).toEqual(['user', 'notice', 'md', 'tool', 'tool', 'tool', 'tool']);
    expect(items[0]).toEqual({ kind: 'user', text: 'hi there' });
    expect(items[1]).toEqual({ kind: 'notice', text: '[automatic check] failed', tone: 'info' });
    const toolItems = items.filter((i) => i.kind === 'tool');
    expect(toolItems.map((t) => [t.name, t.label, t.risk])).toEqual([
      ['read_file', 'a.ts', 'safe'],
      ['read_file', 'b.ts', 'safe'],
      ['boom', '', 'write'],
      ['gone', '', 'exec'],
    ]);
    expect(toolItems[0].result).toEqual({ output: '', summary: 'earlier' });
  });
});

const toolItem = (output: string, summary = 'ok'): Item => ({
  id: 1,
  kind: 'tool',
  name: 'run_command',
  label: 'ls\nsecond line',
  risk: 'exec',
  result: { output, summary },
  ms: 5,
});

describe('lastToolOutput', () => {
  it('explains when there is nothing to show', () => {
    expect(lastToolOutput([])).toEqual({ notice: 'No tool output yet' });
    expect(lastToolOutput([toolItem('  \n')])).toEqual({ notice: 'That tool printed nothing' });
    expect(lastToolOutput([toolItem('', 'earlier')])).toEqual({
      notice: 'Output from before this session was resumed is not kept',
    });
  });
  it('shows the newest tool output with a heading and the line count', () => {
    const out = lastToolOutput([toolItem('old'), toolItem('a\nb\n')]);
    expect('rendered' in out && stripVTControlCharacters(out.rendered).split('\n')).toEqual([
      expect.stringMatching(/^▍ .+ ls · 2 lines$/),
      'a',
      'b',
    ]);
  });
  it('stops after 400 lines and counts the rest', () => {
    const many = Array.from({ length: 405 }, (_, i) => `l${i}`).join('\n');
    const out = lastToolOutput([toolItem(many)]);
    const lines = 'rendered' in out ? stripVTControlCharacters(out.rendered).split('\n') : [];
    expect(lines).toHaveLength(402);
    expect(lines.at(-1)).toBe('… 5 more lines');
  });
});
