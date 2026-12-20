import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { Session } from '../src/agent/session';
import { replayItems } from '../src/ui/transcript';

const replay = (messages: Message[]) =>
  replayItems({ conversation: Conversation.load({ messages }), tools: [] as Session['tools'] }, 80);

describe('a replayed answer that follows tool rows', () => {
  it('is marked afterTool, so code mode parts it from the compact rows above', () => {
    const items = replay([
      { role: 'user', content: 'fix it', kind: 'typed' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
      },
      { role: 'tool', content: 'text', tool_name: 'read_file' },
      { role: 'assistant', content: 'Done.' },
    ] as Message[]);
    const answers = items.filter((i) => i.kind === 'md');
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ afterTool: true });
  });

  it('is not marked when it follows the owner, or another answer', () => {
    const items = replay([
      { role: 'user', content: 'hi', kind: 'typed' },
      { role: 'assistant', content: 'Hello.' },
    ] as Message[]);
    expect(items.find((i) => i.kind === 'md')).not.toHaveProperty('afterTool');
  });
});
