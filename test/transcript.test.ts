import { stripVTControlCharacters } from 'node:util';
import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { Session } from '../src/agent/session';
import { declinedResult } from '../src/agent/toolcall';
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
      ...['read_file', 'call_tool', 'boom', 'gone'].map((name) => ({ role: 'tool', content: 'ok', tool_name: name })),
    ] as Message[];
    const items = replayItems({ conversation: Conversation.load({ messages }), tools }, 80);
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

  it('shows a call that never ran (declined, interrupted) as it showed when it happened, and the rest as earlier', () => {
    const messages = [
      { role: 'user', content: 'tidy up' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'read_file', arguments: { path: 'a.ts' } } },
          { function: { name: 'run_command', arguments: { command: 'rm -rf build' } } },
        ],
      },
      { role: 'tool', content: 'file body', tool_name: 'read_file' },
      { role: 'tool', content: declinedResult('run_command', 'not that folder'), tool_name: 'run_command' },
      { role: 'tool', content: 'Interrupted before it ran.', tool_name: 'read_file' },
    ] as Message[];
    messages[1].tool_calls?.push({ function: { name: 'read_file', arguments: { path: 'b.ts' } } });
    const results = replayItems({ conversation: Conversation.load({ messages }), tools }, 80).flatMap((i) =>
      i.kind === 'tool' ? [i.result] : [],
    );
    expect(results).toEqual([
      { output: '', summary: 'earlier' },
      { output: 'declined', isError: true, summary: 'declined' },
      { output: 'Interrupted before it ran.', isError: true, summary: 'interrupted' },
    ]);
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
    for (const summary of ['earlier', 'exit 1 · earlier', 'interrupted · earlier'])
      expect(lastToolOutput([toolItem('', summary)])).toEqual({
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
