import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mix } from '../src/art/colour';
import { EGG_H, EGG_W, eggAngle, eggPixels, SPOT_COUNT } from '../src/art/egg';
import { SHIMMER_WIDTH, SPECKLE_STEPS, SPINNER, shimmerStep, TWINKLE } from '../src/art/motion';
import { FEATHERS_DARK, FEATHERS_LIGHT, SPRITE } from '../src/art/sprite';
import type { EventFrame } from '../web/src/connection';
import { Egg, eggRgba, speckleFor } from '../web/src/pixel/Egg';
import { FlowSpinner } from '../web/src/pixel/FlowSpinner';
import { frameAt, frameSubscriber, subscribeFrame, subscribeReduced } from '../web/src/pixel/frame';
import { QUAIL_DARK, QUAIL_LIGHT, shades } from '../web/src/pixel/quail';
import { Shimmer } from '../web/src/pixel/Shimmer';
import { Sprite } from '../web/src/pixel/Sprite';
import { iconSvg } from '../web/src/pixel/svg';
import { Twinkle } from '../web/src/pixel/Twinkle';
import { applyFrame, emptyConversation, isWorking } from '../web/src/store';
import { BirdAndEgg, ChatCorner } from '../web/src/views/Bird';

const ICON_PATH = join(__dirname, '..', 'web', 'icon.svg');
const ICON_BACKGROUND = '#1a1815';
/** `npm run icon` sets UPDATE_ICON=1 to rewrite web/icon.svg from the art module before the comparison. */
if (process.env.UPDATE_ICON === '1') writeFileSync(ICON_PATH, iconSvg(FEATHERS_DARK, ICON_BACKGROUND));

/** Every .tsx file under `dir`. */
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
  );

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

/** The rects of an svg's markup as { x, y, width, height, fill }. */
function rects(markup: string) {
  return [...markup.matchAll(/<rect ([^>]*?)\/?>/g)].map((m) => {
    const attr = (name: string) => new RegExp(`(?:^| )${name}="([^"]*)"`).exec(m[1])?.[1] ?? '';
    return { x: +attr('x'), y: +attr('y'), width: +attr('width'), height: +attr('height'), fill: attr('fill') };
  });
}

/** The copy a reader never hears: the aria-hidden half of a Shimmer. */
const hiddenCopy = (out: string) => /<span aria-hidden="true">(.*)<\/span><\/span>$/.exec(out)?.[1] ?? '';

describe("the quail's colours", () => {
  it('colours the bird as a California quail', () => {
    expect(FEATHERS_LIGHT).toEqual({
      k: '#2e2622',
      h: '#7d6b5b',
      w: '#fbf8f2',
      e: '#1b1614',
      f: '#1b1614',
      b: '#3a302a',
      g: '#5f7290',
      z: '#c8d2df',
      B: '#7f90a8',
      t: '#44536a',
      s: '#efe3cc',
      S: '#9a4b2c',
      l: '#3a302a',
    });
    expect(FEATHERS_DARK).toEqual({
      k: '#6b584a',
      h: '#9a8572',
      w: '#f4efe6',
      e: '#0f0d0c',
      f: '#0f0d0c',
      b: '#8a7a6c',
      g: '#7d90ad',
      z: '#d5dde8',
      B: '#9aabc3',
      t: '#5d6d86',
      s: '#e9dcc4',
      S: '#c0673f',
      l: '#8a7a6c',
    });
  });

  it('shades the large quail a step off its feathers', () => {
    for (const f of [FEATHERS_LIGHT, FEATHERS_DARK]) {
      const s = shades(f);
      expect(s.C).toBe(mix(f.B, '#ffffff', 0.2));
      expect(s.D).toBe(mix(f.B, '#000000', 0.2));
      expect(s.K).toBe(mix(f.k, '#000000', 0.2));
      expect(s.n).toBe(mix(f.h, '#ffffff', 0.2));
      expect(s.i).toBe(f.w);
      expect(s.j).toBe(mix(f.g, '#ffffff', 0.2));
      expect(s.p).toBe(mix(f.s, '#000000', 0.2));
    }
    expect(QUAIL_DARK.C).toBe(shades(FEATHERS_DARK).C);
    expect(QUAIL_LIGHT.S).toBe(FEATHERS_LIGHT.S);
  });
});

