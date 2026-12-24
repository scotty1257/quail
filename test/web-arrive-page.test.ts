import { act, createElement, useSyncExternalStore } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, EventFrame, Follower } from '../web/src/connection';
import type { Conversations as Store } from '../web/src/store';
import { FakeEvent, FakeNode, installFakeWindow } from './fake-dom';

/*
 * Motion in a running page: React's client renderer on a fake document, fed by the store through a connection whose
 * requests the test answers. Nothing a replay or a rebuild brings moves into place, however late after the first
 * render it arrives; only what arrives once the conversation has caught up (its fence came back) does.
 */

// Streamed words are drawn as each delta comes, not a frame later: web-streaming-cost.test.ts holds the wait.
vi.mock('../web/src/frames', () => ({ oncePerFrame: (work: () => void) => ({ soon: work, now: work }) }));

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';
/** The classes that move something into place. */
const MOVES = /\b(rise-message|rise-card|rise-code|step-in|arrive)\b/;

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Transcript: typeof import('../web/src/views/Transcript').Transcript;
let Conversations: typeof import('../web/src/store').Conversations;
let shownBlocks: typeof import('../web/src/store').shownBlocks;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Transcript } = await import('../web/src/views/Transcript'));
  ({ Conversations, shownBlocks } = await import('../web/src/store'));
});

// The page's clock stands still, so a fade or a move a test looks at has not finished however slowly the test runs.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  win.matching.clear();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** The transcript as Conversation draws it: the store's blocks, the conversation's id and whether it has caught up. */
function Page({ conversations, sessionId }: { conversations: Store; sessionId: string }) {
  const state = useSyncExternalStore(
    (fn) => conversations.subscribe(fn),
    () => conversations.get(sessionId),
  );
  if (!state) return null;
  return createElement(Transcript, {
    blocks: shownBlocks(state),
    onAnswer: async () => true,
    live: state.status.busy,
    session: sessionId,
    caughtUp: state.caughtUp,
  });
}

/** A page showing one conversation, with a connection whose requests and frames the test controls. */
async function page() {
  const delivers: ((f: EventFrame) => void)[] = [];
  const followers = new Map<string, Follower>();
  const asked: { method: string; resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }[] = [];
  const connection = {
    onState: () => () => {},
    onSaved: () => () => {},
    onEvent: (fn: (f: EventFrame) => void) => {
      delivers.push(fn);
      return () => {};
    },
    follow: (sessionId: string, follower: Follower) => {
      followers.set(sessionId, follower);
      return () => {};
    },
    request: (method: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => asked.push({ method, resolve, reject })),
  } as unknown as Connection;
  const conversations = new Conversations(connection);
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const seqs = new Map<string, number>();
  const fences = () => asked.filter((a) => a.method === 'session.snapshot');
  const show = (sessionId: string) => act(async () => root.render(createElement(Page, { conversations, sessionId })));

  /** Delivers one frame, as the socket would, and lets React draw it. */
  const frame = (sessionId: string, body: Record<string, unknown>) => {
    const seq = (seqs.get(sessionId) ?? 0) + 1;
    seqs.set(sessionId, seq);
    return act(async () => {
      for (const fn of delivers) fn({ kind: 'event', sessionId, seq, ...body } as EventFrame);
    });
  };
  const userSays = (sessionId: string, turnId: string, input: string) =>
    frame(sessionId, { turnId, controller: { kind: 'turn.started', turnId, input } });
  const text = (sessionId: string, turnId: string, words: string) =>
    frame(sessionId, { turnId, event: { type: 'text', text: words } });
  const tool = async (sessionId: string, turnId: string, id: string) => {
    const call = { id, name: 'read_file', label: `src/${id}.ts`, risk: 'safe' };
    await frame(sessionId, { turnId, event: { type: 'tool_start', ...call } });
    await frame(sessionId, {
      turnId,
      event: { type: 'tool_end', ...call, result: { output: '', summary: 'read 3 lines' }, ms: 4 },
    });
  };
  const approval = (sessionId: string, turnId: string, decisionId: string) =>
    frame(sessionId, {
      turnId,
      controller: {
        kind: 'approval.requested',
        decisionId,
        tool: 'run_command',
        label: 'npm test',
        risk: 'exec',
        preview: 'npm test',
        choices: ['yes', 'no'],
      },
    });

  return {
    conversations,
    node,
    show,
    frame,
    userSays,
    text,
    tool,
    approval,
    /** Attaches to `sessionId` with the given reply; its fence is left waiting. */
    attach: async (sessionId: string, result: Record<string, unknown> = {}) => {
      const attaching = conversations.attach(sessionId);
      const asking = asked.at(-1);
      await act(async () => {
        asking?.resolve(result);
        await attaching;
      });
    },
    /** Answers the newest fence, as the hub does once the replay before it is all out. */
    fenceReturns: () =>
      act(async () => {
        fences().at(-1)?.resolve({});
      }),
    fenceFails: () =>
      act(async () => {
        fences().at(-1)?.reject(new Error('The connection dropped.'));
      }),
    reattach: (sessionId: string, result: Record<string, unknown>) =>
      act(async () => followers.get(sessionId)?.attached(result)),
    /** Everything on the page that moves into place (risen rows, dropped steps, fading words), by how it moves. */
    moving: () =>
      node.findAll((n) => MOVES.test(n.className)).map((n) => `${n.className.match(MOVES)?.[0]}: ${n.textContent}`),
    /** The words fading in, in order. */
    fading: () => node.querySelectorAll('.arrive').map((n) => n.textContent),
  };
}

