import { describe, expect, it } from 'vitest';
import type { DesktopBridge } from '../web/src/desktop';
import { recentItems } from '../web/src/recent';
import { rowMenuPoint, selectionAt } from '../web/src/rowmenu';
import { rowMenu } from '../web/src/views/Sessions';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * A conversation's row menu opened by a right-click on the row, in the sidebar and on the Conversations page: which
 * right-clicks are the row's, where the menu opens, and what it gains in the app.
 */

/* A right-click at 30, 40 on something in a row; `inside` lists what it is in. */
const press = (o: { inside?: string[]; pointerType?: string; clientX?: number; defaultPrevented?: boolean } = {}) => ({
  clientX: 30,
  clientY: 40,
  pointerType: 'mouse',
  defaultPrevented: false,
  ...o,
  target: {
    closest: (selectors: string) => (selectors.split(', ').some((s) => o.inside?.includes(s)) ? {} : null),
    getBoundingClientRect: () => ({ left: 8, bottom: 90 }),
  },
});

describe('which right-clicks open a row’s menu', () => {
  it('any on the row, where the pointer is', () => {
    expect(rowMenuPoint(press(), false)).toEqual({ x: 30, y: 40 });
    // Safari's event names no pointer.
    expect(rowMenuPoint(press({ pointerType: undefined }), false)).toEqual({ x: 30, y: 40 });
  });

  it('not one on selected text, in the rename field or in the menu itself, which keep the native menu', () => {
    expect(rowMenuPoint(press(), true)).toBeUndefined();
    for (const inside of ['form', '[role="menu"]'])
      expect(rowMenuPoint(press({ inside: [inside] }), false), inside).toBeUndefined();
    expect(rowMenuPoint(press({ defaultPrevented: true }), false)).toBeUndefined();
  });

  it('not a long press on a touch screen, which is the browser’s own', () => {
    expect(rowMenuPoint(press({ pointerType: 'touch' }), false)).toBeUndefined();
  });

  it('the keyboard’s too, which has no place of its own: under what has the focus', () => {
    expect(rowMenuPoint({ ...press({ pointerType: '' }), clientX: 0, clientY: 0 }, false)).toEqual({ x: 8, y: 90 });
  });
});

describe('selectionAt', () => {
  const rects = [
    { left: 10, right: 60, top: 0, bottom: 20 },
    { left: 0, right: 30, top: 20, bottom: 40 },
  ];
  const selection = (isCollapsed: boolean) =>
    ({ isCollapsed, rangeCount: 1, getRangeAt: () => ({ getClientRects: () => rects }) }) as unknown as Selection;

  it('says whether selected text is at a place', () => {
    expect(selectionAt(selection(false), 50, 10)).toBe(true);
    expect(selectionAt(selection(false), 10, 30)).toBe(true);
    expect(selectionAt(selection(false), 50, 30)).toBe(false);
    expect(selectionAt(selection(true), 50, 10)).toBe(false);
    expect(selectionAt(null, 50, 10)).toBe(false);
  });
});

