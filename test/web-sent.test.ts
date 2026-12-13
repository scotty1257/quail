import { describe, expect, it } from 'vitest';
import type { Connection, EventFrame } from '../web/src/connection';
import {
  answerSend,
  EMPTY_SENT,
  forgetSend,
  MAX_KEPT_CHARS,
  MAX_KEPT_MESSAGES,
  recalledSent,
  recallSend,
  rememberSend,
  rememberSent,
  resetSent,
  type SentState,
  sentImages,
  settleSent,
} from '../web/src/sent';
import { Conversations } from '../web/src/store';

const user = (id: string, text: string, turnId = id) => ({ id, kind: 'user' as const, text, turnId });
let next = 0;
const send = (text: string, images: string[]) => ({ id: ++next, text, images });
/** A send the engine started at once, as its `turn.submit` reply said. */
const started = (state: SentState, text: string, images: string[], turnId: string) => {
  const s = send(text, images);
  return answerSend(rememberSend(state, s), s.id, { turnId });
};
/** A send the engine queued behind the running turn. */
const queued = (state: SentState, text: string, images: string[]) => {
  const s = send(text, images);
  return answerSend(rememberSend(state, s), s.id, { queued: true });
};

describe('the images a page remembers sending', () => {
  it('shows them under the message of the turn the engine started for them', () => {
    let state = settleSent(EMPTY_SENT, [user('t1:1', 'hello', 't1')]);
    state = started(state, 'what is this?', ['AAA', 'BBB'], 't2');
    expect(state.byBlock).toEqual({});
    state = settleSent(state, [user('t1:1', 'hello', 't1'), user('t2:5', 'what is this?', 't2')]);
    expect(state.byBlock).toEqual({ 't2:5': ['AAA', 'BBB'] });
    expect(state.pending).toEqual([]);
  });

  it('goes by the turn, not the words: a queued message with the same words does not take them', () => {
    // The first message was queued with the original; the engine started the second at once with the edited one.
    let state = queued(EMPTY_SENT, 'look at this', ['ORIGINAL']);
    state = started(state, 'look at this', ['EDITED'], 't2');
    state = settleSent(state, [user('t2:3', 'look at this', 't2')]);
    expect(state.byBlock).toEqual({ 't2:3': ['EDITED'] });
  });

  it('waits for the reply before deciding a message has no images, so a reply after the message still binds', () => {
    const s = send('look', ['AAA']);
    let state = rememberSend(EMPTY_SENT, s);
    state = settleSent(state, [user('t1:2', 'look', 't1')]);
    expect(state.byBlock).toEqual({});
    expect(state.seen.has('t1:2')).toBe(false);
    state = settleSent(answerSend(state, s.id, { turnId: 't1' }), [user('t1:2', 'look', 't1')]);
    expect(state.byBlock).toEqual({ 't1:2': ['AAA'] });
  });

  it('matches queued messages by their words, in the order they were sent, never an earlier message', () => {
    let state = settleSent(EMPTY_SENT, [user('a', 'same')]);
    state = queued(state, 'same', ['ONE']);
    state = queued(state, 'same', ['TWO']);
    state = settleSent(state, [user('a', 'same')]);
    expect(state.byBlock).toEqual({});
    state = settleSent(state, [user('a', 'same'), user('b', 'same')]);
    state = settleSent(state, [user('a', 'same'), user('b', 'same'), user('c', 'same')]);
    expect(state.byBlock).toEqual({ b: ['ONE'], c: ['TWO'] });
  });

  it('drops a queued send recalled to the composer, so its images do not land on the next message', () => {
    let state = queued(EMPTY_SENT, 'look at this', ['ORIGINAL']);
    state = recallSend(state, 'look at this', ['ORIGINAL']);
    expect(state.pending).toEqual([]);
    // The owner edits the image and sends it again, queued once more.
    state = queued(state, 'look at this', ['EDITED']);
    state = settleSent(state, [user('t3:1', 'look at this', 't3')]);
    expect(state.byBlock).toEqual({ 't3:1': ['EDITED'] });
  });

  it('recalls only the newest queued send with those words and images', () => {
    let state = queued(EMPTY_SENT, 'a', ['ONE']);
    state = queued(state, 'a', ['TWO']);
    state = recallSend(state, 'a', ['TWO']);
    expect(state.pending.map((s) => s.images)).toEqual([['ONE']]);
    expect(recallSend(state, 'a', ['OTHER'])).toBe(state);
  });

  it('forgets a send that failed, so its images do not land on a later message', () => {
    const s = send('hi', ['AAA']);
    const state = settleSent(forgetSend(rememberSend(EMPTY_SENT, s), s.id), [user('a', 'hi')]);
    expect(state.byBlock).toEqual({});
    expect(state.pending).toEqual([]);
    // Nothing is waiting for a reply any more, so the message is looked at now and never matched again.
    expect(state.seen.has('a')).toBe(true);
  });

  it('returns the same state when nothing changed, so a render can call it freely', () => {
    const state = settleSent(EMPTY_SENT, [user('a', 'hello')]);
    expect(settleSent(state, [user('a', 'hello')])).toBe(state);
  });

  it('keeps only the newest unmatched sends, so a message that never shows cannot pile up images', () => {
    let state = EMPTY_SENT;
    for (let i = 0; i < 40; i += 1) state = queued(state, `m${i}`, ['X']);
    expect(state.pending.length).toBeLessThanOrEqual(16);
    expect(state.pending.at(-1)?.text).toBe('m39');
  });
});

