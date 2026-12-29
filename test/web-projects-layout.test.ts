import { describe, expect, it } from 'vitest';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * The Projects page in a real page, for what the fake document can't show: how many cards stand beside each other,
 * that nothing moves when the engine says what is in them, and where the focus goes from Astryx's own menu.
 */

/** The app's page over four folders, or the browser's over as many clones; their facts come when the script says so. */
const PAGE = {
  stdin: {
    contents: `
      import { createRoot } from 'react-dom/client';
      import { savedStore } from './web/src/saved';
      import { LocalProjectsPage, ProjectsPage } from './web/src/views/Projects';
      export const LONG = 'a-name-that-goes-on-'.repeat(15);
      const chat = (path, i) => ({ id: path + i, mode: 'code', model: 'm', title: i ? 'Talk ' + i : LONG, cwd: path, created: 1, updated: 9 - i });
      const facts = {
        '/w/one': { git: { branch: LONG, changed: 1234 }, total: 3, conversations: [0, 1, 2].map((i) => chat('/w/one', i)) },
        '/w/two': { git: { changed: 0 }, total: 1, conversations: [chat('/w/two', 1)] },
      };
      export const start = (at, { more = [], isWeb = false } = {}) => {
        const asked = [];
        let folders = [...more, '/w/one', '/w/two', '/w/three', '/w/four'].map((path, i) => ({ path, mode: 'code', openedAt: 9 - i }));
        let tell;
        const told = new Promise((resolve) => (tell = resolve));
        const request = async (method, params) => {
          if (method === 'sessions.list') return { sessions: [] };
          if (method === 'projects.list')
            return { projects: folders.map(({ path }) => ({ name: path.slice(3), path, branch: 'main', dirty: false })) };
          if (method === 'projects.remove') return void (folders = folders.filter((f) => f.path !== '/w/' + params.name));
          await told;
          return { projects: params.paths.map((path) => ({ total: 0, conversations: [], ...facts[path], path })) };
        };
        const desktop = {
          recentFolders: async () => folders,
          forgetFolder: async (path) => void (folders = folders.filter((f) => f.path !== path)),
          pinFolder: async (path, pinned) => void (folders = folders.map((f) => (f.path === path ? { ...f, pinnedAt: pinned ? 1 : undefined } : f))),
          setFolderEgg: async (path, egg) => { folders = folders.map((f) => (f.path === path ? { ...f, egg } : f)); return true; },
          chooseFolder: async () => undefined,
          reveal: (path) => asked.push(path),
        };
        const o = { request, saved: savedStore(request), onOpen: async () => {} };
        createRoot(at).render(isWeb ? <ProjectsPage {...o} /> : <LocalProjectsPage desktop={desktop} {...o} />);
        return { asked, tell };
      };`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const settled = async () => { await wait(); await wait(); };
  const cards = () => [...document.querySelectorAll('.project-card')];
  const names = () => cards().map((card) => card.querySelector('.project-title').textContent);
  const boxes = () => cards().map((card) => { const b = card.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map(Math.round); });
  const more = (name) => cards()[names().indexOf(name)].querySelector('.project-more');
  const item = (label) => [...document.querySelectorAll('[role^="menuitem"]')].find((i) => i.checkVisibility() && i.textContent === label);
  const choose = async (name, label) => { more(name).focus(); more(name).click(); await settled(); item(label).click(); await settled(); };
  const focused = () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent;
`;

describe.runIf(process.platform === 'darwin')('the Projects page, in a real page', () => {
  const drawn = (script: string, width = 1100) =>
    inPage({
      entry: PAGE,
      body: '<div id="root"></div>',
      css: STYLES,
      focused: true,
      size: { width, height: 900 },
      script: `${HELPERS}\n${script}`,
    });

  it('stands its cards in as many columns of 300px as fit, and in one on a phone', async () => {
    const columns = async (width: number) => {
      const got = await drawn(
        `T.start(document.getElementById('root')).tell(); await settled();
         return { lefts: new Set(boxes().map(([left]) => left)).size, least: Math.min(...boxes().map(([,, w]) => w)),
           over: document.documentElement.scrollWidth - innerWidth };`,
        width,
      );
      expect(got.over, `${width}px`).toBeLessThanOrEqual(0);
      return got;
    };
    expect(await columns(1100)).toMatchObject({ lefts: 3 });
    const two = await columns(700);
    expect(two.lefts).toBe(2);
    expect(two.least).toBeGreaterThanOrEqual(300);
    expect(await columns(320)).toMatchObject({ lefts: 1 });
  }, 120_000);

  it('moves nothing when the engine says what is in the projects, however long its words', async () => {
    const got = await drawn(`
      const page = T.start(document.getElementById('root'));
      await settled();
      const before = boxes();
      const empty = document.querySelectorAll('.project-chat').length;
      page.tell();
      await settled();
      const line = document.querySelector('.project-changed').getBoundingClientRect();
      const card = cards()[0].getBoundingClientRect();
      return { before, after: boxes(), empty, chats: document.querySelectorAll('.project-chat').length,
        changed: document.querySelector('.project-changed').textContent.trim(), inside: line.right <= card.right };`);
    expect(got.empty).toBe(0);
    expect(got.chats).toBe(4);
    expect(got.after).toEqual(got.before);
    // The branch gives way, and never how many files changed.
    expect(got).toMatchObject({ changed: '1234 files changed', inside: true });
  }, 60_000);

  it('cuts a name of 300 letters after two lines', async () => {
    const got = await drawn(`
      T.start(document.getElementById('root'), { more: ['/w/' + T.LONG] }).tell();
      await settled();
      const title = document.querySelector('.project-title');
      const line = Number.parseFloat(getComputedStyle(title).lineHeight);
      return { lines: Math.round(title.getBoundingClientRect().height / line), said: title.title.length };`);
    expect(got).toEqual({ lines: 2, said: 300 });
  }, 60_000);

  it('cuts a long path at its start, so two folders of one name are told apart', async () => {
    const got = await drawn(`
      const long = '/Users/me/clients/a-company-with-a-long-name/2026/';
      T.start(document.getElementById('root'), { more: [long + 'spring/site', long + 'autumn/site', '/Users/me/site'] }).tell();
      await settled();
      /** What of a card's path can be seen: the letters that stand whole inside its line. */
      const seen = (card) => {
        const line = card.querySelector('.project-path');
        const box = line.getBoundingClientRect();
        const text = line.querySelector('span').firstChild;
        const range = document.createRange();
        return [...text.data].filter((_, i) => {
          range.setStart(text, i);
          range.setEnd(text, i + 1);
          const at = range.getBoundingClientRect();
          return at.left >= box.left - 0.5 && at.right <= box.right + 0.5;
        }).join('');
      };
      const short = cards()[2].querySelector('.project-path');
      const name = cards()[2].querySelector('.project-title');
      return { seen: cards().slice(0, 3).map(seen), whole: cards()[0].querySelector('.project-path > span').title,
        inset: short.firstChild.getBoundingClientRect().left - name.getBoundingClientRect().left };`);
    expect(got.seen[0]).toMatch(/spring\/site$/);
    expect(got.seen[1]).toMatch(/autumn\/site$/);
    expect(got.seen[0]).not.toContain('~');
    expect(got.whole).toBe('/Users/me/clients/a-company-with-a-long-name/2026/spring/site');
    // One that fits stands whole under the name, as it is written.
    expect(got.seen[2]).toBe('~/site');
    expect(got.inset).toBeLessThan(1);
  }, 60_000);

  it('keeps the menu and the focus while the facts come in, and draws them once it is shut', async () => {
    const got = await drawn(`
      const page = T.start(document.getElementById('root'));
      await settled();
      more('two').focus();
      more('two').click();
      await settled();
      const open = Boolean(item('Forget'));
      const inside = document.activeElement.getAttribute('role');
      page.tell();
      await settled();
      const still = { open: Boolean(item('Forget')), inside: document.activeElement.getAttribute('role') };
      item('Reveal in Finder').click();
      await settled();
      return { open, inside, still, asked: page.asked, focus: focused(), chats: document.querySelectorAll('.project-chat').length };`);
    expect(got.inside).toMatch(/^menuitem/);
    expect(got).toMatchObject({ open: true, still: { open: true, inside: got.inside }, asked: ['/w/two'], chats: 4 });
    expect(got.focus).toBe('More for two');
  }, 60_000);

  it('keeps the focus on the card that a pin moves, and hands it to the next one when one is forgotten', async () => {
    const got = await drawn(`
      T.start(document.getElementById('root')).tell();
      await settled();
      await choose('three', 'Pin to top');
      const pinned = { names: names(), focus: focused() };
      await choose('three', 'Unpin');
      const unpinned = { names: names(), focus: focused() };
      await choose('two', 'Forget');
      return { pinned, unpinned, forgotten: { names: names(), focus: focused() } };`);
    expect(got.pinned).toEqual({ names: ['three', 'one', 'two', 'four'], focus: 'More for three' });
    expect(got.unpinned).toEqual({ names: ['one', 'two', 'three', 'four'], focus: 'More for three' });
    expect(got.forgotten).toEqual({ names: ['one', 'three', 'four'], focus: 'More for three' });
  }, 60_000);

  it('asks before a clone is removed with the focus on Keep it, though the menu gives it back to its button', async () => {
    const got = await drawn(`
      T.start(document.getElementById('root'), { isWeb: true }).tell();
      await settled();
      await choose('two', 'Remove');
      const asked = focused();
      document.activeElement.click();
      await settled();
      const kept = focused();
      await choose('two', 'Remove');
      [...document.querySelectorAll('.project-card .row-actions button')].at(-1).click();
      await settled();
      return { asked, kept, names: names(), focus: focused() };`);
    expect(got).toEqual({
      asked: 'Keep it: two',
      kept: 'More for two',
      names: ['one', 'three', 'four'],
      focus: 'More for three',
    });
  }, 60_000);

  it('opens the egg’s dialog from the menu and the egg, and gives the focus back to what opened it', async () => {
    const got = await drawn(`
      T.start(document.getElementById('root')).tell();
      await settled();
      const dialog = () => document.querySelector('dialog[open]');
      const inDialog = (label) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === label);
      const pixels = () => cards()[1].querySelector('canvas').toDataURL();
      const before = pixels();
      const later = () => new Promise((resolve) => setTimeout(resolve, 500));
      await choose('two', 'Customize egg…');
      const isInside = dialog().contains(document.activeElement);
      const art = () => dialog().querySelector('.egg-preview canvas').toDataURL();
      const [preview, shown] = [art(), cards()[1].querySelector('canvas').toDataURL()];
      dialog().querySelector('input[value="clay"]').click();
      await settled();
      const preview2 = art();
      dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
      await later();
      const cancelled = { focus: focused(), isOpen: !!dialog(), isSame: pixels() === before };
      const egg = cards()[1].querySelector('.project-egg-button');
      egg.focus();
      egg.click();
      await later();
      dialog().querySelector('input[value="rose"]').click();
      dialog().querySelector('input[value="zigzag"]').click();
      await settled();
      inDialog('Save').click();
      await later();
      return { isInside, previewIsAsShown: preview === shown, previewFollows: preview2 !== preview, cancelled, saved: { focus: focused(), isOpen: !!dialog(), isSame: pixels() === before } };`);
    expect(got).toEqual({
      isInside: true,
      previewIsAsShown: true,
      previewFollows: true,
      cancelled: { focus: 'More for two', isOpen: false, isSame: true },
      saved: { focus: 'Customize egg: two', isOpen: false, isSame: false },
    });
  }, 60_000);

  it('fits the egg’s dialog in a phone, every choice big enough to press', async () => {
    const got = await drawn(
      `T.start(document.getElementById('root')).tell();
       await settled();
       cards()[0].querySelector('.project-egg-button').click();
       await new Promise((resolve) => setTimeout(resolve, 500));
       const dialog = document.querySelector('dialog[open]');
       const box = dialog.getBoundingClientRect();
       const inside = [...dialog.querySelectorAll('.egg-option, .egg-form button')].map((e) => e.getBoundingClientRect());
       return { fits: box.left >= 0 && box.right <= innerWidth && inside.every((b) => b.left >= box.left && b.right <= box.right),
         least: Math.min(...[...dialog.querySelectorAll('.egg-option')].flatMap((e) => [e.offsetWidth, e.offsetHeight])) };`,
      320,
    );
    expect(got.fits).toBe(true);
    expect(got.least).toBeGreaterThanOrEqual(36);
  }, 60_000);

  it('opens the same menu at the pointer on a right-click on the card', async () => {
    const got = await drawn(`
      T.start(document.getElementById('root')).tell();
      await settled();
      const { left, top } = cards()[1].querySelector('.project-facts').getBoundingClientRect();
      const [x, y] = [left + 60, top + 4].map(Math.round);
      const init = { clientX: x, clientY: y, button: 2, bubbles: true, cancelable: true, pointerType: 'mouse' };
      const native = document.elementFromPoint(x, y).dispatchEvent(new PointerEvent('contextmenu', init));
      await settled();
      const menu = [...document.querySelectorAll('[role="menu"]')].find((m) => m.checkVisibility());
      const at = menu.getBoundingClientRect();
      return { native, name: menu.getAttribute('aria-label'), near: Math.max(Math.abs(at.left - x), Math.abs(at.top - y)),
        items: [...menu.querySelectorAll('[role^="menuitem"]')].map((i) => i.textContent) };`);
    expect(got).toMatchObject({
      native: false,
      name: 'More for two',
      items: ['Open in work mode', 'All conversations', 'Reveal in Finder', 'Pin to top', 'Customize egg…', 'Forget'],
    });
    expect(got.near).toBeLessThanOrEqual(12);
  }, 60_000);
});