describe('what a row’s menu gains in the app', () => {
  const nothing = () => {};
  const o = {
    pinned: false,
    deleting: false,
    onRename: nothing,
    onInspect: nothing,
    onDelete: nothing,
    onPin: nothing,
  };
  const ids = (items: ReturnType<typeof rowMenu>) => items.map((i) => ('type' in i ? i.type : i.id));
  const asked: string[] = [];
  const desktop: Pick<DesktopBridge, 'openConversation' | 'reveal'> = {
    openConversation: (id) => asked.push(`open ${id}`),
    reveal: (path) => asked.push(`reveal ${path}`),
  };

  it('is Open in new window and Reveal in Finder', () => {
    const items = rowMenu({ id: 'c1', cwd: '/w/site' }, { ...o, desktop });
    expect(ids(items)).toEqual(['rename', 'pin', 'continue', 'window', 'inspect', 'reveal', 'divider', 'delete']);
    const labels = items.flatMap((i) => ('type' in i ? [] : [i.label]));
    expect(labels).toContain('Open in new window');
    expect(labels).toContain('Reveal in Finder');
    for (const item of items)
      if (!('type' in item) && (item.id === 'window' || item.id === 'reveal')) item.onClick?.({} as never);
    expect(asked).toEqual(['open c1', 'reveal /w/site']);
  });

  it('is no Reveal in Finder without a folder, and neither in a browser', () => {
    expect(ids(rowMenu({ id: 'c1' }, { ...o, desktop }))).not.toContain('reveal');
    const browser = ids(rowMenu({ id: 'c1', cwd: '/w/site' }, o));
    expect(browser).toEqual(['rename', 'pin', 'continue', 'inspect', 'divider', 'delete']);
  });

  it('has the folder of a conversation in the sidebar from its saved row', () => {
    const saved = { id: 'a', title: 'A', updated: 1, cwd: '/w/site' };
    expect(recentItems([saved], { id: 'a', title: 'A' })[0].cwd).toBe('/w/site');
    expect(recentItems([], { id: 'new' })[0].cwd).toBeUndefined();
  });
});

