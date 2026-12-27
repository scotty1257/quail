import { describe, expect, it } from 'vitest';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * Unload in the model list, in a real page: where the focus goes, which press picks a row and which one doesn't, and
 * whether it all fits are the browser's to say. What the engine does with the request is test/desktop-unload.test.ts.
 */

const ORNITH = 'local/Ornith-1.5-35B-A3B-Q4_K_M';
const QWEN = 'local/Qwen3-8B-Q4_K_M';
const local = (id: string, detail?: string) => ({
  ...{ id, label: id, lab: 'qwen', location: 'local', cost: 'free' },
  ...(detail ? { detail } : {}),
});
/** The model list with Ornith loaded, and as it is after the unload. */
const LOADED = [local(QWEN), local('local/Gemma-4-26B-Q4_K_M'), local(ORNITH, 'loaded · vision')];
const FREED = [local(QWEN), local('local/Gemma-4-26B-Q4_K_M'), local(ORNITH, 'vision')];
/** With two loaded, as a server quail started for a provider and its own can each have one. */
const TWO_LOADED = [local(QWEN), local('local/Gemma-4-26B-Q4_K_M', 'loaded'), local(ORNITH, 'loaded · vision')];

/**
 * `start({ inApp, current, session })` opens a model list, as home has it or a conversation's. `asked` is each request
 * the page made, with `ok(answer)` and `fail(message)`; `picked` is what was picked and `closed` counts the closes.
 */