/**
 * Counts the reads of an answer's drawn text (`.assistant`'s textContent) while `run` runs: what useArrivals measures
 * a streaming answer by. The test's own reads come after `run`, so they are not counted.
 */
async function answerReads(run: () => Promise<void>): Promise<number> {
  const reads = vi.spyOn(FakeNode.prototype, 'textContent', 'get');
  try {
    await run();
    return reads.mock.contexts.filter((n) => /\bassistant\b/.test((n as FakeNode).className)).length;
  } finally {
    reads.mockRestore();
  }
}

describe('motion in a conversation the page is watching', () => {
  it('moves nothing an attach replays after the first render, until the fence returns; then what arrives live moves', async () => {
    const p = await page();
    await p.attach('s', { reset: false, busy: true });
    await p.show('s');
    // The frames the page missed arrive one by one after its first render, as a reload's replay does.
    await p.userSays('s', 't1', 'Why is the cache cold?');
    await p.tool('s', 't1', 'request');
    await p.tool('s', 't1', 'perf');
    await p.text('s', 't1', 'The prefix ');
    await p.text('s', 't1', 'changed: the **system');
    await p.text('s', 't1', '** prompt carries the time.\n\n```ts\nconst at = Date.now();\n```');
    await p.approval('s', 't1', 'd1');
    // The page draws the replay once it is all in, not frame by frame.
    expect(p.node.querySelectorAll('.row-user')).toHaveLength(0);

    // Caught up: what is there is the first render, and still nothing moves.
    await p.fenceReturns();
    expect(p.conversations.caughtUp('s')).toBe(true);
    expect(p.node.querySelectorAll('.row-user')).toHaveLength(1);
    expect(p.node.querySelectorAll('[data-kind="tool"]')).toHaveLength(2);
    expect(p.moving()).toEqual([]);

    // Now a step, words and a card arrive live, and each moves into place.
    await p.tool('s', 't1', 'bench');
    await p.text('s', 't1', ' Move it out.');
    await p.approval('s', 't1', 'd2');
    const moved = p.moving();
    expect(moved).toHaveLength(3);
    // The step's state leads its words for a screen reader, after its ring.
    expect(moved[0]).toBe('step-in: DoneRead (read_file)src/bench.tsread 3 lines4 ms');
    expect(moved[1]).toBe('arrive:  Move it out.');
    expect(moved[2]).toMatch(/^rise-card: Run this command\?npm test/);
  });

  it('raises a command once: as it is prepared, and not again as the message it wrote', async () => {
    const p = await page();
    await p.attach('s');
    await p.show('s');
    await p.fenceReturns();
    const status = { kind: 'status.changed', mode: 'chat', model: 'm', auto: false, planMode: false };
    await p.frame('s', { controller: { ...status, busy: true, command: '/slow one' } });
    expect(p.moving()).toEqual([expect.stringMatching(/^rise-message: .*\/slow one/)]);
    const line = '/slow one';
    await p.frame('s', { turnId: 't1', controller: { kind: 'turn.started', turnId: 't1', input: 'Look here.', line } });
    expect(p.node.querySelectorAll('.row-user').map((n) => n.textContent)).toEqual([
      expect.stringContaining('Look here.'),
    ]);
    expect(p.moving()).toEqual([]);
    // The next message is new, even when the same command wrote it.
    await p.frame('s', {
      turnId: 't2',
      controller: { kind: 'turn.started', turnId: 't2', input: 'Look there.', line },
    });
    expect(p.moving()).toContainEqual(expect.stringMatching(/^rise-message: .*Look there\./));
  });

  it('raises the message sent after a command that was stopped', async () => {
    const p = await page();
    await p.attach('s');
    await p.show('s');
    await p.fenceReturns();
    await p.userSays('s', 't1', 'Hello.');
    const status = { kind: 'status.changed', mode: 'chat', model: 'm', auto: false, planMode: false };
    await p.frame('s', { controller: { ...status, busy: true, command: '/slow one' } });
    await p.frame('s', { controller: { ...status, busy: false } });
    expect(p.node.querySelectorAll('.row-user')).toHaveLength(1);
    await p.userSays('s', 't2', 'Something else.');
    expect(p.moving()).toContainEqual(expect.stringMatching(/^rise-message: .*Something else\./));
  });

  it("raises the owner's new message and fades in an answer that arrives live, from its first words", async () => {
    const p = await page();
    await p.attach('s');
    await p.show('s');
    await p.fenceReturns();
    await p.userSays('s', 't1', 'Hello');
    await p.text('s', 't1', 'Hi there.');
    expect(p.moving()).toEqual(['rise-message: Hello', 'arrive: Hi there.']);
    const span = p.node.querySelector('.arrive');
    // The age goes through the CSSOM, never a style attribute the page's style-src would refuse.
    expect(span?.style['--arrive-age']).toMatch(/^-\d+ms$/);
    expect(span?.getAttribute('style')).toBeNull();
    // A code block that opens in the answer as it streams rises into place.
    await p.text('s', 't1', '\n\n```ts\nconst a = 1;\n```');
    expect(p.node.querySelectorAll('.code-block.rise-code')).toHaveLength(1);
  });

  it('gives no cut to the text already there when a reload catches up mid-answer, only to what follows', async () => {
    const p = await page();
    await p.attach('s', { busy: true });
    await p.show('s');
    await p.userSays('s', 't1', 'Explain');
    await p.text('s', 't1', 'The first half, ');
    await p.fenceReturns();
    expect(p.fading()).toEqual([]);
    await p.text('s', 't1', 'then the second.');
    expect(p.fading()).toEqual(['then the second.']);
    // Copying the answer as it streams gives what copying it finished gives: the spans hold the same text.
    const streaming = p.node.querySelector('.assistant')?.textContent;
    expect(streaming).toBe('The first half, then the second.');
    await p.frame('s', { turnId: 't1', controller: { kind: 'turn.ended', turnId: 't1', ok: true } });
    expect(p.fading()).toEqual([]);
    expect(p.node.querySelector('.assistant')?.textContent).toBe(streaming);
  });

  it('moves nothing of a transcript.reset in the middle of an answer, nor the answer going on before the fence', async () => {
    const p = await page();
    await p.attach('s', { busy: true });
    await p.show('s');
    await p.fenceReturns();
    await p.userSays('s', 't1', 'Go');
    await p.text('s', 't1', 'Working on ');
    expect(p.moving()).toEqual(['rise-message: Go', 'arrive: Working on ']);

    // A revise from another device: the transcript is rebuilt from the saved conversation, and the answer goes on.
    await p.frame('s', { controller: { kind: 'transcript.reset' } });
    await p.userSays('s', 'saved-1', 'Earlier');
    await p.tool('s', 'saved-1', 'old');
    await p.text('s', 'saved-1', 'An earlier answer.');
    await p.userSays('s', 't2', 'Go');
    await p.text('s', 't2', 'Working on it');
    await p.text('s', 't2', ' still');
    expect(p.moving()).toEqual([]);

    await p.fenceReturns();
    expect(p.moving()).toEqual([]);
    await p.text('s', 't2', ' now.');
    expect(p.moving()).toEqual(['arrive:  now.']);
  });

  it('moves nothing while two resets in a row rebuild, until the second fence returns', async () => {
    const p = await page();
    await p.attach('s');
    await p.show('s');
    await p.fenceReturns();
    await p.frame('s', { controller: { kind: 'transcript.reset' } });
    await p.frame('s', { controller: { kind: 'transcript.reset' } });
    await p.userSays('s', 'saved-1', 'Again');
    await p.text('s', 'saved-1', 'Rebuilt');
    expect(p.moving()).toEqual([]);
    expect(p.conversations.caughtUp('s')).toBe(false);
    await p.fenceReturns();
    expect(p.conversations.caughtUp('s')).toBe(true);
    expect(p.moving()).toEqual([]);
  });

  it('moves nothing when the fence fails, until an attach catches up again', async () => {
    const p = await page();
    await p.attach('s');
    await p.show('s');
    await p.fenceFails();
    await p.userSays('s', 't1', 'Anyone there?');
    await p.text('s', 't1', 'Yes.');
    expect(p.moving()).toEqual([]);

    await p.reattach('s', {});
    await p.fenceReturns();
    await p.text('s', 't1', ' Here.');
    expect(p.moving()).toEqual(['arrive:  Here.']);
  });

  it('starts another conversation with no cuts, though its blocks share ids with the one before', async () => {
    const p = await page();
    for (const id of ['a', 'b']) {
      await p.attach(id, { busy: true });
      await p.fenceReturns();
      await p.userSays(id, 't1', `Question ${id}`);
    }
    await p.show('a');
    await p.text('a', 't1', 'Answer a, ');
    await p.text('b', 't1', 'Answer b, part one, ');
    await p.text('a', 't1', 'going on.');
    // The answer arrived while the page watched it: its first words fade in too (one piece when both cuts share a ms).
    expect(p.fading().join('')).toBe('Answer a, going on.');
    await p.show('b');
    expect(p.moving()).toEqual([]);
    await p.text('b', 't1', 'part two.');
    expect(p.fading()).toEqual(['part two.']);
  });

  it('fades no words under Reduce Motion: the text appears as it arrives', async () => {
    win.matching.add(REDUCE_MOTION);
    const p = await page();
    await p.attach('s');
    await p.show('s');
    await p.fenceReturns();
    await p.userSays('s', 't1', 'Hello');
    await p.text('s', 't1', 'Hi ');
    // Nor is the drawn text measured, since nothing would be cut.
    expect(await answerReads(() => p.text('s', 't1', 'there.'))).toBe(0);
    expect(p.fading()).toEqual([]);
    expect(p.node.querySelector('.assistant')?.textContent).toBe('Hi there.');
  });

  it('measures the drawn text of an answer only while it streams under a live watch', async () => {
    const p = await page();
    await p.attach('s', { busy: true });
    await p.show('s');
    await p.userSays('s', 't1', 'Explain');
    // Before the page has caught up there is no watch: the answer grows unmeasured.
    expect(await answerReads(() => p.text('s', 't1', 'Replayed, '))).toBe(0);
    await p.fenceReturns();
    expect(await answerReads(() => p.text('s', 't1', 'then live.'))).toBeGreaterThan(0);
    await p.frame('s', { turnId: 't1', controller: { kind: 'turn.ended', turnId: 't1', ok: true } });
    // A finished answer is drawn again with every row the transcript draws, and is never measured for it.
    expect(
      await answerReads(async () => {
        await p.userSays('s', 't2', 'And then?');
        await p.tool('s', 't2', 'bench');
      }),
    ).toBe(0);
  });
});

