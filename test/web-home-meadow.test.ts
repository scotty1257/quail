import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopBridge } from '../web/src/desktop';
import { MEADOW_PX, type MeadowFrame } from '../web/src/pixel/meadow';
import type { Request } from '../web/src/views/page';
import { declaredAtTop, lengthPx, tokenValue } from './css';
import { FakeEvent, FakeNode, installFakeWindow } from './fake-dom';

/*
 * The meadow on home: the canvas behind the page, what the component hands the scene as the page runs (the clock, the
 * size, the pointer, a send), and that it holds still under Reduce Motion. The fake document lays nothing out, so the
 * tests give the page's parts their edges, and keep every frame the scene is asked for.
 */

const seen = vi.hoisted(() => ({
  frames: [] as unknown[],
  send: undefined as ((text: string, images: string[]) => Promise<void>) | undefined,
}));

vi.mock('../web/src/pixel/meadow', async (original) => {
  const real = await original<typeof import('../web/src/pixel/meadow')>();
  const drawMeadow: typeof real.drawMeadow = (frame, put) => {
    seen.frames.push(frame);
    real.drawMeadow(frame, put);
  };
  return { ...real, drawMeadow };
});
vi.mock('../web/src/views/Composer', () => ({
  Composer: (props: { onSend: NonNullable<typeof seen.send> }) => {
    seen.send = props.onSend;
    return null;
  },
}));
vi.mock('../web/src/views/ModelPicker', async (original) => ({
  ...(await original<typeof import('../web/src/views/ModelPicker')>()),
  ModelPicker: () => null,
}));

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';
const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let HomePage: typeof import('../web/src/views/Home').HomePage;
let HomeMeadow: typeof import('../web/src/views/HomeMeadow').HomeMeadow;
let background: typeof import('../web/src/homebackground');
let theme: typeof import('../web/src/theme');

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ HomePage } = await import('../web/src/views/Home'));
  ({ HomeMeadow } = await import('../web/src/views/HomeMeadow'));
  background = await import('../web/src/homebackground');
  theme = await import('../web/src/theme');
});
afterAll(() => {
  vi.unstubAllGlobals();
});

/** The frames the scene was asked for, oldest first, and the newest. */
const frames = () => seen.frames as MeadowFrame[];
const latest = () => frames().at(-1) as MeadowFrame;

/** The page's parts by class, in CSS pixels: 1020 by 810, starting 200 from the window's left. */
let edges: Record<string, [left: number, top: number, right: number, bottom: number]>;
/** What the canvas holds: a clear empties it. */
let painted: { color: string; alpha: number }[];
let clock: number;
let pending: Map<number, () => void>;
let asked: number;
let reduced: boolean;
let motionListeners: Set<() => void>;
let resized: Set<() => void>;

/** Moves the clock on and runs the animation frame that is due, `times` times. */
async function step(ms = 34, times = 1) {
  for (let i = 0; i < times; i++) {
    clock += ms;
    const due = [...pending.values()];
    pending.clear();
    await act(async () => {
      for (const fn of due) fn();
    });
  }
}
async function setReduced(next: boolean) {
  reduced = next;
  await act(async () => {
    for (const fn of [...motionListeners]) fn();
  });
}

beforeEach(() => {
  seen.frames = [];
  painted = [];
  clock = performance.now() + 5000;
  pending = new Map();
  asked = 0;
  reduced = false;
  motionListeners = new Set();
  resized = new Set();
  edges = {
    'home-stage': [200, 0, 1220, 810],
    'home-bird': [380, 258, 460, 322],
    'home-compose': [380, 400, 1040, 545],
  };
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
    pending.set(++asked, fn);
    return asked;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query === REDUCE_MOTION && reduced;
    },
    addEventListener: (_: string, fn: () => void) => motionListeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => motionListeners.delete(fn),
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(readonly fire: () => void) {}
      observe() {
        resized.add(this.fire);
      }
      disconnect() {
        resized.delete(this.fire);
      }
    },
  );
  vi.spyOn(FakeNode.prototype, 'getBoundingClientRect').mockImplementation(function (this: FakeNode) {
    const name = this.className === 'home-meadow' ? 'home-stage' : this.className.split(' ')[0];
    const [left, top, right, bottom] = edges[name] ?? [0, 0, 0, 0];
    return { x: left, y: top, left, top, right, bottom, width: right - left, height: bottom - top };
  });
  const context = {
    fillStyle: '',
    globalAlpha: 1,
    clearRect: () => {
      painted = [];
    },
    fillRect: () => painted.push({ color: context.fillStyle, alpha: context.globalAlpha }),
  };
  vi.spyOn(FakeNode.prototype, 'getContext').mockImplementation(() => context);
  theme.setTheme('dark');
});

