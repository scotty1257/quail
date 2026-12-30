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

const page = (script: string, body = BODY, css = '.find-bar { position: fixed; top: 0; right: 0; }') =>
  inPage({ entry: ENTRY, body, css, script: `${HELPERS}\n${script}` });

/** A conversation's shape: a scroller under the top bar, with the dock floating over its end, and the bar in place. */
const CONVERSATION = `
  <div role="main">
    <div class="scroller">
      <div class="lines">${Array.from({ length: 60 }, (_, i) => `<p>${i % 6 === 1 ? 'needle' : 'line'} ${i}</p>`).join('')}</div>
      <div class="dock"><p>needle in the dock</p></div>
    </div>
  </div>`;
const CONVERSATION_CSS = `
  body { margin: 0; }
  .find-bar { position: fixed; top: 48px; right: 16px; width: 384px; height: 38px; }
  .scroller { position: absolute; top: 48px; left: 0; right: 0; height: 500px; overflow-y: auto; }
  .scroller p { margin: 0; height: 30px; }
  .dock { position: sticky; bottom: 0; height: 150px; background: #fff; }`;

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

  it('keeps its place while the text it stands in streams, and Find Next goes on from there', async () => {
    const got = await page(`
      const text = document.getElementById('far').firstChild;
      text.data = 'needle one, needle two, needle three';
      await menu('find');
      await type('needle');
      await menu('findPrevious');
      const seen = [count()];
      // React gives a growing text node its whole new text, which drops every range in it to the node's start.
      for (const more of [' and', ' and needle four']) { text.data += more; await wait(); await wait(); seen.push(count()); }
      // Asked before the page has been read again: the step still goes on from where the reader stands.
      text.data += ', needle five';
      await new Promise((r) => setTimeout(r));
      for (const fn of fns) fn({ kind: 'findNext' });
      await wait(); await wait(); seen.push(count());
      return seen;
    `);
    expect(got).toEqual(['5 of 5', '5 of 5', '5 of 6', '6 of 7']);
  }, 60_000);

  it('keeps its place when the streamed text is drawn again in new elements', async () => {
    const got = await page(`
      const far = document.getElementById('far');
      far.textContent = 'needle one, needle two';
      await menu('find');
      await type('needle');
      await menu('findPrevious');
      const before = count();
      far.innerHTML = '<b>needle</b> one, <b>needle</b> two, needle three';
      await wait(); await wait();
      return [before, count()];
    `);
    expect(got).toEqual(['4 of 4', '4 of 5']);
  }, 60_000);

  it('starts again from what is in view when another conversation is opened', async () => {
    const got = await page(`
      const far = document.getElementById('far');
      far.textContent = 'needle one, needle two';
      await menu('find');
      await type('needle');
      await menu('findPrevious');
      const before = count();
      location.hash = 'another';
      far.innerHTML = '<b>needle</b> one, <b>needle</b> two, needle three';
      await wait(); await wait();
      return [before, count()];
    `);
    expect(got).toEqual(['4 of 4', '3 of 5']);
  }, 60_000);

  it('stops each match clear of the top bar, the bar itself and the dock, and leaves one already clear alone', async () => {
    const got = await page(
      `
      await menu('find');
      await type('needle');
      const scroller = document.querySelector('.scroller');
      const jumps = [];
      scroller.addEventListener('quail-reader-jump', () => jumps.push(count()));
      const dock = document.querySelector('.dock').getBoundingClientRect().top;
      const at = [];
      for (const kind of [...Array(9).fill('findNext'), ...Array(9).fill('findPrevious')]) {
        const was = scroller.scrollTop;
        await menu(kind);
        const [range] = CSS.highlights.get('quail-find-current');
        const box = range.getBoundingClientRect();
        at.push({ top: box.top, bottom: box.bottom, moved: scroller.scrollTop - was });
      }
      const end = scroller.scrollTop;
      await menu('findPrevious');
      const inDock = { text: current(), moved: scroller.scrollTop - end };
      return { at, dock, bar: bar().getBoundingClientRect().bottom, jumps: jumps.length, inDock };
      `,
      CONVERSATION,
      CONVERSATION_CSS,
    );
    // The first match is on the second line, which the page can't scroll any lower than it is.
    const clear = got.at.slice(0, 17);
    for (const m of clear) {
      expect(m.top).toBeGreaterThan(Math.max(got.bar, 48 + 48));
      expect(m.bottom).toBeLessThan(got.dock);
    }
    expect(clear.some((m: { moved: number }) => m.moved === 0)).toBe(true);
    // The transcript is told each move is the reader's, so a streaming reply doesn't pull it back to the end.
    expect(got.jumps).toBe(got.at.filter((m: { moved: number }) => m.moved !== 0).length);
    // The dock's own text is in view wherever the transcript is.
    expect(got.inDock.moved).toBe(0);
  }, 60_000);
});

