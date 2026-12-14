import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EGG_H, EGG_W } from '../src/art/egg';
import { FEATHERS_DARK } from '../src/art/sprite';
import type { Block } from '../src/interaction/blocks';
import type { Connection, EventFrame, Follower } from '../web/src/connection';
import { HATCH_AFTER_MS, hatchDue, hatchKey, type Watch, watchTurn } from '../web/src/hatch';
import { CAP_ROWS, CHICK, chickRgba, eggRows } from '../web/src/pixel/chick';
import { eggRgba } from '../web/src/pixel/Egg';
import { Conversations } from '../web/src/store';
import { Hatch } from '../web/src/views/Hatch';

const tool = (turnId: string): Block => ({
  id: `${turnId}:2`,
  kind: 'tool',
  turnId,
  callId: 'c1',
  name: 'read_file',
  label: 'a.ts',
  state: 'done',
});
const answer = (turnId: string, o: Partial<Extract<Block, { kind: 'assistant' }>> = {}): Block => ({
  id: `${turnId}:3`,
  kind: 'assistant',
  turnId,
  text: 'Done.',
  streaming: false,
  toolCalls: [],
  ...o,
});
const turn = [tool('t1'), answer('t1')];
const long = { startedAt: 0, endedAt: HATCH_AFTER_MS + 1, ended: { turnId: 't1', outcome: 'done' }, blocks: turn };

afterEach(() => vi.unstubAllGlobals());

describe('hatchDue', () => {
  it('hatches after a long turn that ran a tool', () => {
    expect(hatchDue(long)).toBe(true);
  });

  it('does not hatch a quick turn', () => {
    expect(hatchDue({ ...long, endedAt: 19_000 })).toBe(false);
    expect(hatchDue({ ...long, endedAt: HATCH_AFTER_MS })).toBe(false);
  });

  it('does not hatch a turn with no tool, or one whose tool belongs to another turn', () => {
    expect(hatchDue({ ...long, blocks: [answer('t1')] })).toBe(false);
    expect(hatchDue({ ...long, blocks: [tool('t0'), answer('t1')] })).toBe(false);
  });

  it('does not hatch a turn that failed or was stopped', () => {
    for (const outcome of ['error', 'interrupted']) {
      expect(hatchDue({ ...long, ended: { turnId: 't1', outcome } })).toBe(false);
    }
  });

  it('does not hatch a turn that ended on an approval nobody answered', () => {
    const asked: Block = { id: 't1:4', kind: 'approval', turnId: 't1', decisionId: 'd1' } as Block;
    expect(hatchDue({ ...long, ended: { turnId: 't1', outcome: 'interrupted' }, blocks: [tool('t1'), asked] })).toBe(
      false,
    );
    expect(hatchDue({ ...long, blocks: [tool('t1'), asked] })).toBe(false);
  });

  it('does not hatch while the answer still streams, or before it has words', () => {
    expect(hatchDue({ ...long, blocks: [tool('t1'), answer('t1', { streaming: true })] })).toBe(false);
    expect(hatchDue({ ...long, blocks: [tool('t1'), answer('t1', { text: '  ' })] })).toBe(false);
    expect(hatchDue({ ...long, blocks: [answer('t1'), tool('t1')] })).toBe(false);
  });
});

