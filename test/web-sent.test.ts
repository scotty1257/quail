import { describe, expect, it } from 'vitest';
import { isReplayedTurn } from '../src/interaction/blocks';
import { replayFrames } from '../src/interaction/replay';
import type { Connection, EventFrame } from '../web/src/connection';
import {
  answerResend,
  answerSend,
  EMPTY_SENT,
  expectResend,
  forgetResend,
  forgetSend,
  MAX_KEPT_CHARS,
  MAX_KEPT_MESSAGES,
  recalledSent,
  recallSend,
  rememberSend,
  rememberSent,
  resendingSent,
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

  it('finds a queued command by the line it was typed as, since its message says what the command wrote', () => {
    const wrote = 'Describe what you see.';
    let state = queued(EMPTY_SENT, '/describe', ['PICTURE']);
    state = queued(state, wrote, ['TYPED']);
    state = settleSent(state, [{ ...user('a', wrote), line: '/describe' }]);
    expect(state.byBlock).toEqual({ a: ['PICTURE'] });
    state = settleSent(state, [{ ...user('a', wrote), line: '/describe' }, user('b', wrote)]);
    expect(state.byBlock).toEqual({ a: ['PICTURE'], b: ['TYPED'] });
  });

  it('never gives a command’s message the images of a message typed with the words the command wrote', () => {
    const state = queued(EMPTY_SENT, 'Describe what you see.', ['TYPED']);
    const seen = settleSent(state, [{ ...user('a', 'Describe what you see.'), line: '/describe' }]);
    expect(seen.byBlock).toEqual({});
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

  it('drops a command taken back while it was still being written, which is answered only after that', () => {
    const slow = send('/describe it', ['ORIGINAL']);
    let state = recallSend(rememberSend(EMPTY_SENT, slow), '/describe it', ['ORIGINAL']);
    state = answerSend(state, slow.id, { ran: true, turn: true });
    expect(state.pending).toEqual([]);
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

  it('lets the images under messages go when the transcript is rebuilt, and keeps a send awaiting its reply', () => {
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
      onState: () => () => {},
      onSaved: () => () => {},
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
      onState: () => {},
      onSaved: () => () => {},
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

/** A message of a live turn, once the turn ended and gave it its number. */
const numbered = (turnId: string, seq: number, text: string, turn?: number) => ({
  id: `${turnId}:${seq}`,
  kind: 'user' as const,
  text,
  turnId,
  ...(turn === undefined ? {} : { turn }),
});
/** A message the engine replayed after a reset: its turn is `saved-n`, its number arrives with the turn's end. */
const replayed = (n: number, seq: number, text: string, turn?: number) => numbered(`saved-${n}`, seq, text, turn);

/** Three messages this page sent, each with its image, settled with their numbers as their turns ended. */
const threeSent = () => {
  let state = EMPTY_SENT;
  const blocks = [];
  for (const [i, text] of ['first', 'second', 'third'].entries()) {
    state = started(state, text, [`IMAGE ${i + 1}`], `t${i + 1}`);
    blocks.push(numbered(`t${i + 1}`, i * 10, text));
    state = settleSent(state, blocks);
    // turn.ended gives the message its number.
    blocks[i] = numbered(`t${i + 1}`, i * 10, text, i + 1);
    state = settleSent(state, blocks);
  }
  return state;
};
const shown = (state: SentState) => Object.values(state.byBlock).flat();

describe('the images under messages a revise leaves alone', () => {
  it('tells a replayed message from a live one by its turn, as the engine names them', () => {
    const turns = replayFrames(
      [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
      ],
      [],
    ).flatMap((f) => (f.turnId === undefined ? [] : [f.turnId]));
    expect(turns.length).toBeGreaterThan(0);
    expect(turns.every(isReplayedTurn)).toBe(true);
    // The host names a live turn t1, t2, …
    expect(isReplayedTurn('t1')).toBe(false);
  });

  it('keeps message 1’s image when message 2 of 3 is edited, and gives the edited message the image the engine kept', () => {
    let state = threeSent();
    state = expectResend(state, { id: 1, turn: 2, text: '  second, edited ' });
    state = answerResend(resetSent(state), 1);
    expect(state.byBlock).toEqual({});
    // The replay draws message 1 again, then the engine sends the edited message as a new turn.
    state = settleSent(state, [replayed(1, 20, 'first')]);
    state = settleSent(state, [replayed(1, 20, 'first', 1)]);
    state = settleSent(state, [replayed(1, 20, 'first', 1), numbered('t4', 25, 'second, edited')]);
    expect(state.byBlock).toEqual({ 'saved-1:20': ['IMAGE 1'], 't4:25': ['IMAGE 2'] });
    expect(shown(state)).not.toContain('IMAGE 3');
  });

  it('keeps message 1’s image when message 2 is deleted, and a later message with 2’s words and number takes none', () => {
    let state = resetSent(threeSent());
    state = settleSent(state, [replayed(1, 20, 'first', 1)]);
    expect(state.byBlock).toEqual({ 'saved-1:20': ['IMAGE 1'] });
    // Another tab sends a message with the deleted one's words; it becomes message 2.
    const blocks = [replayed(1, 20, 'first', 1), numbered('t4', 25, 'second')];
    state = settleSent(state, blocks);
    state = settleSent(state, [blocks[0], numbered('t4', 25, 'second', 2)]);
    expect(state.byBlock).toEqual({ 'saved-1:20': ['IMAGE 1'] });
  });

  it('keeps the earlier images when the last message is retried, which is sent again with its own image', () => {
    let state = threeSent();
    state = expectResend(state, { id: 2, turn: 3 });
    state = answerResend(resetSent(state), 2);
    state = settleSent(state, [replayed(1, 20, 'first', 1), replayed(2, 22, 'second', 2), numbered('t4', 30, 'third')]);
    expect(state.byBlock).toEqual({
      'saved-1:20': ['IMAGE 1'],
      'saved-2:22': ['IMAGE 2'],
      't4:30': ['IMAGE 3'],
    });
  });

  it('waits for a replayed message’s number before matching it, and never matches a message with other words', () => {
    let state = resetSent(threeSent());
    state = settleSent(state, [replayed(1, 20, 'first'), replayed(2, 22, 'second, changed elsewhere')]);
    expect(state.byBlock).toEqual({});
    expect(state.seen.size).toBe(0);
    state = settleSent(state, [replayed(1, 20, 'first', 1), replayed(2, 22, 'second, changed elsewhere', 2)]);
    expect(state.byBlock).toEqual({ 'saved-1:20': ['IMAGE 1'] });
  });

  it('keeps the images of the messages /compact leaves whole, and the summarised one’s goes', () => {
    let state = resetSent(threeSent());
    state = settleSent(state, [replayed(1, 20, 'second', 2), replayed(2, 22, 'third', 3)]);
    expect(state.byBlock).toEqual({ 'saved-1:20': ['IMAGE 2'], 'saved-2:22': ['IMAGE 3'] });
    expect(state.carried.map((c) => c.turn)).toEqual([1]);
    // The first message after the replay ends it: nothing carried waits any longer.
    state = settleSent(state, [replayed(1, 20, 'second', 2), replayed(2, 22, 'third', 3), numbered('t4', 30, 'first')]);
    expect(state.carried).toEqual([]);
    expect(state.byBlock['t4:30']).toBeUndefined();
  });

  it('gives a replayed message the images of its own number, not of another message with the same words', () => {
    let state = started(EMPTY_SENT, 'look', ['FIRST LOOK'], 't1');
    state = settleSent(state, [numbered('t1', 1, 'look', 1)]);
    state = started(state, 'look', ['SECOND LOOK'], 't2');
    state = settleSent(state, [numbered('t1', 1, 'look', 1), numbered('t2', 5, 'look', 2)]);
    // /compact summarised message 1 away: the replay draws message 2 alone.
    state = settleSent(resetSent(state), [replayed(1, 20, 'look', 2)]);
    expect(state.byBlock).toEqual({ 'saved-1:20': ['SECOND LOOK'] });
  });

  it('keeps them across a second reset, as a reconnect makes, and they show under the same messages again', () => {
    let state = resetSent(threeSent());
    state = settleSent(state, [replayed(1, 20, 'first', 1), replayed(2, 22, 'second', 2), replayed(3, 24, 'third', 3)]);
    state = resetSent(state);
    state = settleSent(state, [replayed(1, 40, 'first', 1), replayed(2, 42, 'second', 2), replayed(3, 44, 'third', 3)]);
    expect(state.byBlock).toEqual({
      'saved-1:40': ['IMAGE 1'],
      'saved-2:42': ['IMAGE 2'],
      'saved-3:44': ['IMAGE 3'],
    });
  });

  it('shows nothing under a new conversation’s message after /clear, though it has an old one’s number and words', () => {
    // /clear resets the transcript and replays nothing; the next message is the new conversation's first.
    let state = resetSent(threeSent());
    state = settleSent(state, [numbered('t4', 30, 'first')]);
    state = settleSent(state, [numbered('t4', 30, 'first', 1)]);
    // A reconnect later replays the new conversation: its message 1 says "first" too.
    state = settleSent(resetSent(state), [replayed(1, 40, 'first', 1)]);
    expect(shown(state)).toEqual([]);
  });

  it('gives the edited message nothing when the page never knew its images, rather than another message’s', () => {
    let state = settleSent(EMPTY_SENT, [numbered('t1', 1, 'first', 1)]);
    state = started(state, 'second', ['MINE'], 't2');
    state = settleSent(state, [numbered('t1', 1, 'first', 1), numbered('t2', 5, 'second', 2)]);
    // Message 1 came from another tab: its images are unknown here.
    expect(expectResend(state, { id: 3, turn: 1, text: 'first, edited' })).toBe(state);
    state = settleSent(resetSent(state), [numbered('t3', 9, 'first, edited')]);
    expect(shown(state)).toEqual([]);
  });

  it('drops the edit’s images when the engine refused it, so a later message with its words takes none', () => {
    let state = expectResend(threeSent(), { id: 4, turn: 2, text: 'again' });
    state = forgetResend(state, 4);
    expect(state.resend).toBeUndefined();
    state = settleSent(resetSent(state), [replayed(1, 20, 'first', 1), numbered('t4', 30, 'again')]);
    expect(state.byBlock['t4:30']).toBeUndefined();
  });

  it('drops an edit’s images when a second reset comes before the message it sends again', () => {
    let state = resetSent(expectResend(threeSent(), { id: 7, turn: 2, text: 'edited' }));
    state = answerResend(resetSent(state), 7);
    expect(state.resend).toBeUndefined();
    state = settleSent(state, [replayed(1, 20, 'first', 1), numbered('t4', 30, 'edited')]);
    expect(state.byBlock['t4:30']).toBeUndefined();
  });

  it('gives an edit’s images only to the first message after the reset that its words name', () => {
    let state = answerResend(resetSent(expectResend(threeSent(), { id: 5, turn: 2, text: 'edited' })), 5);
    state = settleSent(state, [replayed(1, 20, 'first', 1), numbered('t4', 30, 'something else')]);
    state = settleSent(state, [
      replayed(1, 20, 'first', 1),
      numbered('t4', 30, 'something else'),
      numbered('t5', 40, 'edited'),
    ]);
    expect(state.byBlock).toEqual({ 'saved-1:20': ['IMAGE 1'] });
  });

  it('keeps each tab to the images it sent: the editing tab shows them, the other tab shows none it did not send', () => {
    // Tab A sent messages 1 and 2 with images; tab B, watching, sent none of them.
    let tabA = threeSent();
    let tabB = settleSent(EMPTY_SENT, [numbered('t1', 0, 'first', 1), numbered('t2', 10, 'second', 2)]);
    tabA = answerResend(resetSent(expectResend(tabA, { id: 6, turn: 2, text: 'second, edited' })), 6);
    tabB = resetSent(tabB);
    const after = [replayed(1, 20, 'first', 1), numbered('t4', 25, 'second, edited')];
    tabA = settleSent(tabA, after);
    tabB = settleSent(tabB, after);
    expect(tabA.byBlock).toEqual({ 'saved-1:20': ['IMAGE 1'], 't4:25': ['IMAGE 2'] });
    expect(tabB.byBlock).toEqual({});
  });

  it('holds a retry’s images until the engine answers, and gives them to the message it sent again then', () => {
    let state = resetSent(expectResend(threeSent(), { id: 10, turn: 3 }));
    // The engine starts the message it sends again before it answers the retry.
    const blocks = [replayed(1, 20, 'first', 1), replayed(2, 22, 'second', 2), numbered('t4', 30, 'third')];
    state = settleSent(state, blocks);
    expect(state.byBlock['t4:30']).toBeUndefined();
    state = settleSent(answerResend(state, 10), blocks);
    expect(state.byBlock['t4:30']).toEqual(['IMAGE 3']);
  });

  it('shows none of a refused retry’s images under the message another device sent after its own reset', () => {
    // The page asks to retry message 3. Before the request lands, another device deletes message 3 (a reset this page
    // hears) and sends the same words with its own image; the engine is busy with it and refuses the retry.
    let state = resetSent(expectResend(threeSent(), { id: 11, turn: 3 }));
    const blocks = [replayed(1, 20, 'first', 1), replayed(2, 22, 'second', 2), numbered('t5', 30, 'third')];
    state = settleSent(state, blocks);
    expect(state.byBlock['t5:30']).toBeUndefined();
    state = settleSent(forgetResend(state, 11), blocks);
    expect(state.byBlock['t5:30']).toBeUndefined();
    expect(shown(state)).not.toContain('IMAGE 3');
  });

  it('drops a retry’s images when the engine answers before the page heard the reset it makes', () => {
    // The revise's reset comes before its reply on the same socket: without it, which message is the retry's is unknown.
    const state = answerResend(expectResend(threeSent(), { id: 12, turn: 3 }), 12);
    expect(state.resend).toBeUndefined();
  });

  it('carries nothing over a reset the page did not hear in order, and drops the edit it asked for', () => {
    const state = resetSent(expectResend(threeSent(), { id: 8, turn: 2, text: 'edited' }), 'missed');
    expect(state.carried).toEqual([]);
    expect(state.resend).toBeUndefined();
    const after = settleSent(state, [
      replayed(1, 20, 'first', 1),
      replayed(2, 22, 'second', 2),
      numbered('t4', 30, 'edited'),
    ]);
    expect(after.byBlock).toEqual({});
  });

  it('carries no more than it kept, so a reset cannot grow what the page holds', () => {
    let state = EMPTY_SENT;
    const blocks = [];
    for (let i = 0; i < MAX_KEPT_MESSAGES + 6; i += 1) {
      state = started(state, `m${i}`, ['X'], `t${i}`);
      blocks.push(numbered(`t${i}`, 1, `m${i}`, i + 1));
      state = settleSent(state, blocks);
    }
    // What each message said is kept for the messages whose images are kept, and no more.
    expect(Object.keys(state.said)).toEqual(Object.keys(state.byBlock));
    state = resetSent(state);
    expect(state.carried).toHaveLength(MAX_KEPT_MESSAGES);
  });
});

describe('a revise in the page, end to end', () => {
  const hub = () => {
    let deliver: (f: EventFrame) => void = () => {};
    const connection = {
      onState: () => () => {},
      onSaved: () => () => {},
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

  it('shows message 1’s image after message 2 is edited, and the edited message’s own', () => {
    const emit = hub();
    rememberSent('s-edit', 'first', ['ONE']).answered({ turnId: 't1' });
    rememberSent('s-edit', 'second', ['TWO']).answered({ turnId: 't2' });
    sentImages('s-edit', [numbered('t1', 1, 'first', 1), numbered('t2', 5, 'second', 2)]);
    const edit = resendingSent('s-edit', 2, 'second, edited');
    emit('s-edit', { kind: 'transcript.reset' });
    edit.answered();
    const after = sentImages('s-edit', [replayed(1, 9, 'first', 1), numbered('t3', 12, 'second, edited')]);
    expect(after.get('saved-1:9')).toEqual(['ONE']);
    expect(after.get('t3:12')).toEqual(['TWO']);
    edit.refused();
  });

  it('shows no image under another device’s message when the page’s retry, overtaken by it, is refused', () => {
    const emit = hub();
    rememberSent('s-race', 'one', ['RED']).answered({ turnId: 't1' });
    rememberSent('s-race', 'two', ['GREEN']).answered({ turnId: 't2' });
    rememberSent('s-race', 'three', ['BLUE']).answered({ turnId: 't3' });
    sentImages('s-race', [numbered('t1', 1, 'one', 1), numbered('t2', 5, 'two', 2), numbered('t3', 9, 'three', 3)]);
    const retry = resendingSent('s-race', 3);
    // Another device deletes message 3 and sends "three" with its own image before this page's request lands.
    emit('s-race', { kind: 'transcript.reset' });
    const after = [replayed(1, 1, 'one', 1), replayed(2, 3, 'two', 2), numbered('t5', 9, 'three')];
    expect(sentImages('s-race', after).get('t5:9')).toBeUndefined();
    retry.refused();
    expect(sentImages('s-race', after).get('t5:9')).toBeUndefined();
    expect([...sentImages('s-race', after).values()]).toEqual([['RED'], ['GREEN']]);
  });

  /** A page whose attach reply says the frames it missed are gone: the transcript is rebuilt from the save. */
  const rebuiltOnAttach = () =>
    new Conversations({
      onState: () => {},
      onSaved: () => () => {},
      onEvent: () => {},
      follow: () => {},
      request: async () => ({ reset: true }),
    } as unknown as Connection);

  it('shows no image after a reconnect finds the conversation rebuilt: what it missed may have changed any message', async () => {
    const conversations = rebuiltOnAttach();
    rememberSent('s-reattach', 'first', ['ONE']).answered({ turnId: 't1' });
    sentImages('s-reattach', [numbered('t1', 1, 'first', 1)]);
    await conversations.attach('s-reattach');
    expect(sentImages('s-reattach', [replayed(1, 1, 'first', 1)]).size).toBe(0);
  });

  it('shows no image under a message another device deleted and sent again with the same words while the page was away', async () => {
    const conversations = rebuiltOnAttach();
    for (const [i, [text, image]] of [
      ['one', 'RED'],
      ['two', 'GREEN'],
      ['three', 'BLUE'],
    ].entries()) {
      rememberSent('s-away', text, [image]).answered({ turnId: `t${i + 1}` });
    }
    sentImages('s-away', [numbered('t1', 1, 'one', 1), numbered('t2', 5, 'two', 2), numbered('t3', 9, 'three', 3)]);
    // Away, the page missed another device deleting message 2 and sending "two" again with no image.
    await conversations.attach('s-away');
    const after = sentImages('s-away', [replayed(1, 1, 'one', 1), replayed(2, 3, 'two', 2)]);
    expect(after.get('saved-2:3')).toBeUndefined();
    expect(after.size).toBe(0);
  });

  it('shows no image after a reconnect that follows the page’s own retry and two deletes made elsewhere', async () => {
    const emit = hub();
    const conversations = rebuiltOnAttach();
    rememberSent('s-two', 'one', ['RED']).answered({ turnId: 't1' });
    rememberSent('s-two', 'two', ['GREEN']).answered({ turnId: 't2' });
    rememberSent('s-two', 'three', ['BLUE']).answered({ turnId: 't3' });
    sentImages('s-two', [numbered('t1', 1, 'one', 1), numbered('t2', 5, 'two', 2), numbered('t3', 9, 'three', 3)]);
    // The page retries message 3 and hears it all, in order.
    const retry = resendingSent('s-two', 3);
    emit('s-two', { kind: 'transcript.reset' });
    retry.answered();
    const retried = [replayed(1, 1, 'one', 1), replayed(2, 3, 'two', 2), numbered('t4', 9, 'three', 3)];
    expect([...sentImages('s-two', retried).values()]).toEqual([['RED'], ['GREEN'], ['BLUE']]);
    // Away, it misses another device deleting messages 3 and 2 and sending "two" and "three" again with none.
    await conversations.attach('s-two');
    const after = sentImages('s-two', [replayed(1, 1, 'one', 1), replayed(2, 3, 'two', 2), replayed(3, 5, 'three', 3)]);
    expect(after.size).toBe(0);
  });
});
