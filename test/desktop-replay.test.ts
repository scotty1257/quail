import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import type { Block, Frame } from '../src/interaction/blocks';
import { reduce, replay } from '../src/interaction/reduce';
import { type ReplayBody, replayFrames } from '../src/interaction/replay';
import type { ToolDef } from '../src/tools/registry';

const HARNESS = '[automatic check] failed\nmore';

const conversation = [
  { role: 'user', content: '<context>\nnow\n</context>\n\nfix the bug' },
  {
    role: 'assistant',
    content: 'Looking.',
    tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.ts', old_string: 'x', new_string: 'y' } } }],
  },
  { role: 'tool', content: 'edited' },
  { role: 'user', content: HARNESS },
  { role: 'user', content: 'thanks' },
  { role: 'assistant', content: 'Done.' },
] as Message[];

/** Turns replay bodies into the frames the reducer folds, numbered in order. */
function framesOf(items: ReplayBody[]): Frame[] {
  return items.map((item, i) => ({ seq: i + 1, ...item.body }) as Frame);
}

describe('replayFrames', () => {
  it('turns a stored conversation into controller lines and events, in order', () => {
    const items = replayFrames(conversation, []);
    const kinds = items.map((item) => ('controller' in item.body ? item.body.controller.kind : item.body.event.type));
    expect(kinds).toEqual([
      'turn.started',
      'text',
      'tool_start',
      'tool_end',
      'notice',
      'turn.ended',
      'turn.started',
      'text',
      'turn.ended',
    ]);
    const end = items[3]?.body;
    if (!end || !('event' in end) || end.event.type !== 'tool_end') throw new Error('expected a tool_end');
    expect(end.event).toMatchObject({ id: 'saved-1-0-1', name: 'edit_file', result: { summary: 'earlier' } });
  });

  it('folds into the same blocks the live transcript draws', () => {
    const state = replay(framesOf(replayFrames(conversation, [])));
    const blocks: Block[] = state.blocks;
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'assistant', 'tool', 'notice', 'user', 'assistant']);
    expect(blocks[0]).toMatchObject({ kind: 'user', text: 'fix the bug' });
    expect(blocks[1]).toMatchObject({ kind: 'assistant', text: 'Looking.' });
    expect(blocks[2]).toMatchObject({ kind: 'tool', name: 'edit_file', state: 'done' });
    expect(blocks[4]).toMatchObject({ kind: 'user', text: 'thanks' });
  });

  it('gives no items for an empty conversation', () => {
    expect(replayFrames([], [])).toEqual([]);
  });

  it("carries each stored message's time, and none for a message saved without one", () => {
    const timed = [
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'Old answer.' },
      { role: 'user', content: 'new question', at: 1000 },
      { role: 'assistant', content: 'Looking.', tool_calls: [{ function: { name: 'now', arguments: {} } }], at: 2000 },
      { role: 'tool', content: 'noon' },
      { role: 'assistant', content: 'New answer.', at: 3000 },
    ] as Message[];
    const items = replayFrames(timed, []);
    const times = items.map((item) => [
      'controller' in item.body ? item.body.controller.kind : item.body.event.type,
      item.at,
    ]);
    expect(times).toEqual([
      ['turn.started', undefined],
      ['text', undefined],
      ['turn.ended', undefined],
      ['turn.started', 1000],
      ['text', 2000],
      ['tool_start', undefined],
      ['tool_end', undefined],
      ['text', 3000],
      ['turn.ended', undefined],
    ]);
    const frames = items.map(
      (item, i) => ({ seq: i + 1, ...(item.at === undefined ? {} : { at: item.at }), ...item.body }) as Frame,
    );
    const blocks = replay(frames).blocks.filter((b) => b.kind === 'user' || b.kind === 'assistant');
    expect(blocks.map((b) => [b.text, b.at])).toEqual([
      ['old question', undefined],
      ['Old answer.', undefined],
      ['new question', 1000],
      ['Looking.', 2000],
      ['New answer.', 3000],
    ]);
  });

  it('keeps the reducer applying frames in sequence', () => {
    const frames = framesOf(replayFrames(conversation, []));
    const last = frames.reduce(reduce, replay([]));
    expect(last.lastSeq).toBe(frames.length);
    expect(last.gapDetected).toBe(false);
  });

  it('uses the tool a call_tool wrapper runs, with its risk', () => {
    const readTool = { name: 'read_file', risk: 'safe', label: (a: { path: string }) => a.path } as unknown as ToolDef;
    const messages = [
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'call_tool', arguments: { name: 'read_file', arguments: { path: 'b.ts' } } } },
        ],
      },
    ] as Message[];
    const tool = replayFrames(messages, [readTool]).find(
      (i) => 'event' in i.body && i.body.event.type === 'tool_start',
    );
    expect(tool?.body).toEqual({
      event: { type: 'tool_start', id: 'saved-1-0-1', name: 'read_file', label: 'b.ts', risk: 'safe' },
    });
  });
});
