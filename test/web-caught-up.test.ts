import { describe, expect, it } from 'vitest';
import type { Connection, EventFrame, Follower } from '../web/src/connection';
import { Conversations } from '../web/src/store';

/*
 * When the page has caught up with a conversation's replay. Every replay comes as one run of frames straight after
 * its reply or its transcript.reset, with no end mark, so the store sends a fence (session.snapshot) once the reply is
 * in: its answer arrives after the replay's last frame. Until it does, nothing that arrives may move into place.
 */

interface Asked {
  method: string;
  params: Record<string, unknown>;
  answer: (result?: Record<string, unknown>) => Promise<void>;
  fail: () => Promise<void>;
}

/** Lets every promise callback waiting on an answer run. */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

/** A connection whose requests the test answers one by one, and whose event frames the test delivers. */
function page() {
  let deliver: (f: EventFrame) => void = () => {};
  const followers = new Map<string, Follower>();
  const asked: Asked[] = [];
  const connection = {
    onState: () => () => {},
    onSaved: () => () => {},
    onEvent: (fn: (f: EventFrame) => void) => {
      deliver = fn;
      return () => {};
    },
    follow: (sessionId: string, follower: Follower) => {
      followers.set(sessionId, follower);
      return () => followers.delete(sessionId);
    },
    request: (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        asked.push({
          method,
          params,
          answer: async (result = {}) => {
            resolve(result);
            await settle();
          },
          fail: async () => {
            reject(new Error('The connection dropped.'));
            await settle();
          },
        });
      }),
  } as unknown as Connection;
  const conversations = new Conversations(connection);
  let seq = 0;
  return {
    conversations,
    asked,
    /** The fences asked for so far, oldest first. */
    fences: () => asked.filter((a) => a.method === 'session.snapshot'),
    /** Delivers one event frame for `sessionId`, numbered after the last. */
    frame: (sessionId: string, body: Partial<EventFrame>) =>
      deliver({ kind: 'event', sessionId, seq: ++seq, ...body } as EventFrame),
    /** Delivers a frame under a seq the test names, as a reconnect resends one. */
    frameAt: (sessionId: string, at: number, body: Partial<EventFrame>) =>
      deliver({ kind: 'event', sessionId, seq: at, ...body } as EventFrame),
    /** The socket came back: the connection attaches again and hands the store the reply. */
    reattached: (sessionId: string, result: Record<string, unknown>) => followers.get(sessionId)?.attached(result),
  };
}

/** Attaches to `s` and answers the attach with `result`, leaving the fence it starts unanswered. */
async function attached(p: ReturnType<typeof page>, result: Record<string, unknown> = {}) {
  const attaching = p.conversations.attach('s');
  await p.asked[0].answer(result);
  await attaching;
}

const turn = (p: ReturnType<typeof page>, turnId: string, text: string) => {
  p.frame('s', { turnId, controller: { kind: 'turn.started', turnId, input: 'go' } });
  p.frame('s', { turnId, event: { type: 'text', text } });
};