/** A long conversation whose rows the browser leaves undrawn off screen, each taking 300px until it is drawn. */
const UNDRAWN = `<div role="main"><div class="scroller"><div class="lines">${Array.from(
  { length: 60 },
  (_, i) => `<section><p>${i === 30 ? 'needle' : 'line'} ${i}</p></section>`,
).join('')}</div></div></div>`;
const UNDRAWN_CSS = `
  body { margin: 0; } .find-bar { position: fixed; top: 0; right: 0; height: 38px; }
  .scroller { height: 600px; overflow-y: auto; } .scroller p { margin: 0; height: 900px; }
  section { content-visibility: auto; contain-intrinsic-block-size: auto 300px; }`;

describe.runIf(process.platform === 'darwin')('a match among rows not drawn yet', () => {
  it('stays in the part that shows once the rows around it take their real heights', async () => {
    const got = await page(
      `
      await menu('find');
      await type('needle');
      const [match] = CSS.highlights.get('quail-find-current');
      const { top, bottom } = match.getBoundingClientRect();
      return { count: count(), top, bottom };`,
      UNDRAWN,
      UNDRAWN_CSS,
    );
    expect(got.count).toBe('1 of 1');
    expect(got.top).toBeGreaterThanOrEqual(48);
    expect(got.bottom).toBeLessThanOrEqual(552);
  }, 60_000);
});

describe.runIf(process.platform === 'darwin')('looking after a match once it is revealed', () => {
  const LINES = `<div class="s">${Array.from({ length: 60 }, (_, i) => `<p id="p${i}">line ${i} needle</p>`).join('')}</div>`;
  /** How far the page moves by itself after `then` happens to a page with the match in line 30 just revealed. */
  const movedAfter = (then: string) =>
    inPage({
      entry: { stdin: { contents: `export * from './web/src/find';`, resolveDir: process.cwd(), loader: 'ts' } },
      body: LINES,
      css: 'body { margin: 0; } .s { height: 600px; overflow-y: auto; } p { margin: 0; height: 100px; }',
      script: `
        const s = document.querySelector('.s'), p = document.getElementById('p30');
        const match = document.createRange();
        match.setStart(p.firstChild, 8); match.setEnd(p.firstChild, 14);
        T.revealAndSettle(match);
        ${then}
        const at = s.scrollTop;
        await wait();
        return s.scrollTop - at;`,
    });

  it.each([
    ['its line is written anew', `p.replaceChildren('line 30 needle and more');`],
    ['its text grows', `p.firstChild.nodeValue = 'line 30 needle and more';`],
    [
      'its line is replaced',
      `p.replaceWith(Object.assign(document.createElement('p'), { textContent: 'line 30 needle' }));`,
    ],
    ['the page is scrolled on', `s.scrollTop -= 400;`],
    [
      'the reader turns the wheel as rows grow',
      `s.dispatchEvent(new Event('wheel', { bubbles: true })); p.previousSibling.style.height = '1200px'; s.scrollTop -= 400;`,
    ],
  ])(
    'leaves the page alone when %s',
    async (_when, then) => {
      expect(await movedAfter(then)).toBe(0);
    },
    60_000,
  );
});
