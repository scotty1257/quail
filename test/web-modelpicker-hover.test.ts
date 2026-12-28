import { describe, expect, it } from 'vitest';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * The model list under the pointer, in a real page: which row is cut by the list's edge, and whether the list moves,
 * are the browser's to say.
 */

const MODELS = Array.from({ length: 30 }, (_, i) => {
  const id = `local/model-${String(i).padStart(2, '0')}`;
  return { id, label: id, lab: 'qwen', location: 'local', cost: 'free' };
});

const ENTRY = {
  stdin: {
    contents: `
      import { createElement as h, useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { ModelPicker } from './web/src/views/ModelPicker';
      export async function start(models) {
        const wait = () => new Promise((r) => setTimeout(r, 200));
        const loaded = { data: { models, defaults: {} }, reload: () => {} };
        function Page() {
          const [open, setOpen] = useState(false);
          const button = useRef(null);
          return h('div', null,
            h('button', { ref: button, id: 'opener' }, 'Model'),
            h(ModelPicker, {
              open, anchorRef: button, loaded, current: models[0].id,
              onOpen: () => setOpen(true), onClose: () => setOpen(false), onPick: () => {},
            }));
        }
        const at = document.createElement('div');
        document.body.append(at);
        createRoot(at).render(h(Page));
        await wait();
        document.querySelector('#opener').click();
        await wait();
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const list = () => document.querySelector('.model-rows');
  const rows = () => [...list().querySelectorAll('li')];
  const lit = () => rows().findIndex((r) => r.matches('.model-cursor') || r.querySelector('.model-cursor'));
  /** How much of row i is past the list's top and bottom edges, in whole pixels. */
  const cut = (i) => {
    const row = rows()[i].getBoundingClientRect();
    const box = list().getBoundingClientRect();
    return { above: Math.max(0, Math.round(box.top - row.top)), below: Math.max(0, Math.round(row.bottom - box.bottom)) };
  };
  /** Scrolls the list, as the wheel does, until half of row i is past its bottom (or top) edge. */
  const halve = async (i, edge) => {
    const row = rows()[i].getBoundingClientRect();
    const box = list().getBoundingClientRect();
    list().scrollTop += row.top + row.height / 2 - box[edge];
    await wait();
  };
  const hover = async (i) => {
    const row = rows()[i];
    (row.querySelector('.model-row-name') ?? row).dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    await wait();
  };
  const press = async (key) => {
    document.querySelector('.model-picker input').dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    await wait();
  };
  const at = () => list().scrollTop;
`;

// biome-ignore lint/suspicious/noExplicitAny: a page script returns any JSON value, as in test/terminal-harness.ts
const page = (script: string): Promise<any> =>
  inPage({
    entry: ENTRY,
    body: '<style>#opener { position: fixed; inset-block-start: 8px; inset-inline-start: 8px; }</style>',
    css: STYLES,
    focused: true,
    script: `${HELPERS}
      await T.start(${JSON.stringify(MODELS)});
      ${script}`,
  });

describe.runIf(process.platform === 'darwin')('the model list under the pointer', () => {
  it('stays where it is when the pointer goes to a row its edge cuts, which is highlighted all the same', async () => {
    const got = await page(`
      const out = {};
      await halve(12, 'bottom');
      out.bottom = { before: at(), cut: cut(12) };
      await hover(12);
      Object.assign(out.bottom, { after: at(), lit: lit() });
      await halve(6, 'top');
      out.top = { before: at(), cut: cut(6) };
      await hover(6);
      Object.assign(out.top, { after: at(), lit: lit() });
      return out;
    `);
    expect(got.bottom.cut.below).toBeGreaterThan(5);
    expect(got.bottom.lit).toBe(12);
    expect(got.bottom.after).toBe(got.bottom.before);
    expect(got.top.cut.above).toBeGreaterThan(5);
    expect(got.top.lit).toBe(6);
    expect(got.top.after).toBe(got.top.before);
  }, 60_000);

  it('still follows the arrows from the row the pointer left, to the last one too', async () => {
    const got = await page(`
      const out = {};
      await halve(12, 'bottom');
      await hover(12);
      await press('ArrowDown');
      out.next = { lit: lit(), cut: cut(13) };
      const last = rows().length - 1;
      await halve(last, 'bottom');
      await hover(last);
      out.last = { cut: cut(last) };
      // There is no row after it, so the arrow shows the rest of this one.
      await press('ArrowDown');
      Object.assign(out.last, { lit: lit(), is: last, shown: cut(last) });
      return out;
    `);
    expect(got.next).toEqual({ lit: 13, cut: { above: 0, below: 0 } });
    expect(got.last.cut.below).toBeGreaterThan(5);
    expect(got.last.lit).toBe(got.last.is);
    expect(got.last.shown).toEqual({ above: 0, below: 0 });
  }, 60_000);
});
