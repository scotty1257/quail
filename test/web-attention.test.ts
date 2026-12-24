import { describe, expect, it } from 'vitest';
import { watchAttention } from '../web/src/attention';
import type { ConnectionState, EventFrame, LiveFrame } from '../web/src/connection';
import { liveActivity } from '../web/src/live';

/*
 * What quail web tells the owner while its tab is hidden, and the count in the tab's title: over a fake connection to
 * an engine that runs conversations this page may or may not follow.
 */

type Session = { sessionId: string; cwd: string; busy: boolean; waiting: boolean };

type Notify = { on: boolean; afterSeconds: number };

/**
 * A page over a fake engine: `running` is what session.live answers, `notify` the engine's settings, and `older` an
 * engine from before protocol 1.25, which doesn't send them.
 */
function page(o: { hidden?: boolean; running?: Session[]; notify?: Notify; older?: boolean } = {}) {
  const engine = { running: o.running ?? [], notify: o.notify ?? { on: true, afterSeconds: 20 }, down: false };
  let connected: ConnectionState = 'connecting';
  const tab = { hidden: o.hidden ?? true, now: 0, caughtUp: true };
  const listeners = {
    event: [] as ((f: EventFrame) => void)[],
    live: [] as ((f: LiveFrame) => void)[],
    state: [] as ((s: ConnectionState) => void)[],
  };
  const connection = {
    onEvent: (fn: (f: EventFrame) => void) => listeners.event.push(fn),
    onLive: (fn: (f: LiveFrame) => void) => listeners.live.push(fn),
    onState: (fn: (s: ConnectionState) => void) => listeners.state.push(fn),
    isReady: () => connected === 'ready',
    request: async () => {
      if (engine.down) throw new Error('The connection dropped.');
      const settings = o.older ? {} : { notify: { ...engine.notify } };
      return { sessions: structuredClone(engine.running), roots: [], ...settings };
    },
  } as never;
  const shown: { title: string; body: string; tag?: string; closed?: true }[] = [];
  const counts: number[] = [];
  const live = liveActivity(connection);
  watchAttention({
    connection,
    live,
    hidden: () => tab.hidden,
    now: () => tab.now,
    cwdOf: () => '/srv/open',
    caughtUp: () => tab.caughtUp,
    show: (n) => {
      const one: (typeof shown)[number] = { ...n };
      shown.push(one);
      return () => {
        one.closed = true;
      };
    },
    onWaiting: (n) => counts.push(n),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const to = async (state: ConnectionState) => {
    connected = state;
    for (const fn of listeners.state) fn(state);
    await settle();
  };
  /** A conversation starts or stops waiting, as the hub tells every client. */
  const wait = async (sessionId: string, waiting: boolean) => {
    const known = engine.running.find((s) => s.sessionId === sessionId);
    if (known) known.waiting = waiting;
    else engine.running.push({ sessionId, cwd: `/srv/${sessionId}`, busy: true, waiting });
    for (const fn of listeners.live) fn({ kind: 'live', sessionId, running: true, waiting });
    await settle();
  };
  let seq = 0;
  /** A frame of the conversation this page has open, which happened `at` by the engine's clock. */
  const hear = async (sessionId: string, controller: object, at?: number) => {
    seq += 1;
    const time = at === undefined ? {} : { at };
    for (const fn of listeners.event) fn({ kind: 'event', sessionId, seq, ...time, controller } as EventFrame);
    await settle();
  };
  return { engine, tab, shown, counts, live, to, wait, hear };
}

const approval = (more: object = {}) => ({
  kind: 'approval.requested',
  decisionId: 'd',
  tool: 'x',
  label: 'y',
  risk: 'exec',
  choices: [],
  ...more,
});
const waitingIn = (id: string): Session => ({ sessionId: id, cwd: `/srv/${id}`, busy: true, waiting: true });

describe('a conversation that waits for its owner', () => {
  it('counts in the title and notifies though this page never opened it', async () => {
    const p = page();
    await p.to('ready');
    await p.wait('other', true);
    expect(p.counts.at(-1)).toBe(1);
    expect(p.shown).toMatchObject([
      { title: 'Quail is waiting for you', body: 'The conversation in other needs your answer.' },
    ]);
  });

  it('counts when it was waiting before the page loaded', async () => {
    const p = page({ hidden: false, running: [waitingIn('other')] });
    await p.to('ready');
    expect(p.counts.at(-1)).toBe(1);
    expect(p.shown).toEqual([]);
  });

  it('gives one notice for the open conversation, which says whether it is an approval or a question', async () => {
    const p = page();
    await p.to('ready');
    await p.hear('open', approval());
    await p.wait('open', true);
    expect(p.shown.map((n) => n.body)).toEqual(['An approval is waiting in open.']);
    await p.wait('open', false);
    await p.hear('open', approval({ question: { text: 'Which?' } }));
    await p.wait('open', true);
    expect(p.shown.map((n) => n.body)).toEqual(['An approval is waiting in open.', 'A question is waiting in open.']);
  });

  it('takes its notice away once it is answered, here or elsewhere', async () => {
    const p = page();
    await p.to('ready');
    await p.wait('other', true);
    expect(p.shown[0].closed).toBeUndefined();
    await p.wait('other', false);
    expect(p.shown[0].closed).toBe(true);
    expect(p.counts.at(-1)).toBe(0);
  });

  it('is not announced again by a reconnect, and is when it waits anew after one', async () => {
    const p = page();
    await p.to('ready');
    await p.wait('other', true);
    await p.to('offline');
    expect(p.counts.at(-1)).toBe(0);
    await p.to('ready');
    expect(p.counts.at(-1)).toBe(1);
    expect(p.shown).toHaveLength(1);

    await p.to('offline');
    p.engine.running[0].waiting = false;
    await p.to('ready');
    await p.wait('other', true);
    expect(p.shown).toHaveLength(2);
  });

  it('stops counting when the server restarts, which ends the turn that waited', async () => {
    const p = page({ hidden: false });
    await p.to('ready');
    await p.hear('open', approval());
    await p.wait('open', true);
    expect(p.counts.at(-1)).toBe(1);
    // The new server runs nothing, and no frame says that the approval ended.
    await p.to('offline');
    p.engine.running = [];
    await p.to('ready');
    expect(p.counts.at(-1)).toBe(0);
    await p.hear('open', approval({ decisionId: 'next' }));
    await p.wait('open', true);
    expect(p.counts.at(-1)).toBe(1);
  });

  it.each<{ how: string; states: ConnectionState[] }>([
    { how: 'here', states: ['signedOut'] },
    { how: 'by another device', states: ['offline', 'connecting', 'signedOut'] },
  ])('stops counting when the owner is signed out $how', async ({ states }) => {
    const p = page({ hidden: false });
    await p.to('ready');
    await p.hear('open', approval());
    await p.wait('open', true);
    expect(p.counts.at(-1)).toBe(1);
    for (const state of states) await p.to(state);
    expect(p.counts.at(-1)).toBe(0);
  });

  it('is announced after the reconnect when the connection dropped as it was asked about', async () => {
    const p = page();
    await p.to('ready');
    p.engine.down = true;
    await p.wait('other', true);
    await p.to('offline');
    expect(p.shown).toEqual([]);
    p.engine.down = false;
    await p.to('ready');
    expect(p.shown).toHaveLength(1);
  });

  it('has the same tag in every tab, so two hidden tabs show one notice', async () => {
    const tabs = [page(), page()];
    for (const p of tabs) {
      await p.to('ready');
      await p.wait('other', true);
    }
    expect(tabs[0].shown[0].tag).toBeTruthy();
    expect(tabs[1].shown[0].tag).toBe(tabs[0].shown[0].tag);
  });
});

describe('ui.notify and ui.notifyAfter', () => {
  it('are read from the engine by every page, so notifications turned off stay off after a reload', async () => {
    const p = page({ notify: { on: false, afterSeconds: 0 }, running: [waitingIn('other')] });
    await p.to('ready');
    await p.hear('open', { kind: 'turn.started', turnId: 't' });
    await p.hear('open', { kind: 'turn.ended', turnId: 't', outcome: 'error' });
    expect(p.counts.at(-1)).toBe(1);
    expect(p.shown).toEqual([]);
  });

  it('are read on every connection, so a page left open follows a server restarted with a change', async () => {
    const p = page();
    await p.to('ready');
    await p.to('offline');
    p.engine.notify.on = false;
    await p.to('ready');
    await p.wait('other', true);
    expect(p.shown).toEqual([]);
  });

  it('are the defaults on an engine too old to say', async () => {
    const p = page({ older: true });
    await p.to('ready');
    await p.wait('other', true);
    await p.hear('open', { kind: 'turn.started', turnId: 't' });
    p.tab.now += 20_000;
    await p.hear('open', { kind: 'turn.ended', turnId: 't', outcome: 'done' });
    expect(p.shown.map((n) => n.title)).toEqual(['Quail is waiting for you', 'Quail has finished']);
  });

  it('decide which finished reply is slow enough to tell', async () => {
    const p = page({ notify: { on: true, afterSeconds: 60 } });
    await p.to('ready');
    const turn = async (ms: number) => {
      await p.hear('open', { kind: 'turn.started', turnId: 't' });
      p.tab.now += ms;
      await p.hear('open', { kind: 'turn.ended', turnId: 't', outcome: 'done' });
    };
    await turn(30_000);
    expect(p.shown).toEqual([]);
    await turn(60_000);
    expect(p.shown.map((n) => n.body)).toEqual(['The reply in open is ready.']);
  });
});

describe('what happened before the page connected', () => {
  const turn = async (p: ReturnType<typeof page>, outcome: 'done' | 'error') => {
    await p.hear('open', { kind: 'turn.started', turnId: 't' });
    await p.hear('open', { kind: 'turn.ended', turnId: 't', outcome });
  };

  it('is not told when a reconnect replays it, and what happens after is', async () => {
    const p = page({ notify: { on: true, afterSeconds: 0 } });
    await p.to('ready');
    p.tab.caughtUp = false;
    await turn(p, 'error');
    await turn(p, 'done');
    expect(p.shown).toEqual([]);
    p.tab.caughtUp = true;
    await turn(p, 'error');
    expect(p.shown.map((n) => n.title)).toEqual(['Quail stopped with an error']);
  });

  it('is part of a turn that ends after it, which is told', async () => {
    const p = page();
    await p.to('ready');
    p.tab.caughtUp = false;
    await p.hear('open', { kind: 'turn.started', turnId: 't' });
    p.tab.caughtUp = true;
    p.tab.now += 60_000;
    await p.hear('open', { kind: 'turn.ended', turnId: 't', outcome: 'done' });
    expect(p.shown.map((n) => n.title)).toEqual(['Quail has finished']);
  });

  it('counts towards how long a turn took that was running when the page came, by the engine’s clock', async () => {
    const p = page();
    // The two clocks differ: only the times on the frames say how long it was.
    const began = 5_000_000;
    await p.to('ready');
    p.tab.caughtUp = false;
    await p.hear('open', { kind: 'turn.started', turnId: 't' }, began);
    p.tab.caughtUp = true;
    p.tab.now += 2_000;
    await p.hear('open', { kind: 'turn.ended', turnId: 't', outcome: 'done' }, began + 60_000);
    expect(p.shown.map((n) => n.title)).toEqual(['Quail has finished']);
    await p.hear('open', { kind: 'turn.started', turnId: 'u' }, began + 70_000);
    await p.hear('open', { kind: 'turn.ended', turnId: 'u', outcome: 'done' }, began + 75_000);
    expect(p.shown).toHaveLength(1);
  });

  it('is timed from when the page heard of it, when an old save doesn’t say when it was', async () => {
    const p = page();
    await p.to('ready');
    p.tab.caughtUp = false;
    await p.hear('open', { kind: 'turn.started', turnId: 't' });
    p.tab.caughtUp = true;
    p.tab.now += 5_000;
    await p.hear('open', { kind: 'turn.ended', turnId: 't', outcome: 'done' }, 5_000_000);
    expect(p.shown).toEqual([]);
  });
});
