import { act, createElement } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphCard } from '../src/interaction/card';
import { FakeEvent, type FakeNode } from './fake-dom';
import { fakePage } from './mounted-page';

/*
 * The graph card in a running page, used with a mouse, two fingers, its buttons and the keyboard. The fake page lays
 * nothing out, so the drawing keeps the size it has before it is measured, 640 by 333, with its corner at 0, 0.
 */

const page = fakePage();
const { CardView } = await import('../web/src/views/CardView');

const GRAPH: GraphCard = { kind: 'graph', formulas: ['sin(x)', 'x^2/4'], x: [-5, 5], y: [-2, 2] };
const show = (card: GraphCard = GRAPH) => page.show(createElement(CardView, { card, slot: { place: 'answer' } }));
const one = (selector: string): FakeNode => {
  const found = page.win.document.querySelector(selector);
  if (!found) throw new Error(`no ${selector}`);
  return found;
};
const all = (selector: string) => page.win.document.querySelectorAll(selector);
const drawing = () => one('.card-graph-view');
/** The lines of the legend's swatches, or those of the drawing. */
const curvesIn = (part: '.card-graph-key' | '.card-graph-view') => one(part).querySelectorAll('.card-graph-curve');
const paths = () => curvesIn('.card-graph-view').map((path) => path.getAttribute('d') ?? '');
const numbers = () => all('.card-graph-number').map((label) => label.textContent);
const status = () => one('p[role="status"]').textContent;
const tip = () => all('.card-graph-tip').map((box) => box.textContent)[0];

/** Sends the drawing an event with the fields of a pointer, a wheel or fingers. */
async function send(type: string, fields: Record<string, unknown> = {}) {
  const event = Object.assign(
    new FakeEvent(type),
    { pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0 },
    fields,
  );
  await act(async () => void drawing().dispatchEvent(event));
  return event;
}
const hover = (clientX: number, fields = {}) => send('pointermove', { clientX, clientY: 50, ...fields });

beforeEach(async () => {
  await show();
  Object.assign(drawing(), { setPointerCapture: vi.fn() });
});
afterEach(() => page.close());
afterAll(() => vi.unstubAllGlobals());

/** What a drawing's parts are, from the lowest up. */
const layers: (string | null)[] = ['card-graph-halo', 'card-graph-curve', 'card-graph-number'];