const mounted: { root: Root; node: FakeNode }[] = [];
async function mount(element: ReturnType<typeof createElement>) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  await act(async () => root.render(element));
  return { root, node };
}
async function unmountAll() {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
}
afterEach(async () => {
  await unmountAll();
  background.setHomeBackground(true, undefined);
  theme.setTheme('system');
  vi.restoreAllMocks();
});

/** The meadow in a page of a bird and a composer, as home has it. */
const stage = (sending = false) =>
  createElement(
    'div',
    { className: 'home-stage' },
    createElement(HomeMeadow, { sending }),
    createElement(
      'div',
      { className: 'home' },
      createElement('h1', { className: 'sr-only' }),
      createElement('div', { className: 'home-bird' }),
      createElement('div', { className: 'home-compose' }),
    ),
  );
const move = (clientX: number, clientY: number) =>
  act(async () => void win.dispatchEvent(Object.assign(new FakeEvent('pointermove'), { clientX, clientY })));

const request = ((method: string) => {
  if (method === 'session.live') return Promise.resolve({ roots: ['/work'], sessions: [] });
  if (method === 'projects.list') return Promise.resolve({ projects: [] });
  return new Promise(() => {});
}) as Request;

describe('the canvas on home', () => {
  const html = () => renderToStaticMarkup(createElement(HomePage, { request, onStart: async () => {} }));

  it('is one, first in the page and hidden from screen readers, and gone when the background is off', async () => {
    const start = '<div class="home-stage"><canvas class="home-meadow" aria-hidden="true"></canvas><div class="home" ';
    expect(html().startsWith(start)).toBe(true);
    expect(html().match(/<canvas/g)).toHaveLength(1);
    background.setHomeBackground(false, undefined);
    expect(html().startsWith('<div class="home-stage"><div class="home" ')).toBe(true);
    expect(html()).not.toContain('<canvas');
  });

  it('comes and goes with the switch while home is open, and the page under it stays', async () => {
    const { node } = await mount(createElement(HomePage, { request, onStart: async () => {} }));
    const home = node.querySelector('.home');
    expect(node.querySelectorAll('.home-meadow')).toHaveLength(1);
    await act(async () => background.setHomeBackground(false, undefined));
    expect(node.querySelectorAll('.home-meadow')).toHaveLength(0);
    const drawn = frames().length;
    await step(34, 3);
    expect(frames()).toHaveLength(drawn);
    await act(async () => background.setHomeBackground(true, undefined));
    expect(node.querySelectorAll('.home-meadow')).toHaveLength(1);
    expect(node.querySelector('.home')).toBe(home);
  });

  it('gusts as a message is sent, and again on the next send after one that failed', async () => {
    const starts: { fail: (e: Error) => void }[] = [];
    const onStart = () => new Promise<void>((_, fail) => void starts.push({ fail }));
    await mount(createElement(HomePage, { request, onStart }));
    await act(async () => {
      await Promise.resolve();
    });
    await step();
    expect(latest().sinceSend).toBeUndefined();
    for (let i = 0; i < 2; i++) {
      let failed: Promise<unknown> | undefined;
      await act(async () => {
        failed = seen.send?.('hi', []).catch((e: Error) => e.message);
      });
      expect(starts).toHaveLength(i + 1);
      expect(latest().sinceSend).toBe(0);
      await act(async () => {
        starts[i].fail(new Error('No model.'));
        await failed;
      });
      // The birds are let back by the same clock, whatever became of the send.
      await step(3000, 2);
      expect(latest().sinceSend).toBeGreaterThan(5);
    }
  });
});