describe('watching a turn live', () => {
  const at = (session: string, busy: boolean, endedId?: string, resets = 0, caughtUp = true) => ({
    session,
    resets,
    busy,
    endedId,
    caughtUp,
  });
  const run = (steps: [ReturnType<typeof at>, number][], from?: Watch): Watch => {
    let w = from;
    for (const [now, time] of steps) w = watchTurn(w, now, time);
    return w as Watch;
  };

  it('times a turn the page saw start and end', () => {
    const w = run([
      [at('s1', false), 0],
      [at('s1', true), 1000],
      [at('s1', false, 't1'), 31_000],
    ]);
    expect(w.startedAt).toBe(1000);
    expect(w.endedAt).toBe(31_000);
  });

  it('does nothing for a turn.ended with no live start: a conversation opened already finished', () => {
    const w = run([[at('s1', false, 't1'), 5000]]);
    expect(w.startedAt).toBeUndefined();
    expect(w.endedAt).toBeUndefined();
  });

  it('does nothing for a turn the page joined part way, which ends while it is busy from the first look', () => {
    const w = run([
      [at('s1', true, 't0'), 0],
      [at('s1', false, 't1'), 30_000],
    ]);
    expect(w.endedAt).toBeUndefined();
  });

  it('does not take a replay for a live turn: the reset drops the start, however far apart the replayed frames fall', () => {
    // Live in s1 until a reconnect rebuilds it (resets 0 to 1); the replayed start and end then land more than
    // HATCH_AFTER_MS apart on the page clock, as if the page had waited for them.
    const w = run(
      [
        [at('s1', false, undefined, 1), 1000],
        [at('s1', true, undefined, 1), 2000],
        [at('s1', false, 't1', 1), 2000 + HATCH_AFTER_MS + 5000],
      ],
      run([[at('s1', false, undefined, 0), 0]]),
    );
    // The first look after the reset starts a new Watch, so the busy rise after it is a start the page saw...
    expect(w.startedAt).toBe(2000);
    // ...which is why the reset must also reach the component: a reset in the middle of a turn drops it.
    const mid = run(
      [
        [at('s1', true, undefined, 1), 3000],
        [at('s1', false, 't1', 1), 3000 + HATCH_AFTER_MS + 5000],
      ],
      run([
        [at('s1', false, undefined, 0), 0],
        [at('s1', true, undefined, 0), 1000],
      ]),
    );
    expect(mid.startedAt).toBeUndefined();
    expect(mid.endedAt).toBeUndefined();
  });

  it('names a turn by its conversation too, so a turn id another conversation shares is not taken for it', () => {
    expect(hatchKey('a', 't3')).not.toBe(hatchKey('b', 't3'));
    // A has hatched its t3; B's own t3 is a different turn and still hatches.
    const hatched = hatchKey('a', 't3');
    expect(hatchKey('b', 't3') === hatched).toBe(false);
    expect(hatchKey('a', 't3') === hatched).toBe(true);
  });

  it('forgets a start when the conversation is rebuilt from a replay (a reconnect that reset it)', () => {
    const live = run([
      [at('s1', false), 0],
      [at('s1', true), 1000],
    ]);
    const w = run([[at('s1', false, 't1', 1), 50_000]], live);
    expect(w.startedAt).toBeUndefined();
    expect(w.endedAt).toBeUndefined();
  });

  it('forgets a start when the page switches to another conversation, and hatches nothing there', () => {
    const live = run([
      [at('s1', false), 0],
      [at('s1', true), 1000],
    ]);
    const other = run([[at('s2', false, 't9'), 40_000]], live);
    expect(other.startedAt).toBeUndefined();
    expect(other.endedAt).toBeUndefined();
    // Coming back to s1 is opening it: the turn it saw start is not watched any more.
    const back = run([[at('s1', false, 't1'), 41_000]], other);
    expect(back.endedAt).toBeUndefined();
  });

  it('does not take a command that holds the conversation (busy again, no new turn.ended) for a finished turn', () => {
    const w = run([
      [at('s1', false, 't1'), 0],
      [at('s1', true, 't1'), 1000],
      [at('s1', false, 't1'), 40_000],
    ]);
    expect(w.endedAt).toBeUndefined();
  });

  it('takes no start while the page is catching up: a busy rise in a replay is not a turn it saw start', () => {
    const w = run([
      [at('s1', false), 0],
      [at('s1', true, undefined, 0, false), 1000],
      [at('s1', true), 1500],
      [at('s1', false, 't1'), 40_000],
    ]);
    expect(w.startedAt).toBeUndefined();
    expect(w.endedAt).toBeUndefined();
  });

  it('takes no end while the page is catching up, and forgets the start of a turn a reconnect cut into', () => {
    const live = run([
      [at('s1', false), 0],
      [at('s1', true), 1000],
    ]);
    // A reconnect that is not a reset: the attach reply's busy:false and the replayed turn.ended in one look.
    const replayed = run([[at('s1', false, 't1', 0, false), 1000 + HATCH_AFTER_MS + 5000]], live);
    expect(replayed.startedAt).toBeUndefined();
    expect(replayed.endedAt).toBeUndefined();
    // Caught up again, the turn the reconnect cut into is not one the page watched run.
    const after = run([[at('s1', false, 't1'), 1000 + HATCH_AFTER_MS + 5100]], replayed);
    expect(after.endedAt).toBeUndefined();
    // The same look while caught up is a live end.
    expect(run([[at('s1', false, 't1'), 1000 + HATCH_AFTER_MS + 5000]], live).endedAt).toBe(
      1000 + HATCH_AFTER_MS + 5000,
    );
  });

  it('clears the last turn when the next one starts', () => {
    const w = run([
      [at('s1', false), 0],
      [at('s1', true), 1000],
      [at('s1', false, 't1'), 31_000],
      [at('s1', true, 't1'), 40_000],
    ]);
    expect(w.startedAt).toBe(40_000);
    expect(w.endedAt).toBeUndefined();
  });
});

