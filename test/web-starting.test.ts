import { describe, expect, it } from 'vitest';
import { Connection, type WebSocketLike } from '../web/src/connection';
import { QUAIL, QUAIL_ASLEEP, QUAIL_BODY, QUAIL_HEAD, QUAIL_W } from '../web/src/pixel/quail';
import { BACK_MS, QUIET_MS, StartWatch, startWords } from '../web/src/starting';

/** A watch on a clock the test moves, and an engine that has given up when `failed` is set. */
function watching() {
  const timers: { at: number; fn: () => void; off?: true }[] = [];
  const t = { now: 0, failed: false };
  const watch = new StartWatch({
    failed: async () => t.failed,
    schedule: (ms, fn) => {
      const timer: (typeof timers)[number] = { at: t.now + ms, fn };
      timers.push(timer);
      return () => {
        timer.off = true;
      };
    },
  });
  const pass = (ms: number) => {
    t.now += ms;
    for (const timer of timers.splice(0)) {
      if (timer.off) continue;
      if (timer.at <= t.now) timer.fn();
      else timers.push(timer);
    }
  };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
  return { watch, pass, settle, t };
}

describe('what the page says while quail starts', () => {
  it('says nothing of a start quicker than a second', () => {
    const { watch, pass } = watching();
    watch.heard('connecting');
    pass(QUIET_MS - 1);
    expect(watch.view()).toBe('quiet');
    watch.heard('ready');
    pass(QUIET_MS);
    expect(watch.view()).toBe('quiet');
  });

  it('says a slow first start, and goes quiet once quail is there', () => {
    const { watch, pass } = watching();
    watch.heard('connecting');
    pass(QUIET_MS);
    expect(watch.view()).toBe('starting');
    watch.heard('ready');
    expect(watch.view()).toBe('quiet');
  });

  it('says one thing over every try of a restart, then that quail is back, then nothing', () => {
    const { watch, pass } = watching();
    watch.heard('ready');
    const seen: string[] = [];
    watch.subscribe(() => seen.push(watch.view()));
    for (const state of ['offline', 'connecting', 'offline', 'connecting'] as const) {
      watch.heard(state);
      pass(QUIET_MS);
    }
    watch.heard('ready');
    pass(BACK_MS);
    expect(seen).toEqual(['again', 'back', 'quiet']);
  });

  it('says that quail cannot start once the app gave up, and not before it is asked again', async () => {
    const { watch, settle, t } = watching();
    watch.heard('ready');
    t.failed = true;
    watch.heard('offline');
    await settle();
    expect(watch.view()).toBe('failed');
    watch.heard('connecting');
    expect(watch.view()).toBe('failed');
    t.failed = false;
    watch.startedAgain();
    expect(watch.view()).toBe('again');
    watch.heard('ready');
    expect(watch.view()).toBe('back');
  });

  it('leaves out an answer about a failure that comes after quail is back', async () => {
    const { watch, settle, t } = watching();
    watch.heard('ready');
    t.failed = true;
    watch.heard('offline');
    watch.heard('ready');
    await settle();
    expect(watch.view()).toBe('quiet');
  });

  it('says nothing to an owner who signed out', () => {
    const { watch, pass } = watching();
    watch.heard('ready');
    watch.heard('offline');
    watch.heard('signedOut');
    pass(QUIET_MS);
    expect(watch.view()).toBe('quiet');
  });

  it('stands in the corner only while no page has a place for it', () => {
    const { watch } = watching();
    expect(watch.hasPlace()).toBe(false);
    const [a, b] = [watch.place(), watch.place()];
    a();
    a();
    expect(watch.hasPlace()).toBe(true);
    b();
    expect(watch.hasPlace()).toBe(false);
  });
});

describe('startWords', () => {
  it('speaks of quail in the app and of the connection in a browser', () => {
    expect(startWords('again', 'desktop')?.line).toBe('Quail stopped. Starting it again…');
    expect(startWords('again', 'browser')?.line).toBe("Can't reach quail. Trying again…");
    expect(startWords('quiet', 'desktop')).toBeUndefined();
  });
});

describe('a try that waits for its turn', () => {
  const dropping = () => {
    const sockets: WebSocketLike[] = [];
    const turns: (() => void)[] = [];
    const connection = new Connection({
      url: 'x',
      socket: () => {
        const socket = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null };
        sockets.push(socket);
        return socket;
      },
      schedule: (_ms, fn) => turns.push(fn),
    });
    connection.connect();
    return { connection, sockets, turns };
  };

  it('is made at once, and not a second time when its turn comes', async () => {
    const { connection, sockets, turns } = dropping();
    sockets[0].onclose?.({ code: 1006 });
    await new Promise((resolve) => setTimeout(resolve));
    expect(turns).toHaveLength(1);
    connection.retryNow();
    expect(sockets).toHaveLength(2);
    turns[0]();
    connection.retryNow();
    expect(sockets).toHaveLength(2);
  });

  it('is not made for an owner who signed out', async () => {
    const { connection, sockets } = dropping();
    sockets[0].onclose?.({ code: 1006 });
    await new Promise((resolve) => setTimeout(resolve));
    connection.signedOut();
    connection.retryNow();
    expect(sockets).toHaveLength(1);
  });
});

describe('the quail asleep', () => {
  it('has its eye shut, no legs, and sits where it stood', () => {
    const all = QUAIL_ASLEEP.join('');
    expect(all).not.toMatch(/[eil]/);
    expect(QUAIL_ASLEEP).toHaveLength(QUAIL.length);
    expect(QUAIL_ASLEEP.every((row) => row.length === QUAIL_W)).toBe(true);
    expect(QUAIL_ASLEEP.at(-1)).toMatch(/[^.]/);
  });

  it('has a head and a body that make the whole bird', () => {
    const both = QUAIL_HEAD.map((row, y) => [...row].map((ch, x) => (ch === '.' ? QUAIL_BODY[y][x] : ch)).join(''));
    expect(both).toEqual(QUAIL);
  });
});
