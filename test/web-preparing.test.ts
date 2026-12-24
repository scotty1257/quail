import { afterEach, describe, expect, it } from 'vitest';
import type { EventFrame } from '../web/src/connection';
import { forgetSentImages, imagesShown, rememberSent } from '../web/src/sent';
import { applyFrame, type ConversationState, emptyConversation, shownBlocks } from '../web/src/store';

/*
 * A command that takes a moment to write its message stands in the conversation from the start: its line is the newest
 * message until its turn begins, which shows what it wrote.
 */

/** Folds the bodies as frames of a conversation the page has caught up with, a second apart. */
function fold(bodies: object[], from: ConversationState = { ...emptyConversation(), caughtUp: true }) {
  return bodies.reduce<ConversationState>((s, body) => {
    const seq = s.lastSeq + 1;
    return applyFrame(s, { kind: 'event', sessionId: 's1', seq, at: seq * 1000, ...body } as EventFrame, seq * 1000);
  }, from);
}
const status = (o: { busy?: boolean; command?: string } = {}) => ({
  controller: { kind: 'status.changed', mode: 'chat', model: 'm', auto: false, planMode: false, ...o },
});
const started = (turnId: string, input: string, line?: string) => ({
  turnId,
  controller: { kind: 'turn.started', turnId, input, line },
});
const ended = (turnId: string) => ({ turnId, controller: { kind: 'turn.ended', turnId, outcome: 'done' } });
const answer = (turnId: string, text: string) => ({
  turnId,
  event: { type: 'assistant', message: { role: 'assistant', content: text }, stats: {} },
});
const before = [started('t1', 'hello'), answer('t1', 'Hi.'), ended('t1')];
const words = (s: ConversationState) => shownBlocks(s).map((b) => ('text' in b ? b.text : b.kind));

afterEach(() => forgetSentImages('s1'));

describe('a command being prepared', () => {
  it('stands under the conversation as it was typed, until its message is sent', () => {
    const preparing = fold([...before, status({ busy: true, command: '/slow one' })]);
    expect(words(preparing)).toEqual(['hello', 'Hi.', '/slow one']);
    expect(shownBlocks(preparing).at(-1)).toMatchObject({ kind: 'user', at: 4000 });
    // What says nothing of being busy leaves it, and it is the same list until something changes.
    const later = fold([status()], preparing);
    expect(words(later)).toEqual(['hello', 'Hi.', '/slow one']);
    expect(shownBlocks(later)).toBe(shownBlocks(later));
    const sent = fold([started('t2', 'Look at this.', '/slow one')], later);
    expect(words(sent)).toEqual(['hello', 'Hi.', 'Look at this.']);
    expect(shownBlocks(sent)).toBe(sent.transcript.blocks);
  });

  it('goes when it was stopped or failed, and the next one stands in its place', () => {
    const stopped = fold([...before, status({ busy: true, command: '/slow one' }), status({ busy: false })]);
    expect(words(stopped)).toEqual(['hello', 'Hi.']);
    expect(words(fold([status({ busy: true, command: '/slow two' })], stopped))).toEqual(['hello', 'Hi.', '/slow two']);
    // Another command that holds the conversation has no message of its own.
    expect(words(fold([status({ busy: true })], stopped))).toEqual(['hello', 'Hi.']);
  });

  it('shows quail at work under it at once, on the word its turn goes on with', () => {
    const line = (s: ConversationState) => ('busyLine' in s.phase ? s.phase.busyLine : undefined);
    const preparing = fold([...before, status({ busy: true, command: '/slow one' })]);
    expect(line(preparing)).toMatchObject({ held: false });
    expect(line(fold([started('t2', 'Look at this.', '/slow one')], preparing))).toEqual(line(preparing));
  });

  it('shows the pictures it was sent with, and so does its message', () => {
    const handle = rememberSent('s1', '/slow one', ['PNG']);
    const preparing = fold([...before, status({ busy: true, command: '/slow one' })]);
    const id = shownBlocks(preparing).at(-1)?.id ?? '';
    expect(imagesShown('s1', preparing.transcript.blocks, shownBlocks(preparing)).get(id)).toEqual(['PNG']);
    const sent = fold([started('t2', 'Look at this.', '/slow one')], preparing);
    handle.answered({ ran: true, turn: true, turnId: 't2' });
    const shown = imagesShown('s1', sent.transcript.blocks, shownBlocks(sent));
    expect([...shown.values()]).toEqual([['PNG']]);
    expect(shown.has(id)).toBe(false);
  });
});