describe('a reconnect that is not a reset, through the store', () => {
  /** A store on a connection whose frames, attach replies and fence answers the test gives. */
  async function store() {
    const deliver: ((f: EventFrame) => void)[] = [];
    const followers = new Map<string, Follower>();
    const fences: (() => void)[] = [];
    const connection = {
      onEvent: (fn: (f: EventFrame) => void) => {
        deliver.push(fn);
        return () => {};
      },
      follow: (id: string, follower: Follower) => {
        followers.set(id, follower);
        return () => {};
      },
      request: (method: string) =>
        method === 'session.snapshot'
          ? new Promise((resolve) => fences.push(() => resolve({})))
          : Promise.resolve({ sessionId: 's1', mode: 'code', busy: false }),
    } as unknown as Connection;
    const conversations = new Conversations(connection);
    const id = await conversations.open({ cwd: '/p', mode: 'code' });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const fence = async () => {
      fences.shift()?.();
      await settle();
    };
    let seq = 0;
    const frame = (body: Record<string, unknown>) => {
      seq++;
      for (const fn of deliver) fn({ kind: 'event', sessionId: id, seq, turnId: 't1', ...body } as EventFrame);
    };
    /** What Conversation hands watchTurn on a render. */
    const look = (prev: Watch | undefined, time: number) => {
      const s = conversations.get(id);
      const now = {
        session: id,
        resets: conversations.resets(id),
        busy: s?.status.busy ?? false,
        endedId: s?.ended?.turnId,
        caughtUp: s?.caughtUp ?? false,
      };
      return watchTurn(prev, now, time);
    };
    return {
      conversations,
      id,
      fence,
      frame,
      look,
      attached: (r: Record<string, unknown>) => followers.get(id)?.attached(r),
    };
  }

  it("hatches nothing when the attach reply's busy:false and the replayed turn.ended reach one render", async () => {
    const page = await store();
    await page.fence();
    let w = page.look(undefined, 0);
    page.frame({ controller: { kind: 'turn.started', turnId: 't1', input: 'fix the tests' } });
    w = page.look(w, 1000);
    expect(w.startedAt).toBe(1000);
    // The socket drops; the turn runs a tool and ends while the page is away. The reconnect's attach reply says quail
    // is idle and the frames the page missed follow straight after it, before React draws.
    const call = { id: 'c1', name: 'read_file', label: 'a.ts', risk: 'safe' };
    page.attached({ busy: false });
    page.frame({ event: { type: 'tool_start', ...call } });
    page.frame({ event: { type: 'tool_end', ...call, result: { output: '', summary: 'read 1 line' }, ms: 3 } });
    page.frame({ event: { type: 'text', text: 'Done.' } });
    page.frame({ controller: { kind: 'turn.ended', turnId: 't1', outcome: 'done' } });
    const late = 1000 + HATCH_AFTER_MS + 5000;
    expect(page.conversations.caughtUp(page.id)).toBe(false);
    w = page.look(w, late);
    expect(w.endedAt).toBeUndefined();
    // Once the replay is all in, the turn is still not one the page watched end.
    await page.fence();
    expect(page.conversations.caughtUp(page.id)).toBe(true);
    w = page.look(w, late + 100);
    expect(w.startedAt).toBeUndefined();
    expect(w.endedAt).toBeUndefined();
  });
});