describe('the meadow as the page runs', () => {
  it('draws the page in art pixels, kept clear of the words, on a canvas of that size', async () => {
    const { node } = await mount(stage());
    expect(latest()).toMatchObject({ width: 340, height: 270, theme: 'dark' });
    expect(latest().words).toEqual({ left: 58, top: 84, right: 282, bottom: 184 });
    expect(node.querySelector('canvas')).toMatchObject({ width: 340, height: 270 });
    expect(painted.length).toBeGreaterThan(100);
    // Glows are laid over, not solid: the scene's alpha reaches the canvas.
    expect(painted.some((r) => r.alpha < 1)).toBe(true);
  });

  it('follows the clock at 30 frames a second at most', async () => {
    await mount(stage());
    const before = { time: latest().time, count: frames().length };
    await step(1000 / 120, 120);
    expect(latest().time - before.time).toBeCloseTo(1, 1);
    expect(frames().length - before.count).toBeLessThanOrEqual(31);
    expect(frames().length - before.count).toBeGreaterThan(25);
  });

  it('draws at once, without waiting for a frame, when the page or its words change size', async () => {
    reduced = true;
    await mount(stage());
    edges['home-stage'] = [200, 0, 590, 760];
    edges['home-compose'] = [215, 400, 575, 640];
    for (const fire of resized) fire();
    expect(latest()).toMatchObject({ width: 130, height: 254, words: { bottom: 216 } });
    edges['home-compose'] = [215, 400, 575, 700];
    for (const fire of resized) fire();
    expect(latest().words?.bottom).toBe(236);
  });

  it('draws nothing on a page with no size, and does not throw', async () => {
    edges = {};
    await mount(stage());
    await step();
    expect(latest()).toMatchObject({ width: 0, height: 0, words: undefined });
    expect(painted).toEqual([]);
  });

  it('takes the new theme at once, while still too', async () => {
    reduced = true;
    await mount(stage());
    await act(async () => theme.setTheme('light'));
    expect(latest().theme).toBe('light');
    await act(async () => theme.setTheme('dark'));
    expect(latest().theme).toBe('dark');
  });

  it('eases towards the pointer, in art pixels from its own corner, and lets go when it leaves', async () => {
    await mount(stage());
    await step();
    expect(latest().pointer).toBeUndefined();
    await move(500, 750);
    await step();
    const first = latest().pointer;
    expect(first).toMatchObject({ x: 100, y: 250 });
    expect(first?.strength).toBeGreaterThan(0);
    expect(first?.strength).toBeLessThan(0.5);
    await step(34, 60);
    expect(latest().pointer?.strength).toBeGreaterThan(0.95);
    await move(800, 750);
    await step();
    expect(latest().pointer?.x).toBeGreaterThan(100);
    expect(latest().pointer?.x).toBeLessThan(200);
    // Over the sidebar: outside the page.
    await move(100, 750);
    await step(34, 90);
    expect(latest().pointer).toBeUndefined();
    await move(500, 750);
    await step(34, 60);
    expect(latest().pointer).toBeDefined();
    // Out of the window, or a finger lifted: no element is next.
    await act(async () => void win.dispatchEvent(new FakeEvent('pointerout')));
    await step(34, 90);
    expect(latest().pointer).toBeUndefined();
  });

  it('starts a new gust each time a send begins', async () => {
    const { root } = await mount(stage(false));
    const send = (sending: boolean) => act(async () => root.render(stage(sending)));
    await step();
    expect(latest().sinceSend).toBeUndefined();
    await send(true);
    expect(latest().sinceSend).toBe(0);
    await step(1000);
    expect(latest().sinceSend).toBeCloseTo(1, 1);
    await send(false);
    await step(1000);
    expect(latest().sinceSend).toBeCloseTo(2, 1);
    await send(true);
    expect(latest().sinceSend).toBe(0);
  });

  it('holds one still picture under Reduce Motion: no frame asked for, no pointer, no gust', async () => {
    reduced = true;
    const { root } = await mount(stage(false));
    await move(500, 750);
    await act(async () => root.render(stage(true)));
    expect(asked).toBe(0);
    for (const f of frames()) expect(f).toMatchObject({ time: 0, pointer: undefined, sinceSend: undefined });
    expect(painted.length).toBeGreaterThan(100);
  });

  it('stops and starts as Reduce Motion is turned on and off', async () => {
    await mount(stage());
    await move(500, 750);
    await step(34, 10);
    expect(latest().time).toBeGreaterThan(0);
    await setReduced(true);
    expect(latest()).toMatchObject({ time: 0, pointer: undefined });
    expect(pending.size).toBe(0);
    await setReduced(false);
    await step();
    expect(latest().time).toBeGreaterThan(0);
  });

  it('leaves nothing listening once home has gone', async () => {
    const listening = new Map<string, number>();
    const count = (by: number) => (type: string) => void listening.set(type, (listening.get(type) ?? 0) + by);
    const add = win.addEventListener.bind(win);
    const remove = win.removeEventListener.bind(win);
    vi.spyOn(win, 'addEventListener').mockImplementation((...args) => {
      count(1)(args[0]);
      add(...args);
    });
    vi.spyOn(win, 'removeEventListener').mockImplementation((...args) => {
      count(-1)(args[0]);
      remove(...args);
    });
    await mount(stage());
    expect(listening.get('pointermove')).toBe(1);
    await unmountAll();
    expect(listening.get('pointermove')).toBe(0);
    expect(listening.get('pointerout')).toBe(0);
    expect(resized.size).toBe(0);
    expect(pending.size).toBe(0);
    expect(motionListeners.size).toBe(0);
  });
});