describe('a graph on the page', () => {
  it('draws a line for each formula, each dashed its own way in the legend too', async () => {
    await show({ ...GRAPH, formulas: ['x', 'x+1', 'x-1', '-x'] });
    const looks = (part: Parameters<typeof curvesIn>[0]) =>
      curvesIn(part).map((path) => `${path.getAttribute('data-curve')} ${path.getAttribute('stroke-dasharray')}`);
    expect(new Set(looks('.card-graph-view').map((look) => look.slice(2))).size).toBe(4);
    expect(looks('.card-graph-key')).toEqual(looks('.card-graph-view'));
  });

  it('draws a curve of separate points as dots in its colour', async () => {
    await show({ ...GRAPH, formulas: ['x', 'x!'] });
    const [dots, ...more] = all('.card-graph-points');
    expect(more).toEqual([]);
    expect(dots.getAttribute('data-curve')).toBe('1');
    expect(dots.getAttribute('d')?.match(/M/g)).toHaveLength(3);
    expect(dots.getAttribute('stroke-dasharray')).toBeNull();
  });

  it('draws the numbers over the curves, and their halos under them, where they look like no gap in a line', () => {
    const order = drawing()
      .querySelectorAll('.card-graph-halo, .card-graph-curve, .card-graph-number')
      .map((node) => node.getAttribute('class'));
    expect([...new Set(order)]).toEqual(layers);
    expect(order).toEqual([...order].sort((a, b) => layers.indexOf(a) - layers.indexOf(b)));
  });

  it('says what it shows to a screen reader, and hides the drawing from it', () => {
    expect(one('.tool-card').getAttribute('aria-label')).toBe('Graph of sin(x); x^2/4');
    expect(page.text()).toContain('sin(x), for x from -5 to 5: zeros near x = -3.142, 0 and 3.142');
    for (const part of drawing().childNodes) expect(part.getAttribute('aria-hidden')).toBe('true');
    const keys = page.win.document.getElementById(drawing().getAttribute('aria-describedby') ?? '');
    expect(keys?.textContent).toMatch(/^Arrow keys move the graph/);
  });

  it('zooms and goes back with its buttons, and says the range it shows', async () => {
    const before = paths();
    const reset = () => page.controls('Reset view')[0];
    expect(reset().hasAttribute('disabled') || reset().getAttribute('aria-disabled') === 'true').toBe(true);
    await page.press('Zoom in');
    expect(status()).toBe('x from -2.5 to 2.5, y from -1 to 1');
    expect(paths()).not.toEqual(before);
    await page.press('Zoom out');
    await page.press('Zoom out');
    expect(status()).toBe('x from -10 to 10, y from -4 to 4');
    await page.press('Reset view');
    expect(paths()).toEqual(before);
  });

  it('stops offering a zoom that can go no further', async () => {
    await show({ ...GRAPH, x: [-1e6, 1e6] });
    const out = page.controls('Zoom out')[0];
    expect(out.hasAttribute('disabled') || out.getAttribute('aria-disabled') === 'true').toBe(true);
  });

  it('follows a drag past the slop, and shows no values while it does', async () => {
    const before = numbers();
    await hover(300);
    expect(tip()).toContain('sin(x)');
    await send('pointerdown', { clientX: 100, clientY: 100 });
    await hover(102, { clientY: 100, buttons: 1 });
    expect(numbers()).toEqual(before);
    await hover(420, { clientY: 100, buttons: 1 });
    expect(drawing().hasAttribute('data-dragging')).toBe(true);
    expect(tip()).toBeUndefined();
    // Half the width to the right, so x runs from -10 to 0.
    expect(numbers()).toContain('-8');
    expect(numbers()).not.toContain('4');
    await send('pointerup');
    expect(drawing().hasAttribute('data-dragging')).toBe(false);
  });

  it('leaves a plain wheel to the page, and zooms about the pointer with Ctrl or ⌘ held', async () => {
    const before = paths();
    expect((await send('wheel', { deltaY: 100 })).defaultPrevented).toBe(false);
    expect(paths()).toEqual(before);
    for (const held of ['ctrlKey', 'metaKey']) {
      expect((await send('wheel', { deltaY: -50, clientX: 320, clientY: 100, [held]: true })).defaultPrevented).toBe(
        true,
      );
    }
    expect(paths()).not.toEqual(before);
    await hover(320);
    expect(tip()).toMatch(/^x = 0/);
  });

  it('follows two fingers, and leaves one to the page', async () => {
    const before = paths();
    const finger = (clientX: number) => ({ clientX, clientY: 100 });
    expect((await send('touchstart', { touches: [finger(100)] })).defaultPrevented).toBe(false);
    expect((await send('touchmove', { touches: [finger(200)] })).defaultPrevented).toBe(false);
    expect(paths()).toEqual(before);
    expect((await send('touchstart', { touches: [finger(270), finger(370)] })).defaultPrevented).toBe(true);
    expect((await send('touchmove', { touches: [finger(220), finger(420)] })).defaultPrevented).toBe(true);
    await send('touchend', { touches: [] });
    expect(paths()).not.toEqual(before);
    expect(numbers()).not.toContain('4');
  });

  it('reads each curve under the pointer, with a dot on those in view, and stops when it leaves', async () => {
    await hover(320 + 64 * 4);
    expect(tip()).toBe('x = 4sin(x)-0.756802x^2/44');
    // x^2/4 is 4 there, above the top.
    expect(all('.card-graph-dot')).toHaveLength(1);
    await send('pointerout');
    expect(tip()).toBeUndefined();
    expect(all('.card-graph-crosshair')).toEqual([]);
  });

  it('keeps the values a finger asked for when it lifts, and drops them when the page scrolls instead', async () => {
    await send('pointerdown', { clientX: 320, pointerType: 'touch' });
    await send('pointerup', { clientX: 320, pointerType: 'touch' });
    await send('pointerout', { pointerType: 'touch' });
    expect(tip()).toMatch(/^x = 0/);
    await send('pointercancel', { pointerType: 'touch' });
    expect(tip()).toBeUndefined();
  });

  it('says there is no value where a curve has none', async () => {
    await show({ ...GRAPH, formulas: ['sqrt(x)'] });
    await hover(100);
    expect(tip()).toMatch(/sqrt\(x\)no value$/);
  });

  it('does all of it by the keyboard', async () => {
    await act(async () => drawing().focus());
    const before = paths();
    for (const [key, shown] of [
      ['ArrowRight', 'x from -4 to 6, y from -2 to 2'],
      ['ArrowLeft', 'x from -5 to 5, y from -2 to 2'],
      ['+', 'x from -2.5 to 2.5, y from -1 to 1'],
      ['-', 'x from -5 to 5, y from -2 to 2'],
    ]) {
      expect((await page.key(key)).defaultPrevented, key).toBe(true);
      expect(status(), key).toBe(shown);
    }
    await page.key('+');
    await page.key('0');
    expect(paths()).toEqual(before);
    expect((await page.key('Tab')).defaultPrevented).toBe(false);
  });

  it('reads values by the keyboard, and Escape puts them away before it leaves the graph', async () => {
    await act(async () => drawing().focus());
    const shift = async (key: string) => {
      const event = new FakeEvent('keydown', { key, shiftKey: true });
      await act(async () => void drawing().dispatchEvent(event));
      return event;
    };
    expect((await shift('ArrowRight')).defaultPrevented).toBe(true);
    expect(status()).toBe('x = 0: sin(x) is 0, x^2/4 is 0');
    await shift('ArrowRight');
    expect(status()).toBe('x = 0.1: sin(x) is 0.0998334, x^2/4 is 0.0025');
    expect(tip()).toMatch(/^x = 0.1/);
    await shift('ArrowLeft');
    await shift('ArrowLeft');
    expect(tip()).toMatch(/^x = -0.1/);
    // Zoomed by its own key, which needs Shift on many keyboards, it stays.
    await shift('+');
    expect(tip()).toMatch(/^x = -0.1/);
    await page.key('Escape');
    expect(tip()).toBeUndefined();
    expect(page.win.document.activeElement).toBe(drawing());
    await page.key('Escape');
    expect(page.win.document.activeElement).not.toBe(drawing());
    expect(status()).toBe('');
  });
});