describe('the chick and the egg that hatches it', () => {
  it('is a pixel grid of at most 8 by 7 in down, beak and eye', () => {
    expect(CHICK.length).toBeLessThanOrEqual(7);
    for (const row of CHICK) {
      expect(row.length).toBeLessThanOrEqual(8);
      expect(row).toMatch(/^[.wbe]*$/);
    }
    const letters = new Set(CHICK.join(''));
    for (const l of ['w', 'b', 'e']) expect(letters.has(l)).toBe(true);
  });

  it('colours the chick from the feathers, and leaves the rest clear', () => {
    const rgba = chickRgba(false);
    expect(rgba).toHaveLength(8 * CHICK.length * 4);
    const hex = (o: number) => `#${[0, 1, 2].map((i) => rgba[o + i].toString(16).padStart(2, '0')).join('')}`;
    const eye = CHICK.findIndex((r) => r.includes('e'));
    const o = (eye * 8 + CHICK[eye].indexOf('e')) * 4;
    expect(rgba[o + 3]).toBe(255);
    expect(hex(o)).not.toBe(hex(0));
    expect(rgba[3]).toBe(0);
    expect(Array.from(chickRgba(true))).not.toEqual(Array.from(chickRgba(false)));
  });

  it('cuts the cap from the egg’s top five art rows, fully speckled, and the base from the rest', () => {
    const egg = eggRgba(false);
    expect(CAP_ROWS).toBe(5);
    const cap = eggRows(egg, 0, CAP_ROWS);
    const base = eggRows(egg, CAP_ROWS, EGG_H);
    expect(cap).toHaveLength(EGG_W * CAP_ROWS * 4);
    expect(base).toHaveLength(EGG_W * (EGG_H - CAP_ROWS) * 4);
    expect(Array.from([...cap, ...base])).toEqual(Array.from(egg));
  });

  it('uses the feather palette', () => {
    expect(Object.keys(FEATHERS_DARK)).toEqual(expect.arrayContaining(['w', 'b', 'e']));
  });
});

describe('Hatch', () => {
  const html = (seconds: number) => renderToStaticMarkup(createElement(Hatch, { seconds }));

  it('words the line as the terminal does, with a space before each unit as the tool rows write a time', () => {
    expect(html(41)).toContain('Done in 41.0 s');
    expect(html(75)).toContain('Done in 1 min 15 s');
  });

  it('is one status line a screen reader hears once, with the art hidden from it', () => {
    const out = html(41);
    expect(out.match(/role="status"/g)).toHaveLength(1);
    expect(out).toContain('hatch-wobble');
    expect(out).toContain('hatch-cap');
    expect(out).toContain('hatch-chick');
    expect(out.match(/<canvas/g)).toHaveLength(3);
    expect(out.match(/aria-hidden="true"/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('shows nothing animated under reduced motion: the plain line', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const out = html(41);
    expect(out).toContain('Done in 41.0 s');
    expect(out).not.toMatch(/hatch-/);
    expect(out).not.toContain('<canvas');
    expect(out).toContain('role="status"');
  });
});