describe('how much the page keeps', () => {
  const settled = (count: number, chars: number) => {
    let state = EMPTY_SENT;
    const blocks = [];
    for (let i = 0; i < count; i += 1) {
      state = started(state, `m${i}`, [String(i % 10).repeat(chars)], `t${i}`);
      blocks.push(user(`t${i}:1`, `m${i}`, `t${i}`));
      state = settleSent(state, blocks);
    }
    return state;
  };
  const chars = (state: SentState) =>
    Object.values(state.byBlock)
      .flat()
      .reduce((sum, image) => sum + image.length, 0);

  it('keeps the images of a bounded number of messages, dropping the oldest first', () => {
    const state = settled(MAX_KEPT_MESSAGES + 10, 10);
    expect(Object.keys(state.byBlock)).toHaveLength(MAX_KEPT_MESSAGES);
    expect(Object.keys(state.byBlock)[0]).toBe('t10:1');
    expect(Object.keys(state.byBlock).at(-1)).toBe(`t${MAX_KEPT_MESSAGES + 9}:1`);
  });

  it('keeps a bounded number of bytes: twenty 500 KB images do not all stay', () => {
    const state = settled(20, 500_000 * (4 / 3));
    expect(chars(state)).toBeLessThanOrEqual(MAX_KEPT_CHARS);
    expect(Object.keys(state.byBlock)).toContain('t19:1');
    expect(Object.keys(state.byBlock)).not.toContain('t0:1');
  });

  it('lets the images under messages go when the transcript is rebuilt, and keeps a send still waiting for its reply', () => {
    let state = settled(3, 10);
    const waiting = send('later', ['W']);
    state = rememberSend(state, waiting);
    state = resetSent(state);
    expect(state.byBlock).toEqual({});
    expect(state.seen.size).toBe(0);
    expect(state.pending.map((s) => s.text)).toEqual(['later']);
    // Its reply still binds it to its turn.
    state = settleSent(answerSend(state, waiting.id, { turnId: 't9' }), [user('t9:1', 'later', 't9')]);
    expect(state.byBlock).toEqual({ 't9:1': ['W'] });
  });

  it('never shows a queued image under an earlier message with the same words after the transcript is rebuilt', () => {
    // "see this" with image 1 started a turn; "see this" with image 2 waits in the queue; then the transcript is
    // rebuilt, and the old message comes back as a block not looked at yet.
    let state = started(EMPTY_SENT, 'see this', ['IMAGE 1'], 't1');
    state = settleSent(state, [user('t1:1', 'see this', 't1')]);
    expect(state.byBlock).toEqual({ 't1:1': ['IMAGE 1'] });
    state = queued(state, 'see this', ['IMAGE 2']);
    state = settleSent(resetSent(state), [user('t1:1', 'see this', 't1')]);
    expect(state.byBlock['t1:1'] ?? []).not.toContain('IMAGE 2');
    expect(Object.values(state.byBlock).flat()).not.toContain('IMAGE 2');
  });

  it('drops sends bound to a turn when the transcript is rebuilt: the saved conversation has no images', () => {
    let state = started(EMPTY_SENT, 'look', ['BOUND'], 't4');
    state = resetSent(state);
    expect(state.pending).toEqual([]);
    expect(settleSent(state, [user('t4:1', 'look', 't4')]).byBlock).toEqual({});
  });
});