const ENTRY = {
  stdin: {
    contents: `
      import { createElement as h, useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { ModelPicker, SessionModelPicker, useModels } from './web/src/views/ModelPicker';
      export async function start({ inApp, current, session, models }) {
        if (inApp) globalThis.quailDesktop = {};
        const out = { asked: [], picked: [], closed: 0 };
        const wait = () => new Promise((r) => setTimeout(r, 200));
        const request = (method, params) => new Promise((resolve, reject) => {
          out.asked.push({
            method, params,
            ok: (answer) => { resolve(answer); return wait(); },
            fail: (message) => { reject(new Error(message)); return wait(); },
          });
        });
        const connection = { request };
        function Page() {
          const [open, setOpen] = useState(false);
          const button = useRef(null);
          const loaded = useModels(request, { open: open && !session, eager: false });
          const menu = {
            open, current, anchorRef: button, loaded,
            onOpen: () => setOpen(true),
            onClose: () => { out.closed++; setOpen(false); },
            onPick: (id) => { out.picked.push(id); setOpen(false); },
          };
          return h('div', null,
            h('button', { ref: button, id: 'opener' }, 'Model'),
            session
              ? h(SessionModelPicker, { ...menu, connection, sessionId: 's', blocked: false, onError: () => {} })
              : h(ModelPicker, menu));
        }
        const at = document.createElement('div');
        document.body.append(at);
        createRoot(at).render(h(Page));
        await wait();
        document.querySelector('#opener').click();
        await wait();
        await out.asked[0].ok({ models, defaults: {} });
        return out;
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const LOADED = ${JSON.stringify(LOADED)};
  const FREED = ${JSON.stringify(FREED)};
  const TWO_LOADED = ${JSON.stringify(TWO_LOADED)};
  const menu = () => document.querySelector('.model-picker');
  const box = () => menu().querySelector('input');
  const nameOf = (el) => el.getAttribute('aria-label') ?? el.textContent;
  const unloads = () => [...document.querySelectorAll('.model-unload')];
  const rows = () => [...menu().querySelectorAll('li')].map((li) => li.querySelector('.model-row-name').innerText.replace(/\\s+/g, ' '));
  const highlighted = () => menu().querySelector('.model-cursor .model-row-name > span').textContent;
  const said = () => menu().querySelector('.field-line').innerText;
  const spoken = () => menu().querySelector('.sr-only[aria-live]').textContent;
  const focused = () => {
    const at = document.activeElement;
    if (!at || at === document.body) return 'nothing';
    return at === menu()?.querySelector('input') ? 'filter' : nameOf(at);
  };
  const press = async (key, o = {}) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...o });
    document.activeElement.dispatchEvent(e);
    await wait();
    return e.defaultPrevented;
  };
  /** A whole press of the primary button: it takes the focus first, as the browser does. */
  const click = async (el) => {
    const o = { bubbles: true, cancelable: true, button: 0, detail: 1 };
    if (el.dispatchEvent(new MouseEvent('mousedown', o))) el.focus();
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
    await wait();
  };
  const type = async (text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box(), text);
    box().dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
  };
`;

const page = (
  o: { inApp?: boolean; current?: string; session?: boolean; areTwoLoaded?: boolean },
  script: string,
  size?: { width: number; height: number },
  // biome-ignore lint/suspicious/noExplicitAny: a page script returns any JSON value, as in test/terminal-harness.ts
): Promise<any> =>
  inPage({
    entry: ENTRY,
    body: '<style>#opener { position: fixed; inset-block-start: 8px; inset-inline-start: 8px; }</style>',
    css: STYLES,
    size,
    focused: true,
    script: `${HELPERS}
      const p = await T.start({ ...${JSON.stringify({ inApp: true, current: QWEN, ...o })}, models: ${o.areTwoLoaded ? 'TWO_LOADED' : 'LOADED'} });
      ${script}`,
  });

describe.runIf(process.platform === 'darwin')('Unload in the model list', () => {
  it('unloads the model without picking it, and shows the row without its mark', async () => {
    const got = await page(
      {},
      `
      const before = { rows: rows(), names: unloads().map(nameOf), shown: unloads().map((b) => b.innerText) };
      await click(unloads()[0]);
      const asked = p.asked.slice(1).map((a) => [a.method, a.params]);
      const running = [unloads()[0].innerText, unloads()[0].getAttribute('aria-disabled'), focused()];
      await click(unloads()[0]);
      const once = p.asked.length;
      await p.asked[1].ok({ note: 'Ornith 1.5 35B-A3B is unloaded. Your next message loads it again.' });
      const after = { rows: rows(), left: unloads().length, said: said(), focused: focused(), highlighted: highlighted() };
      const again = p.asked[2].method;
      // The list the engine has now is the one that counts: another quail may have loaded it since.
      await p.asked[2].ok({ models: LOADED, defaults: {} });
      const fresh = rows();
      return { before, asked, running, once, after, again, fresh, picked: p.picked, closed: p.closed };
    `,
    );
    expect(got.before.rows).toEqual(['Qwen 3 8B In use', 'Ornith 1.5 35B-A3B Loaded', 'Gemma 4 26B']);
    expect(got.before.names).toEqual(['Unload: Ornith 1.5 35B-A3B']);
    expect(got.before.shown).toEqual(['Unload']);
    expect(got.asked).toEqual([['models.unload', {}]]);
    expect(got.running).toEqual(['Unloading…', 'true', 'Unloading…: Ornith 1.5 35B-A3B']);
    expect(got.once).toBe(2);
    expect(got.after.rows).toEqual(['Qwen 3 8B In use', 'Gemma 4 26B', 'Ornith 1.5 35B-A3B']);
    expect(got.after.left).toBe(0);
    expect(got.after.said).toBe('Ornith 1.5 35B-A3B is unloaded. Your next message loads it again.');
    expect(got.after.focused).toBe('filter');
    expect(got.after.highlighted).toBe('Qwen 3 8B');
    expect(got.again).toBe('models.list');
    expect(got.fresh).toEqual(got.before.rows);
    expect(got.picked).toEqual([]);
    expect(got.closed).toBe(0);
  }, 60_000);

  it('says why the engine refused, as text, and keeps the row as it was', async () => {
    const got = await page(
      {},
      `
      await click(unloads()[0]);
      await p.asked[1].fail('“<b>Trip</b>” is using Ornith 1.5 35B-A3B. Unload it when that is done, or stop it first.');
      return { rows: rows(), button: unloads()[0].innerText, off: unloads()[0].getAttribute('aria-disabled'), said: said(), markup: menu().querySelectorAll('b').length, focused: focused() };
    `,
    );
    expect(got.rows[1]).toBe('Ornith 1.5 35B-A3B Loaded');
    expect([got.button, got.off]).toEqual(['Unload', null]);
    expect(got.said).toBe('“<b>Trip</b>” is using Ornith 1.5 35B-A3B. Unload it when that is done, or stop it first.');
    expect(got.markup).toBe(0);
    expect(got.focused).toBe('Unload: Ornith 1.5 35B-A3B');
  }, 60_000);

  it('is reached with the arrows from the filter box, and Escape closes the menu from it', async () => {
    const got = await page(
      {},
      `
      const out = {};
      out.opened = [focused(), highlighted()];
      out.notLoaded = [await press('ArrowRight'), focused()];
      await press('ArrowDown');
      out.hint = spoken();
      out.onButton = [await press('ArrowRight'), focused(), highlighted()];
      out.back = [await press('ArrowLeft'), focused()];
      await press('ArrowRight');
      out.enter = [await press('Enter'), p.picked.length];
      out.down = [await press('ArrowDown'), focused(), highlighted()];
      await press('ArrowUp');
      // Inside the words, the arrow moves the caret, and with Shift it selects.
      await type('orn');
      box().setSelectionRange(1, 1);
      out.inText = [await press('ArrowRight'), focused()];
      box().setSelectionRange(3, 3);
      out.selecting = [await press('ArrowRight', { shiftKey: true }), focused()];
      out.atEnd = [await press('ArrowRight'), focused()];
      await press('Escape');
      return { ...out, closed: p.closed > 0, focus: document.activeElement.id };
    `,
    );
    expect(got.opened).toEqual(['filter', 'Qwen 3 8B']);
    expect(got.notLoaded).toEqual([false, 'filter']);
    expect(got.hint).toBe(
      '3 models match. Ornith 1.5 35B-A3B (loaded) is highlighted. Right Arrow goes to its Unload button.',
    );
    expect(got.onButton).toEqual([true, 'Unload: Ornith 1.5 35B-A3B', 'Ornith 1.5 35B-A3B']);
    expect(got.back).toEqual([true, 'filter']);
    // The browser presses the button on Enter, which is not a pick of the row.
    expect(got.enter).toEqual([false, 0]);
    expect(got.down).toEqual([true, 'filter', 'Gemma 4 26B']);
    expect(got.inText).toEqual([false, 'filter']);
    expect(got.selecting).toEqual([false, 'filter']);
    expect(got.atEnd).toEqual([true, 'Unload: Ornith 1.5 35B-A3B']);
    expect(got.closed).toBe(true);
    expect(got.focus).toBe('opener');
  }, 60_000);

  it("is in a conversation's list too, and a press on the row itself still picks it", async () => {
    const got = await page(
      { session: true },
      `
      await click(unloads()[0]);
      const asked = p.asked.map((a) => a.method);
      await p.asked[1].ok({ note: 'Done.' });
      const row = [...menu().querySelectorAll('li')].find((li) => li.innerText.includes('Ornith'));
      await click(row.querySelector('button'));
      return { asked, line: p.asked.at(-1).params.line };
    `,
    );
    expect(got.asked).toEqual(['models.list', 'models.unload']);
    expect(got.line).toBe(`/model ${ORNITH}`);
  }, 60_000);

  it('is one button for all of them when more than one is loaded, and says so', async () => {
    const got = await page(
      { areTwoLoaded: true },
      `
      const out = {};
      const names = () => unloads().map((b) => [b.innerText, nameOf(b)]);
      out.before = [names(), !!unloads()[0].closest('li')];
      await press('ArrowDown');
      out.hint = spoken();
      out.reached = [await press('ArrowRight'), focused(), highlighted()];
      out.down = [await press('ArrowDown'), focused(), highlighted()];
      // A filter that hides one of the two, or both, does not change what an unload frees.
      await type('gemma');
      out.filtered = [rows(), names()];
      await type('qwen3');
      out.hidden = [rows(), names()];
      await click(unloads()[0]);
      out.asked = p.asked.slice(1).map((a) => [a.method, a.params]);
      out.running = [names(), unloads()[0].getAttribute('aria-disabled')];
      await p.asked[1].ok({ note: 'Gemma 4 26B and Ornith 1.5 35B-A3B are unloaded. Your next message loads the model it needs.' });
      out.after = [unloads().length, focused(), said()];
      await p.asked[2].ok({ models: LOADED, defaults: {} });
      await type('');
      out.one = names();
      return { ...out, picked: p.picked };
    `,
    );
    expect(got.before).toEqual([[['Unload all', 'Unload all']], false]);
    expect(got.hint).toMatch(/\(loaded\) is highlighted\. Right Arrow goes to Unload all\.$/);
    expect(got.reached).toEqual([true, 'Unload all', 'Gemma 4 26B']);
    expect(got.down).toEqual([true, 'filter', 'Ornith 1.5 35B-A3B']);
    expect(got.filtered).toEqual([['Gemma 4 26B Loaded'], [['Unload all', 'Unload all']]]);
    expect(got.hidden).toEqual([['Qwen 3 8B In use'], [['Unload all', 'Unload all']]]);
    expect(got.asked).toEqual([['models.unload', {}]]);
    expect(got.running).toEqual([[['Unloading…', 'Unloading…']], 'true']);
    expect(got.after).toEqual([
      0,
      'filter',
      'Gemma 4 26B and Ornith 1.5 35B-A3B are unloaded. Your next message loads the model it needs.',
    ]);
    expect(got.one).toEqual([['Unload', 'Unload: Ornith 1.5 35B-A3B']]);
    expect(got.picked).toEqual([]);
  }, 60_000);

  it('is not offered in a browser', async () => {
    const got = await page(
      { inApp: false, current: ORNITH },
      `
      return { rows: rows(), unloads: unloads().length, arrow: await press('ArrowRight'), focused: focused(), spoken: spoken() };
    `,
    );
    expect(got.rows[0]).toBe('Ornith 1.5 35B-A3B Loaded In use');
    expect(got.unloads).toBe(0);
    expect([got.arrow, got.focused]).toEqual([false, 'filter']);
    expect(got.spoken).toBe('3 models match. Ornith 1.5 35B-A3B (loaded, in use) is highlighted.');
  }, 60_000);

  it('fits a window 375 pixels wide, with the name on one line', async () => {
    const got = await page(
      { current: ORNITH },
      `
      const height = () => menu().querySelector('.model-row-name > span').offsetHeight;
      const fits = () => {
        const at = unloads()[0].getBoundingClientRect();
        const list = menu().querySelector('.model-rows');
        return at.left >= 0 && at.right <= innerWidth && list.scrollWidth <= list.clientWidth;
      };
      // Gemma's row has neither tags nor a button, so its name has all the room it wants.
      const oneLine = [...menu().querySelectorAll('.model-row-name > span')].at(-1).offsetHeight;
      const still = [fits(), height()];
      await click(unloads()[0]);
      return { oneLine, still, running: [fits(), height()] };
    `,
      { width: 375, height: 700 },
    );
    expect(got.still).toEqual([true, got.oneLine]);
    expect(got.running).toEqual([true, got.oneLine]);
  }, 60_000);

  it('fits a window 375 pixels wide as one button for all, too', async () => {
    const got = await page(
      { areTwoLoaded: true },
      `
      const at = unloads()[0].getBoundingClientRect();
      const filters = menu().querySelector('.model-filters');
      return { isInside: at.left >= 0 && at.right <= innerWidth, height: at.height, spills: filters.scrollWidth > filters.clientWidth };
    `,
      { width: 375, height: 700 },
    );
    expect([got.isInside, got.spills]).toEqual([true, false]);
    expect(got.height).toBeLessThan(40); // one line of words
  }, 60_000);
});
