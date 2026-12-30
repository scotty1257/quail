import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/events';
import { eventForOutside, forOutside, type StoredMessage } from '../src/agent/request';

describe('what a program outside quail reads of a conversation', () => {
  it('gets no reasoning, row id or row key of a stored message', () => {
    const m = { role: 'tool', content: 'Added.', effect: 7, effectKey: 'k7', ownReasoning: 'gone' } as StoredMessage;
    expect(forOutside(m)).toEqual({ role: 'tool', content: 'Added.' });
  });

  it('leaves a message that has none of them as it is', () => {
    const m = { role: 'user', content: 'hi', kind: 'owner' } as StoredMessage;
    expect(forOutside(m)).toBe(m);
  });

  it('gets no row id or row key on a streamed tool_end, and every other event as it is', () => {
    const end = {
      type: 'tool_end',
      id: 'c1',
      name: 'add_event',
      result: { output: 'Added.', effect: 7, effectKey: 'k7' },
    } as unknown as AgentEvent;
    expect(eventForOutside(end)).toEqual({
      type: 'tool_end',
      id: 'c1',
      name: 'add_event',
      result: { output: 'Added.' },
    });
    const text = { type: 'text', text: 'ok' } as unknown as AgentEvent;
    expect(eventForOutside(text)).toBe(text);
  });
});
