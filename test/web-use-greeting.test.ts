import { PassThrough } from 'node:stream';
import { render, Text } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { GREETING_KEY, GREETINGS, greeting } from '../web/src/greeting';
import { type GreetingEnv, useGreeting } from '../web/src/useGreeting';

/** A local time on one day, so the hour is the same in any time zone. */
const at = (hour: number, minute = 0, ms = 0) => new Date(2026, 11, 13, hour, minute, 0, ms);
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** A moment in `hour` whose greeting is tied to a part of the day (or, with `tied` false, is good for any hour). */
function momentWith(hour: number, tied: boolean): Date {
  for (let ms = 0; ms < 1000; ms++) {
    const moment = at(hour, 0, ms);
    if ((GREETINGS[greeting(moment).index].when !== undefined) === tied) return moment;
  }
  throw new Error('no such moment');
}

/**
 * The hook, run for real. React's hooks do not care which renderer hosts them, and the tests have no browser, so Ink
 * hosts a one-line component: its effects run and it re-renders, which a static render never does.
 */
/** Hosts the hook: each render notes the line it returned. */
function Probe({ env, shown, tick }: { env: GreetingEnv; shown: string[]; tick: number }) {
  const text = useGreeting(env);
  shown.push(text);
  return createElement(Text, null, `${tick} ${text}`);
}

function mount(start: Date, stored?: string) {
  const store = new Map<string, string>(stored === undefined ? [] : [[GREETING_KEY, stored]]);
  const writes: string[] = [];
  const state = { now: start, wake: undefined as (() => void) | undefined, stops: 0 };
  const env: GreetingEnv = {
    now: () => state.now,
    storage: () => ({
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        writes.push(value);
        store.set(key, value);
      },
    }),
    onReturn(wake) {
      state.wake = wake;
      return () => {
        state.stops++;
      };
    },
  };
  const shown: string[] = [];
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 120;
  stdout.rows = 10;
  const app = render(createElement(Probe, { env, shown, tick: 0 }), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
  });
  let tick = 0;
  return {
    state,
    store,
    writes,
    shown,
    latest: () => shown.at(-1),
    rerender: () => app.rerender(createElement(Probe, { env, shown, tick: ++tick })),
    unmount: () => app.unmount(),
  };
}

describe('useGreeting', () => {
  it('chooses its line once and holds it while home re-renders, whatever the clock says', async () => {
    const start = momentWith(9, false);
    const home = mount(start);
    await wait();
    const first = home.latest();
    expect(first).toBe(greeting(start).text);
    // Typing, a picker, a later minute: every render after the first shows the same line.
    for (let minute = 1; minute <= 5; minute++) {
      home.state.now = new Date(start.getTime() + minute * 60_000 + minute);
      home.rerender();
    }
    await wait();
    expect(home.shown.length).toBeGreaterThan(3);
    expect(new Set(home.shown)).toEqual(new Set([first]));
    home.unmount();
  });

  it('remembers the line once it is shown, and never opens with the one this browser showed last', async () => {
    const start = at(14, 5);
    const usual = greeting(start);
    // With that very line remembered, home opens with another.
    const home = mount(start, String(usual.index));
    await wait();
    expect(home.latest()).not.toBe(usual.text);
    expect(home.latest()).toBe(greeting(start, usual.index).text);
    // Written once, after showing, however often home re-rendered.
    home.rerender();
    home.rerender();
    await wait();
    expect(home.writes).toEqual([String(greeting(start, usual.index).index)]);
    expect(home.store.get(GREETING_KEY)).toBe(home.writes[0]);
    home.unmount();
  });

  it('greets the new part of the day when home is come back to, and remembers that line too', async () => {
    const evening = momentWith(21, true);
    const home = mount(evening);
    await wait();
    const late = home.latest();
    expect(GREETINGS.find((g) => g.text === late)?.when).toBe('evening');
    // Back at the window a minute later: still evening, same line, nothing written again.
    home.state.now = new Date(evening.getTime() + 60_000);
    home.state.wake?.();
    await wait();
    expect(home.latest()).toBe(late);
    expect(home.writes).toHaveLength(1);
    // Back the next morning.
    home.state.now = at(8, 0, 7);
    home.state.wake?.();
    await wait();
    const morning = GREETINGS.find((g) => g.text === home.latest());
    expect(home.latest()).not.toBe(late);
    expect([undefined, 'morning']).toContain(morning?.when);
    expect(home.writes).toHaveLength(2);
    expect(GREETINGS[Number(home.writes[1])].text).toBe(home.latest());
    home.unmount();
  });

  it('leaves a line for any hour alone when home is come back to, and stops listening when home closes', async () => {
    const start = momentWith(23, false);
    const home = mount(start);
    await wait();
    const line = home.latest();
    home.state.now = at(8);
    home.state.wake?.();
    await wait();
    expect(home.latest()).toBe(line);
    expect(home.state.stops).toBe(0);
    home.unmount();
    await wait();
    expect(home.state.stops).toBe(1);
  });
});