describe("a conversation's sent images, as the page keeps them", () => {
  /** A connection that hands event frames to the store as the hub would. */
  const hub = () => {
    let deliver: (f: EventFrame) => void = () => {};
    const connection = {
      onEvent: (fn: (f: EventFrame) => void) => {
        deliver = fn;
      },
      follow: () => {},
      request: async () => ({}),
    } as unknown as Connection;
    new Conversations(connection);
    let seq = 0;
    return (sessionId: string, controller: Record<string, unknown>) =>
      deliver({ kind: 'event', sessionId, seq: ++seq, controller } as unknown as EventFrame);
  };

  it('binds the send to its turn and shows the images under that message', () => {
    const sent = rememberSent('s-bind', 'look', ['AAA']);
    sent.answered({ turnId: 't4' });
    expect(sentImages('s-bind', [user('t4:9', 'look', 't4')]).get('t4:9')).toEqual(['AAA']);
  });

  it('drops a recalled send, so the message sent after it shows its own images', () => {
    rememberSent('s-recall', 'look', ['ORIGINAL']).answered({ queued: true });
    recalledSent('s-recall', 'look', ['ORIGINAL']);
    rememberSent('s-recall', 'look', ['EDITED']).answered({ turnId: 't2' });
    expect(sentImages('s-recall', [user('t2:1', 'look', 't2')]).get('t2:1')).toEqual(['EDITED']);
  });

  it('lets them go when attaching again finds the conversation rebuilt', async () => {
    const connection = {
      onEvent: () => {},
      follow: () => {},
      request: async () => ({ reset: true }),
    } as unknown as Connection;
    const conversations = new Conversations(connection);
    rememberSent('s-attach', 'look', ['AAA']).answered({ turnId: 't1' });
    expect(sentImages('s-attach', [user('t1:1', 'look', 't1')]).size).toBe(1);
    await conversations.attach('s-attach');
    expect(conversations.resets('s-attach')).toBe(1);
    expect(sentImages('s-attach', [user('t1:1', 'look', 't1')]).size).toBe(0);
  });

  it('lets them go when the transcript is reset or the conversation closes', () => {
    const emit = hub();
    rememberSent('s-reset', 'look', ['AAA']).answered({ turnId: 't1' });
    expect(sentImages('s-reset', [user('t1:1', 'look', 't1')]).size).toBe(1);
    emit('s-reset', { kind: 'transcript.reset' });
    expect(sentImages('s-reset', [user('t1:1', 'look', 't1')]).size).toBe(0);

    rememberSent('s-close', 'look', ['AAA']).answered({ turnId: 't1' });
    expect(sentImages('s-close', [user('t1:1', 'look', 't1')]).size).toBe(1);
    emit('s-close', { kind: 'session.closed', sessionId: 's-close', outcome: 'closed' });
    // A conversation opened again starts with nothing remembered: its replayed message shows without images.
    expect(sentImages('s-close', [user('t1:1', 'look', 't1')]).size).toBe(0);
  });
});
