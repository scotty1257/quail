import { describe, expect, it } from 'vitest';
import { countText, MAX_MATCHES, stepMatch } from '../web/src/find';
import { inPage } from './terminal-harness';

/*
 * The Quail app's Find, in a real page: the bar itself, driven as the menu and the keyboard drive it, over a page
 * shaped like quail's (a sidebar, a main area that scrolls).
 */

const ENTRY = {
  stdin: {
    contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { FindBar } from './web/src/views/Find';
      export { findMatches } from './web/src/find';
      export function start(desktop) {
        const at = document.createElement('div');
        document.body.append(at);
        createRoot(at).render(createElement(FindBar, { desktop }));
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
};

const BODY = `
  <nav>needle in the sidebar</nav>
  <div role="main" style="height:300px;overflow-y:auto">
    <p id="one">A Needle in <b>bold nee</b>dle, straight on.</p>
    <p>nee</p><p>dle</p>
    <p hidden>needle</p>
    <p><span class="sr-only">needle</span><span aria-hidden="true">needle</span></p>
    <div style="height:900px"></div>
    <p id="far">the last   needle</p>
    <textarea id="box">needle</textarea>
  </div>`;

/** Sends menu commands, types and presses keys, and reads what the bar and the highlights say. */
const HELPERS = `
  const fns = new Set();
  T.start({ onCommand: (fn) => { fns.add(fn); return () => fns.delete(fn); } });
  const menu = async (kind) => { for (const fn of fns) fn({ kind }); await wait(); };
  const main = document.querySelector('[role="main"]');
  const bar = () => document.querySelector('[role="search"]');
  const count = () => bar()?.querySelector('[role="status"]').textContent;
  const type = async (text) => {
    const input = bar().querySelector('input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
  };
  const outside = [];
  document.addEventListener('keydown', (e) => outside.push(e.key));
  const press = async (key, o = {}) => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...o }));
    await wait();
  };
  const current = () => [...(CSS.highlights.get('quail-find-current') ?? [])].map((r) => r.toString()).join('|');
  await wait();`;

const page = (script: string) => inPage({ entry: ENTRY, body: BODY, script: `${HELPERS}\n${script}` });

describe('the count and the steps', () => {
  it('says where you are, that there is nothing, or nothing at all before you type', () => {
    expect(countText('needle', 2, 12)).toBe('3 of 12');
    expect(countText('needle', -1, 0)).toBe('No matches');
    expect(countText('  ', -1, 0)).toBe('');
    expect(countText('e', 0, MAX_MATCHES)).toBe('1 of 2000+');
  });

  it('goes round at either end', () => {
    expect([stepMatch(2, 1, 3), stepMatch(0, -1, 3), stepMatch(-1, 1, 0)]).toEqual([0, 2, -1]);
  });
});

describe.runIf(process.platform === 'darwin')('the find bar', () => {
  it('counts what the page shows, not the sidebar, its own box, hidden text or words in two blocks', async () => {
    const got = await page(`
      await menu('find');
      const focused = document.activeElement === bar().querySelector('input');
      await type('needle');
      const first = { count: count(), current: current(), all: CSS.highlights.get('quail-find').size };
      await type('LAST NEEDLE');
      const spaced = count();
      await type('a.b(');
      return { focused, first, spaced, none: count(), left: CSS.highlights.size };
    `);
    expect(got.focused).toBe(true);
    expect(got.first).toEqual({ count: '1 of 3', current: 'Needle', all: 3 });
    expect(got.spaced).toBe('1 of 1');
    expect(got.none).toBe('No matches');
    expect(got.left).toBe(0);
  }, 60_000);

  it('goes on with Enter and Find Next, back with Shift+Enter and Find Previous, and scrolls to the match', async () => {
    const got = await page(`
      await menu('find');
      await type('needle');
      const seen = [count()];
      const top = main.scrollTop;
      await press('Enter'); seen.push(count());
      await menu('findNext'); seen.push(count());
      const far = document.getElementById('far').getBoundingClientRect();
      const box = main.getBoundingClientRect();
      const inView = far.top >= box.top && far.bottom <= box.bottom;
      await menu('findNext'); seen.push(count());
      await menu('findPrevious'); seen.push(count());
      await press('Enter', { shiftKey: true }); seen.push(count());
      return { seen, top, inView, outside };
    `);
    expect(got.seen).toEqual(['1 of 3', '2 of 3', '3 of 3', '1 of 3', '3 of 3', '2 of 3']);
    expect(got.top).toBe(0);
    expect(got.inView).toBe(true);
    // The keys it took reached nothing else on the page.
    expect(got.outside).toEqual([]);
  }, 60_000);

  it('closes on Escape, which nothing else sees, gives the keyboard back, and Find Next opens it on the same phrase', async () => {
    const got = await page(`
      const box = document.getElementById('box');
      box.focus({ preventScroll: true });
      await menu('find');
      await type('needle');
      await press('Escape');
      const closed = { bar: bar() === null, back: document.activeElement === box, marks: CSS.highlights.size, outside };
      await menu('findNext');
      return { closed, again: count(), phrase: bar().querySelector('input').value };
    `);
    expect(got.closed).toEqual({ bar: true, back: true, marks: 0, outside: [] });
    expect(got.phrase).toBe('needle');
    expect(got.again).toBe('1 of 3');
  }, 60_000);

  it('follows the page as it changes, staying on the same match and not scrolling', async () => {
    const got = await page(`
      await menu('find');
      await type('needle');
      await press('Enter');
      const before = { count: count(), top: main.scrollTop };
      const added = document.createElement('p');
      added.textContent = 'a needle above';
      main.prepend(added);
      await wait(); await wait();
      const after = { count: count(), top: main.scrollTop, current: current() };
      main.replaceChildren('nothing here');
      await wait(); await wait();
      return { before, after, gone: count() };
    `);
    expect(got.before).toEqual({ count: '2 of 3', top: 0 });
    expect(got.after).toMatchObject({ count: '3 of 4', current: 'needle' });
    expect(got.gone).toBe('No matches');
  }, 60_000);
});
