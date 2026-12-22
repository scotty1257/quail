import type { Message } from 'ollama';
import { describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { Session } from '../src/agent/session';
import type { Frame } from '../src/interaction/blocks';
import { inspectConversation } from '../src/interaction/describe';
import { replay } from '../src/interaction/reduce';
import { replayFrames } from '../src/interaction/replay';
import { shareDocument } from '../src/interaction/share';
import { INTERRUPTED_NOTE, replyShown } from '../src/interaction/strip';
import { replayItems } from '../src/ui/transcript';

/*
 * quail ends a reply the owner stopped with a note for the model. It is no part of the answer: a reopened or shared
 * conversation says "Interrupted" in its place, as the live one did (#323).
 */

const cutOff = (content: string) =>
  [
    { role: 'user', content: 'an essay', kind: 'typed' },
    { role: 'assistant', content },
  ] as Message[];
const shown = (messages: Message[]) =>
  replay(replayFrames(messages, []).map((item, i) => ({ seq: i + 1, ...item.body }) as Frame)).blocks.map((b) =>
    'text' in b ? `${b.kind}: ${b.text}` : b.kind,
  );
const items = (messages: Message[]) =>
  replayItems({ conversation: Conversation.load({ messages }), tools: [] as Session['tools'] }, 80);

describe('a reply the owner stopped', () => {
  it('shows its own words and then that it was interrupted, when the conversation is reopened', () => {
    const messages = cutOff(`Quails are small.\n\n${INTERRUPTED_NOTE}`);
    expect(shown(messages)).toEqual(['user: an essay', 'assistant: Quails are small.', 'notice: Interrupted']);
    expect(items(messages).slice(1)).toMatchObject([
      { kind: 'md', source: 'Quails are small.' },
      { kind: 'notice', text: 'Interrupted', tone: 'warn' },
    ]);
  });

  it('has no empty answer when it was stopped before its first word', () => {
    expect(shown(cutOff(INTERRUPTED_NOTE))).toEqual(['user: an essay', 'notice: Interrupted']);
    expect(items(cutOff(INTERRUPTED_NOTE)).map((i) => i.kind)).toEqual(['user', 'notice']);
  });

  it.each(['markdown', 'html'] as const)('leaves the note out of a shared %s copy', (format) => {
    const copy = shareDocument(cutOff(`Quails are small.\n\n${INTERRUPTED_NOTE}`), { format, title: 'T' });
    expect(copy).toContain('Quails are small.');
    expect(copy).toMatch(/[_>]Interrupted[_<]/);
    expect(copy).not.toContain('stop here unless asked');
  });

  it('is glanced at by its own words', () => {
    expect(inspectConversation(cutOff(`Half.\n\n${INTERRUPTED_NOTE}`)).last?.text).toBe('Half.');
    expect(inspectConversation(cutOff(INTERRUPTED_NOTE)).last?.text).toBe('an essay');
  });

  it('keeps an answer that quotes the note further in as it is', () => {
    const quoted = `quail adds ${INTERRUPTED_NOTE} to such a reply.`;
    expect(replyShown(quoted)).toEqual({ text: quoted, interrupted: false });
  });
});