describe('the send button', () => {
  it('dips on each send, under a name that changes so every send starts it again, and not before the first', async () => {
    const { Composer } = await import('../web/src/views/Composer');
    const sent: string[] = [];
    const connection = {
      request: async (method: string, params: { text?: string }) => {
        if (method === 'turn.submit') sent.push(params.text ?? '');
        return {};
      },
    } as unknown as Connection;
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push({ root, node });
    await act(async () => root.render(createElement(Composer, { connection, sessionId: 's', onError: () => {} })));
    const button = () => node.querySelector('.astryx-chat-send-button');
    const box = node.querySelector('textarea');
    if (!box) throw new Error('no message box');
    const say = async (text: string) => {
      await act(async () => {
        box.value = text;
        box.dispatchEvent(new FakeEvent('input'));
      });
      await act(async () => {
        box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' }));
      });
    };
    expect(button()?.getAttribute('data-dip')).toBeNull();
    await say('one');
    expect(button()?.getAttribute('data-dip')).toBe('a');
    await say('two');
    expect(button()?.getAttribute('data-dip')).toBe('b');
    await say('three');
    expect(button()?.getAttribute('data-dip')).toBe('a');
    expect(sent).toEqual(['one', 'two', 'three']);
  });
});

describe('the page', () => {
  it('counts as drawn once its first render is committed, so notices shown after that rise', async () => {
    const { afterPageLoad } = await import('../web/src/arrive');
    const { Root } = await import('../web/src/views/Root');
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push({ root, node });
    expect(afterPageLoad()).toBe(false);
    await act(async () => root.render(createElement(Root, null, createElement('p', null, 'quail'))));
    expect(afterPageLoad()).toBe(true);
  });
});