describe('the pixel components', () => {
  // A test that stubs a global (matchMedia) has it taken back even when it fails part way.
  afterEach(() => vi.unstubAllGlobals());

  it('Sprite repaints to the terminal sprite', () => {
    const out = html(createElement(Sprite));
    const grid = SPRITE.map((row) => Array.from(row, () => '.'));
    for (const r of rects(out)) for (let x = r.x; x < r.x + r.width; x++) grid[r.y][x] = r.fill;
    const expected = SPRITE.map((row) => Array.from(row, (ch) => (ch === '.' ? '.' : FEATHERS_DARK[ch])));
    expect(grid).toEqual(expected);
    expect(out).toContain('shape-rendering="crispEdges"');
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('viewBox="0 0 20 16"');
    expect(out).not.toContain('style=');
  });

  it('eggRgba is the egg as RGBA bytes: the shell opaque, the page showing through, only the speckles varying', () => {
    const full = eggRgba(false);
    expect(full).toHaveLength(EGG_W * EGG_H * 4);
    const px = eggPixels(eggAngle(0), false);
    const alpha = (b: Uint8ClampedArray) => Array.from(b).filter((_, i) => i % 4 === 3);
    expect(alpha(full)).toEqual(px.flat().map((c) => (c ? 255 : 0)));
    expect(alpha(full)).toContain(0);
    const y = px.findIndex((row) => row.some(Boolean));
    const x = px[y].findIndex(Boolean);
    const hex = px[y][x] as string;
    const o = (y * EGG_W + x) * 4;
    expect(Array.from(full.slice(o, o + 3))).toEqual([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
    // A bare egg has the same outline with no speckles; the light theme's shell is its own colour.
    const bare = eggRgba(false, 0);
    expect(Array.from(bare)).not.toEqual(Array.from(full));
    expect(alpha(bare)).toEqual(alpha(full));
    expect(Array.from(eggRgba(true))).not.toEqual(Array.from(full));
    expect(alpha(eggRgba(true))).toEqual(alpha(full));
    expect(Array.from(eggRgba(false, SPOT_COUNT))).toEqual(Array.from(full));
  });

  it('Egg is a 14 by 16 canvas hidden from screen readers, sized by the class it is given', () => {
    const out = html(createElement(Egg, { className: 'egg-md' }));
    expect(out).toBe(
      `<canvas class="pixel-egg egg-md" width="${EGG_W}" height="${EGG_H}" aria-hidden="true"></canvas>`,
    );
  });

  it('Shimmer lights the characters near its head and gives the words once to readers', () => {
    const text = 'abcdefghij';
    // The head's step for a frame, so that a pass of the word takes SHIMMER_PASS_MS: frame 7 is step 6 for ten letters.
    const frame6 = 7;
    expect(shimmerStep(frame6, 10)).toBe(6);
    const out = html(createElement(Shimmer, { text, frame: frame6 }));
    expect(out).toContain(`<span class="sr-only">${text}</span>`);
    const copy = hiddenCopy(out);
    const lit = [...copy.matchAll(/<span class="(shim-\d)">(.)<\/span>/g)].map((m) => [m[2], m[1]]);
    expect(SHIMMER_WIDTH).toBe(3);
    expect(lit).toEqual([
      ['a', 'shim-2'],
      ['b', 'shim-1'],
      ['c', 'shim-0'],
      ['d', 'shim-1'],
      ['e', 'shim-2'],
    ]);
    expect(copy.replace(/<[^>]+>/g, '')).toBe(text);
  });

  it('shimmerStep sweeps a word in 2.2 s whatever its length, as the head wraps once every length + 8 steps', () => {
    for (const length of [4, 9, 30]) {
      const ticks = Math.ceil(2200 / 120);
      expect(shimmerStep(0, length)).toBe(0);
      expect(shimmerStep(ticks, length)).toBeGreaterThanOrEqual(length + 7);
      expect(shimmerStep(ticks, length)).toBeLessThanOrEqual(length + 9);
    }
  });

  it("keeps the corner egg still, and every other egg but the busy line's", () => {
    const eggs = (node: unknown): { type: unknown; props: Record<string, unknown> }[] => {
      if (Array.isArray(node)) return node.flatMap(eggs);
      if (!node || typeof node !== 'object' || !('props' in node)) return [];
      const el = node as { type: unknown; props: { children?: unknown } & Record<string, unknown> };
      return [...(el.type === Egg ? [el] : []), ...eggs(el.props.children)];
    };
    for (const tree of [ChatCorner({}), ChatCorner({ over: true }), BirdAndEgg()]) {
      const found = eggs(tree);
      expect(found).toHaveLength(1);
      expect(found[0].props.mode).toBe('still');
    }
    // Any other place an egg is drawn (the nest, the sign-in card) says its mode too: only the busy line's moves.
    const uses = files(join(__dirname, '..', 'web', 'src')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/<Egg\b[^>]*>/g)].map((m) => [file.replace(/^.*web\/src\//, ''), m[0]]),
    );
    expect(uses.length).toBeGreaterThanOrEqual(4);
    for (const [file, tag] of uses) {
      expect(tag, file).toContain(file === 'views/BusyLine.tsx' ? 'mode="busy"' : 'mode="still"');
    }
  });

  it('starts a busy egg bare on the frame it mounts, whatever the page clock says, and clears it every cycle', () => {
    for (const start of [0, 5, 40, 1001]) {
      for (let step = 0; step < SPECKLE_STEPS; step++) expect(speckleFor(true, false, start + step, start)).toBe(step);
      expect(speckleFor(true, false, start + SPECKLE_STEPS, start)).toBe(0);
      expect(speckleFor(true, false, start + SPECKLE_STEPS + 3, start)).toBe(3);
    }
  });

  it('shows every speckle on a still egg and on a busy one under Reduce Motion, whatever the frame', () => {
    for (const frame of [0, 3, 22, 23, 500]) {
      expect(speckleFor(false, false, frame, 0)).toBe(SPOT_COUNT);
      expect(speckleFor(true, true, frame, 0)).toBe(SPOT_COUNT);
    }
  });

  it('useReducedMotion listens to the preference and lets go when the egg goes', () => {
    const listeners = new Set<() => void>();
    const media = {
      addEventListener: vi.fn((_: string, fn: () => void) => listeners.add(fn)),
      removeEventListener: vi.fn((_: string, fn: () => void) => listeners.delete(fn)),
    };
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => media),
    );
    const changed = vi.fn();
    const stop = subscribeReduced(changed);
    expect(listeners.size).toBe(1);
    for (const fn of listeners) fn();
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    expect(listeners.size).toBe(0);
  });

  it('Twinkle is the star at its frame, hidden from readers', () => {
    expect(html(createElement(Twinkle, { frame: 3 }))).toBe(
      `<span class="twinkle" aria-hidden="true">${TWINKLE[3]}</span>`,
    );
    expect(html(createElement(Twinkle, { frame: TWINKLE.length }))).toContain(`>${TWINKLE[0]}<`);
  });

  it('FlowSpinner is the braille frame, hidden or named', () => {
    expect(html(createElement(FlowSpinner, { frame: 7 }))).toBe(
      `<span aria-hidden="true" class="flow-spinner">${SPINNER[7]}</span>`,
    );
    expect(html(createElement(FlowSpinner, { frame: 7, label: 'Running' }))).toBe(
      // Named, its glyph is hidden inside, as Astryx's Spinner hides its drawing: the name alone is announced.
      `<span role="progressbar" aria-label="Running" class="flow-spinner"><span aria-hidden="true">${SPINNER[7]}</span></span>`,
    );
    expect(html(createElement(FlowSpinner, { frame: SPINNER.length }))).toContain(`>${SPINNER[0]}<`);
  });

  it('the app icon is the sprite on the page background', () => {
    expect(readFileSync(ICON_PATH, 'utf8')).toBe(iconSvg(FEATHERS_DARK, ICON_BACKGROUND));
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'web', 'manifest.webmanifest'), 'utf8'));
    expect(manifest.theme_color).toBe(ICON_BACKGROUND);
    expect(manifest.background_color).toBe(ICON_BACKGROUND);
  });
});