describe("the meadow's place on the page", () => {
  const top = (selector: string, property: string) => declaredAtTop(selector, property);

  it('lies behind everything and lets every press through', () => {
    expect(top('.home-meadow', 'pointer-events')).toBe('none');
    expect(top('.home-meadow', 'position')).toBe('absolute');
    expect(top('.home-meadow', 'z-index')).toBe('-1');
    // Behind home, not behind the main area's own fill.
    expect(top('.home-stage', 'isolation')).toBe('isolate');
    expect(top('.home-stage', 'position')).toBe('relative');
  });

  it('is drawn at the size the scene counts in', () => {
    expect(lengthPx(top('.home-meadow', '--quail-pixel') ?? '')).toBe(MEADOW_PX);
    expect(top('.home-meadow', 'inline-size')).toContain('var(--meadow-w)');
    expect(top('.home-meadow', 'block-size')).toContain('var(--meadow-h)');
    expect(top('.home-meadow', 'image-rendering')).toBe('pixelated');
  });

  it('fills the main area to its edges, adds no scroll, and leaves the column where it was', () => {
    // What the margin takes from the main area's padding (Shell's contentPadding, 4) the padding gives back.
    expect(lengthPx(top('.home-stage', 'padding') ?? '')).toBe(lengthPx(tokenValue('spacing-4') ?? ''));
    expect(top('.home-stage', 'margin')).toBe('calc(-1 * var(--spacing-4))');
    // On an iPhone the main area also pads its foot by the home indicator, which the stage reaches under too.
    const foot = 'calc(var(--spacing-4) + env(safe-area-inset-bottom))';
    expect(top('.home-stage', '--home-stage-foot')).toBe(foot);
    expect(top('.home-stage', 'margin-block-end')).toBe('calc(-1 * var(--home-stage-foot))');
    expect(top('.home-stage', 'padding-block-end')).toBe('var(--home-stage-foot)');
    expect(top('.home-stage', 'min-block-size')).toBe('calc(100% + var(--spacing-4) + var(--home-stage-foot))');
    // The canvas is up to two pixels past the edge, rounded up to whole art pixels.
    expect(top('.home-stage', 'overflow')).toBe('clip');
  });

  it('stands beside the terminal, in the row home stood in', () => {
    const terminal = { open: async () => ({ ok: true, id: 't' }), resize: () => {}, close: () => {} };
    vi.stubGlobal('quailDesktop', { onCommand: () => () => {}, terminal } as unknown as DesktopBridge);
    const out = renderToStaticMarkup(createElement(HomePage, { request, onStart: async () => {} }));
    vi.stubGlobal('quailDesktop', undefined);
    expect(out).toMatch(/^<div class="conversation-only"><div class="home-stage"><canvas/);
    expect(top('.conversation-row > .home-stage', 'flex')).toBe('1 1 0');
    expect(top('.conversation-row.stacked > .home-stage', 'min-block-size')).toBe('0');
    // Stacked, home scrolls over a meadow that stays put, and the terminal under it is not covered.
    expect(top('.conversation-row.stacked > .home-stage > .home', 'overflow-y')).toBe('auto');
    expect(top('.conversation-row.stacked > .home-stage', 'margin-block-end')).toBe('0');
    expect(top('.conversation-row.stacked > .home-stage', 'padding-block-end')).toBe('0');
  });
});