describe('a conversation catching up with its replay', () => {
  it('is not caught up while the frames an attach missed fold in, and is once its fence comes back', async () => {
    const p = page();
    await attached(p, { reset: false, busy: true });
    expect(p.fences().map((f) => f.params)).toEqual([{ sessionId: 's' }]);
    expect(p.conversations.caughtUp('s')).toBe(false);

    // The missed frames arrive after the page has drawn the empty conversation.
    turn(p, 't1', 'Reading the ');
    p.frame('s', { turnId: 't1', event: { type: 'text', text: 'parser' } });
    expect(p.conversations.get('s')?.transcript.blocks).toHaveLength(2);
    expect(p.conversations.caughtUp('s')).toBe(false);

    await p.fences()[0].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);
    // The state the page reads changes with it, so a component that reads the store draws again.
    expect(p.conversations.get('s')?.caughtUp).toBe(true);
  });

  it('starts a fence after an attach that says reset, and after a reconnect attaches again', async () => {
    const p = page();
    await attached(p, { reset: true });
    expect(p.fences()).toHaveLength(1);
    await p.fences()[0].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);

    p.reattached('s', {});
    expect(p.conversations.caughtUp('s')).toBe(false);
    expect(p.fences()).toHaveLength(2);
    await p.fences()[1].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);
  });

  it('starts a fence after every open, since an open that resumes a running conversation replays it', async () => {
    const p = page();
    const opening = p.conversations.open({ cwd: '/p', mode: 'chat' });
    await p.asked[0].answer({ sessionId: 's', mode: 'chat' });
    await opening;
    expect(p.conversations.caughtUp('s')).toBe(false);
    expect(p.fences().map((f) => f.params)).toEqual([{ sessionId: 's' }]);
    await p.fences()[0].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);
  });

  it('is not caught up after a transcript.reset in the middle of an answer, until the fence after it returns', async () => {
    const p = page();
    await attached(p);
    await p.fences()[0].answer();
    turn(p, 't1', 'The parser drops ');
    expect(p.conversations.caughtUp('s')).toBe(true);

    p.frame('s', { controller: { kind: 'transcript.reset' } });
    expect(p.conversations.caughtUp('s')).toBe(false);
    expect(p.fences()).toHaveLength(2);
    // The rebuild that follows the reset, and the answer going on after it.
    turn(p, 'saved-1', 'The parser drops ');
    p.frame('s', { turnId: 't1', event: { type: 'text', text: 'the last line.' } });
    expect(p.conversations.caughtUp('s')).toBe(false);

    await p.fences()[1].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);
  });

  it('stays not caught up when its fence fails, until the next attach', async () => {
    const p = page();
    await attached(p);
    await p.fences()[0].fail();
    expect(p.conversations.caughtUp('s')).toBe(false);
    turn(p, 't1', 'Still going');
    expect(p.conversations.caughtUp('s')).toBe(false);

    p.reattached('s', {});
    await p.fences()[1].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);
  });

  it('counts only the newest fence when the conversation resets twice in a row', async () => {
    const p = page();
    await attached(p);
    await p.fences()[0].answer();

    p.frame('s', { controller: { kind: 'transcript.reset' } });
    p.frame('s', { controller: { kind: 'transcript.reset' } });
    expect(p.fences()).toHaveLength(3);
    // The first reset's fence comes back while the second reset's rebuild is still arriving.
    await p.fences()[1].answer();
    expect(p.conversations.caughtUp('s')).toBe(false);
    await p.fences()[2].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);
    // A late answer to an old fence after that changes nothing.
    await p.fences()[0].answer();
    expect(p.conversations.caughtUp('s')).toBe(true);
  });

  it('ignores a transcript.reset it has already folded: the repeat a reconnect resends starts no fence', async () => {
    const p = page();
    await attached(p);
    await p.fences()[0].answer();
    p.frame('s', { controller: { kind: 'transcript.reset' } });
    await p.fences()[1].answer();
    p.frameAt('s', p.conversations.get('s')?.lastSeq ?? 0, { controller: { kind: 'transcript.reset' } });
    expect(p.fences()).toHaveLength(2);
    expect(p.conversations.caughtUp('s')).toBe(true);
  });

  it('tells the page once when a replay is in, not once for every frame it folds', async () => {
    const p = page();
    await attached(p, { reset: true });
    let told = 0;
    p.conversations.subscribe(() => told++);
    for (let i = 1; i <= 40; i++) turn(p, `saved-${i}`, `Answer ${i}`);
    expect(p.conversations.get('s')?.transcript.blocks).toHaveLength(80);
    expect(told).toBe(0);

    await p.fences()[0].answer();
    expect(told).toBe(1);
    expect(p.conversations.caughtUp('s')).toBe(true);
    // Live frames after that are drawn as they come.
    turn(p, 't1', 'Live');
    expect(told).toBe(3);
  });

  it('tells the page of a transcript.reset, then once more when the rebuild after it is in', async () => {
    const p = page();
    await attached(p);
    await p.fences()[0].answer();
    turn(p, 't1', 'Before the edit');
    let told = 0;
    p.conversations.subscribe(() => told++);

    p.frame('s', { controller: { kind: 'transcript.reset' } });
    expect(told).toBe(1);
    turn(p, 'saved-1', 'After the edit');
    expect(told).toBe(1);
    await p.fences()[1].answer();
    expect(told).toBe(2);
  });

  it('tells the page what a replay brought when its fence fails, and every frame after it', async () => {
    const p = page();
    await attached(p);
    let told = 0;
    p.conversations.subscribe(() => told++);
    turn(p, 'saved-1', 'Replayed');
    expect(told).toBe(0);

    await p.fences()[0].fail();
    expect(told).toBe(1);
    turn(p, 't1', 'Still going');
    expect(told).toBe(3);
  });

  it('is never caught up for a conversation the page does not follow', () => {
    const p = page();
    p.frame('other', { controller: { kind: 'turn.started', turnId: 't1', input: 'hi' } });
    expect(p.conversations.caughtUp('other')).toBe(false);
    expect(p.fences()).toEqual([]);
  });
});