describe('the page clock', () => {
  it('frameAt is zero under reduced motion and a floor division otherwise', () => {
    expect(frameAt(99999, 110, true)).toBe(0);
    expect(frameAt(0, 110, false)).toBe(0);
    expect(frameAt(219, 110, false)).toBe(1);
    expect(frameAt(220, 110, false)).toBe(2);
  });

  /** requestAnimationFrame, cancelAnimationFrame and the reduced-motion query, faked so a test can step them. */
  let pending: Map<number, FrameRequestCallback>;
  let nextId: number;
  let reduced: boolean;
  let motionListeners: Set<() => void>;
  const step = () => {
    const due = [...pending.values()];
    pending.clear();
    for (const cb of due) cb(0);
  };

  beforeEach(() => {
    pending = new Map();
    nextId = 1;
    reduced = false;
    motionListeners = new Set();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      pending.set(nextId, cb);
      return nextId++;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return query === '(prefers-reduced-motion: reduce)' && reduced;
      },
      addEventListener: (_: string, fn: () => void) => motionListeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => motionListeners.delete(fn),
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('runs one animation-frame loop while anything listens, and stops with the last listener', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeFrame(a);
    const offB = subscribeFrame(b);
    expect(pending.size).toBe(1);
    step();
    step();
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(2);
    expect(pending.size).toBe(1);
    offA();
    step();
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(3);
    offB();
    expect(pending.size).toBe(0);
    expect(motionListeners.size).toBe(0);
  });

  it('stands still under reduced motion, and starts when the owner allows motion again', () => {
    reduced = true;
    const fn = vi.fn();
    const off = subscribeFrame(fn);
    expect(pending.size).toBe(0);
    reduced = false;
    for (const listener of [...motionListeners]) listener();
    expect(fn).toHaveBeenCalled();
    expect(pending.size).toBe(1);
    reduced = true;
    for (const listener of [...motionListeners]) listener();
    expect(pending.size).toBe(0);
    off();
  });

  it('leaves a row that is not live off the clock', () => {
    const off = frameSubscriber(false)(vi.fn());
    expect(pending.size).toBe(0);
    expect(motionListeners.size).toBe(0);
    off();
    expect(frameSubscriber(true)).toBe(subscribeFrame);
  });
});