/** The Conversations page's list and the sidebar's Recent, in a page with the page's own styles. */
const ROWS = {
  stdin: {
    contents: `
      import { createElement as h, Fragment } from 'react';
      import { flushSync } from 'react-dom';
      import { createRoot } from 'react-dom/client';
      import { SessionList } from './web/src/views/Sessions';
      import { RecentList } from './web/src/views/Shell';
      const asked = [];
      const say = (what) => (c) => void asked.push(what + ' ' + (c.id ?? c));
      const nothing = () => {};
      const actions = { rename: async () => {} };
      const recentMenu = { rename: async () => {}, pin: say('pin'), remove: say('delete'), preview: say('preview'), deleting: false };
      const today = Date.now();
      const selected = new Set();
      let root;
      /** Draws the page's rows and the sidebar's, each list as { heading: ids }, the way the engine's news of them does. */
      export const draw = (page, sidebar) => flushSync(() => root.render(h(Fragment, {},
        h(SessionList, {
          groups: Object.entries(page).map(([label, ids]) => ({ key: label, label, says: 'time', rows: ids.map((id) => (
            { id, title: 'Title of ' + id, mode: 'chat', model: 'm', cwd: '/w', created: 1, updated: today })) })),
          selected, actions, onSelect: nothing, onDelete: say('delete'), onInspect: say('preview'), onPin: say('pin'),
        }),
        // Out of the page's flow, as the sidebar is: neither list moves the other.
        h('div', { style: { position: 'absolute', top: 300, width: 260 } }, h(RecentList, {
          recent: Object.entries(sidebar).flatMap(([label, ids]) =>
            ids.map((id) => ({ id, title: 'Title of ' + id, updated: label === 'Today' ? today : 1, mode: 'chat' }))),
          menu: recentMenu, current: 'home',
        })),
      )));
      export const start = (at) => {
        root = createRoot(at);
        draw({ Today: ['s1', 's2'] }, { Today: ['r1'] });
        return asked;
      };`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const asked = T.start(document.getElementById('root'));
  await wait();
  const settled = async () => { await wait(); await wait(); };
  /** A right-click at a place, as the browser sends it; whether the browser may go on to open a menu of its own. */
  const rightClick = (x, y, o = {}) => {
    const at = document.elementFromPoint(x, y);
    const init = { clientX: x, clientY: y, button: 2, bubbles: true, cancelable: true, pointerType: 'mouse', ...o };
    at.dispatchEvent(new PointerEvent('pointerdown', init));
    const native = at.dispatchEvent(new PointerEvent('contextmenu', init));
    at.dispatchEvent(new PointerEvent('pointerup', init));
    return native;
  };
  const middle = (selector) => {
    const box = document.querySelector(selector).getBoundingClientRect();
    return [Math.round(box.left + 20), Math.round(box.top + box.height / 2)];
  };
  const openMenus = () => [...document.querySelectorAll('[role="menu"]')].filter((m) => m.checkVisibility());
  const labels = () => openMenus().map((m) => [...m.querySelectorAll('[role^="menuitem"]')].map((i) => i.textContent));
  const choose = (label) =>
    [...openMenus()[0].querySelectorAll('[role^="menuitem"]')].find((i) => i.textContent === label).click();
`;

describe.runIf(process.platform === 'darwin')('a right-click on a row, in a real page', () => {
  const rows = (script: string, size?: { width: number; height: number }) =>
    inPage({ entry: ROWS, body: '<div id="root"></div>', css: STYLES, focused: true, size, script: HELPERS + script });

  it('opens the row’s own menu at the pointer, on the page and in the sidebar', async () => {
    const got = await rows(`
      const out = {};
      for (const [name, row] of [['page', '[data-session="s1"]'], ['sidebar', '[data-recent="r1"]']]) {
        const [x, y] = middle(row);
        const native = rightClick(x, y);
        await settled();
        const menu = openMenus()[0]?.getBoundingClientRect();
        out[name] = {
          native,
          menus: labels(),
          name: openMenus()[0]?.getAttribute('aria-label'),
          from: menu && [Math.round(menu.left - x), Math.round(menu.top - y)],
          focusIn: openMenus()[0]?.contains(document.activeElement),
        };
        choose('Preview');
        await settled();
        out[name].after = openMenus().length;
      }
      return { ...out, asked };`);
    const items = ['Rename', 'Pin to top', 'Continue conversation', 'Preview', 'Delete'];
    for (const where of [got.page, got.sidebar]) {
      expect(where).toMatchObject({ native: false, menus: [items], focusIn: true, after: 0 });
      // At the pointer, give or take the layer's gap.
      for (const off of where.from) expect(Math.abs(off)).toBeLessThanOrEqual(12);
    }
    expect(got.page.name).toBe('More for Title of s1');
    expect(got.sidebar.name).toBe('More for Title of r1');
    expect(got.asked).toEqual(['preview s1', 'preview r1']);
  }, 60_000);

  it('opens again where a second right-click lands, and for the row it lands on', async () => {
    const got = await rows(`
      const [x, y] = middle('[data-session="s1"]');
      rightClick(x, y);
      await settled();
      rightClick(x + 200, y);
      await settled();
      const moved = openMenus().map((m) => Math.round(m.getBoundingClientRect().left - x));
      rightClick(...middle('[data-session="s2"]'));
      await settled();
      choose('Delete');
      await settled();
      return { moved, asked };`);
    expect(got.moved).toHaveLength(1);
    expect(got.moved[0]).toBeGreaterThan(180);
    expect(got.asked).toEqual(['delete s2']);
  }, 60_000);

  it('stays in the window at its corner, at 375 px too', async () => {
    const got = await rows(
      `
      const box = document.querySelector('[data-session="s2"]').getBoundingClientRect();
      document.body.style.paddingTop = innerHeight - box.bottom + 'px';
      const row = document.querySelector('[data-session="s2"]').getBoundingClientRect();
      rightClick(row.right - 60, row.bottom - 6);
      await settled();
      const menu = openMenus()[0].getBoundingClientRect();
      return { left: menu.left, right: innerWidth - menu.right, top: menu.top, bottom: innerHeight - menu.bottom };`,
      { width: 375, height: 600 },
    );
    for (const side of Object.values(got)) expect(side).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it('leaves the native menu to selected text, the rename field and a long press', async () => {
    const got = await rows(`
      const title = document.querySelector('[data-session="s1"] .session-text');
      const words = title.querySelector('.session-meta span:last-child');
      const range = document.createRange();
      range.selectNodeContents(words);
      const box = range.getBoundingClientRect();
      getSelection().addRange(range);
      const onWords = rightClick(box.left + 4, box.top + 4);
      const kept = getSelection().toString().length;
      const beside = rightClick(...middle('[data-session="s2"]'));
      await settled();
      choose('Rename');
      await settled();
      const field = document.querySelector('[data-session="s2"] input:not([type="checkbox"])');
      const typing = document.activeElement === field;
      const at = field.getBoundingClientRect();
      const inField = rightClick(at.left + 10, at.top + 5);
      const longPress = rightClick(...middle('[data-recent="r1"]'), { pointerType: 'touch' });
      await settled();
      return { onWords, kept: kept > 0, beside, typing, inField, longPress, open: openMenus().length };`);
    expect(got).toEqual({
      onWords: true,
      kept: true,
      beside: false,
      typing: true,
      inField: true,
      longPress: true,
      open: 0,
    });
  }, 60_000);

  it('gives the focus back to what had it when Escape closes the menu', async () => {
    const got = await rows(`
      const link = document.querySelector('[data-session="s1"] a');
      link.focus();
      rightClick(...middle('[data-session="s1"]'));
      await settled();
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await settled();
      return { open: openMenus().length, back: document.activeElement === link };`);
    expect(got).toEqual({ open: 0, back: true });
  }, 60_000);

  /*
   * Opens the menu of each list's first row, by a right-click and by its ⋯, has news come in that draws the lists
   * otherwise, and closes it with Escape: what was seen of it, by list and way. (Of two rows that trade places, React
   * moves the first.)
   */
  const underNews = (news: string) =>
    rows(`
      const out = {};
      const rowOf = (el) => el?.closest('.session-row, .shell-recent-row');
      const drawn = () => [...document.querySelectorAll('[data-session], [data-recent]')]
        .map((row) => row.dataset.session ?? row.dataset.recent).join(' ');
      for (const [list, row] of [['page', '[data-session="s1"]'], ['sidebar', '[data-recent="r1"]']])
        for (const way of ['right-click', 'button']) {
          T.draw({ Today: ['s1', 's2'] }, { Today: ['r1', 'r2'] });
          await settled();
          const more = rowOf(document.querySelector(row)).querySelector('button');
          more.focus();
          if (way === 'button') more.click();
          else rightClick(...middle(row));
          await settled();
          const place = () => JSON.stringify(openMenus()[0]?.getBoundingClientRect());
          const before = place();
          ${news}
          await settled();
          const seen = {
            open: openMenus().length,
            focusIn: openMenus()[0]?.contains(document.activeElement) ?? false,
            stays: place() === before,
          };
          document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
          );
          await settled();
          const back = rowOf(document.activeElement) === rowOf(document.querySelector(row));
          out[list + ' ' + way] = { ...seen, shut: openMenus().length === 0, back, after: drawn() };
        }
      return out;`);

  it('stays open, with the keyboard, when the list changes order under it, which the list shows after', async () => {
    const got = await underNews(`T.draw({ Today: ['s2', 's1'] }, { Today: ['r2', 'r1'] });`);
    const kept = { open: 1, focusIn: true, stays: true, shut: true, back: true, after: 's2 s1 r2 r1' };
    expect(got).toEqual({
      'page right-click': kept,
      'page button': kept,
      'sidebar right-click': kept,
      'sidebar button': kept,
    });
  }, 60_000);

  it('stays open when its row goes under another heading, or drops off the list', async () => {
    const moved = await underNews(`T.draw({ Today: ['s2'], Older: ['s1'] }, { Today: ['r2'], Older: ['r1'] });`);
    const gone = await underNews(`T.draw({ Today: ['s2'] }, { Today: ['r2'] });`);
    for (const [name, seen] of [...Object.entries(moved), ...Object.entries(gone)])
      expect(seen, name).toMatchObject({ open: 1, focusIn: true, stays: true, shut: true });
    expect(moved['page button'].after).toBe('s2 s1 r2 r1');
    expect(gone['page button'].after).toBe('s2 r2');
  }, 60_000);
});