describe('the pecking bird', () => {
  it('pecks only while the conversation on screen works', async () => {
    const { ShellHeading } = await import('../web/src/views/Shell');
    expect(html(createElement(ShellHeading, { working: true }))).toContain('bird-pecking');
    expect(html(createElement(ShellHeading, { working: false }))).not.toContain('bird-pecking');
    expect(html(createElement(ShellHeading, {}))).not.toContain('bird-pecking');
  });

  it('counts a turn as working only while no approval waits on the owner', () => {
    const at = (seq: number, controller: unknown) => ({ kind: 'event', sessionId: 's', seq, controller }) as EventFrame;
    const asked = { kind: 'approval.requested', tool: 'run_command', label: 'npm test', risk: 'exec' };
    let s = emptyConversation();
    expect(isWorking(undefined)).toBe(false);
    expect(isWorking(s)).toBe(false);
    s = applyFrame(s, at(1, { kind: 'turn.started', turnId: 't1', input: 'run the tests' }));
    expect(isWorking(s)).toBe(true);
    s = applyFrame(s, at(2, { ...asked, decisionId: 'd1', choices: ['yes', 'no'] }));
    expect(isWorking(s)).toBe(false);
    s = applyFrame(s, at(3, { kind: 'approval.answered', decisionId: 'd1', answer: 'yes' }));
    expect(isWorking(s)).toBe(true);
    s = applyFrame(s, at(4, { ...asked, decisionId: 'd2', choices: ['yes', 'no'] }));
    s = applyFrame(s, at(5, { kind: 'approval.expired', decisionId: 'd2' }));
    expect(isWorking(s)).toBe(true);
    s = applyFrame(s, at(6, { kind: 'turn.ended', turnId: 't1', outcome: 'done' }));
    expect(isWorking(s)).toBe(false);
  });

  it("takes the heading's bird's pecking from that, for the conversation on screen", () => {
    const main = readFileSync(join(__dirname, '..', 'web', 'src', 'main.tsx'), 'utf8');
    const working = main.slice(main.indexOf('const working ='), main.indexOf('const [saved'));
    expect(working).toContain('isWorking(conversations.get(openId))');
    expect(working).not.toContain('status.busy');
  });

  it('groups the head rows 0 to 8 in one g and leaves the body outside it', () => {
    const markup = html(createElement(Sprite, {}));
    const head = /<g class="sprite-head">(.*?)<\/g>/.exec(markup)?.[1] ?? '';
    expect(Math.max(...rects(head).map((r) => r.y))).toBe(8);
    expect(Math.min(...rects(markup.replace(head, '')).map((r) => r.y))).toBe(9);
  });

  it('times the peck and the hop from tokens, in whole steps (the hop is five holds)', () => {
    const theme = readFileSync(join(__dirname, '..', 'web', 'src', 'astryx.css'), 'utf8');
    const app = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8');
    expect(theme).toMatch(/--quail-peck:\s*1\.6s/);
    expect(theme).toMatch(/--quail-hop:\s*520ms/);
    expect(app).toMatch(/\.bird-pecking \.sprite-head\s*{[^}]*animation:[^;]*var\(--quail-peck\)[^;]*steps\(1\)/);
    expect(app).toMatch(/\.home-bird-hop \.pixel-quail\s*{[^}]*animation:[^;]*var\(--quail-hop\)[^;]*steps\(1\)/);
  });
});
