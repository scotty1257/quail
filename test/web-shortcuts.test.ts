import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it } from 'vitest';
import { menuTemplate } from '../electron/menu';
import { GLOBAL_SHORTCUTS } from '../electron/shortcuts';
import { PAGE_SHORTCUTS, SHORTCUT_GROUPS, shortcutGroups } from '../src/interaction/shortcuts';
import { isFindActionKey } from '../web/src/actions';
import { approvalKey } from '../web/src/approval';
import { composerKey } from '../web/src/composer';
import { focusesSearch, previewKey } from '../web/src/sessions';
import { terminalKeyAction } from '../web/src/terminal/pane';
import { stageKey } from '../web/src/views/ImageTools';
import { STYLES } from './page-view';
import { inPage } from './terminal-harness';

/*
 * The one table of keys, which the shortcuts sheet and /help both read: that it says what the app's menu, the terminal
 * pane and the page really do, and the sheet itself in a real page.
 */

/** An Electron accelerator as the table writes a shortcut's keys, whatever order each names them in. */
const NAMES: Record<string, string> = { cmdorctrl: 'mod', cmd: 'mod', control: 'ctrl', option: 'alt', return: 'enter' };
const same = (keys: string): string =>
  keys
    .toLowerCase()
    .split('+')
    .map((k) => NAMES[k] ?? k)
    .sort()
    .join('+');

const flat = (list: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  list.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])]);

/**
 * The keys Electron gives an item by its role, which its template does not say: none, or what macOS has for each. The
 * Window menu is all Electron's own.
 */
const ROLE_KEYS: Record<string, string | undefined> = {
  about: undefined,
  services: undefined,
  hide: 'mod+h',
  hideothers: 'alt+mod+h',
  unhide: undefined,
  quit: 'mod+q',
  close: 'mod+w',
  undo: 'mod+z',
  redo: 'shift+mod+z',
  cut: 'mod+x',
  copy: 'mod+c',
  paste: 'mod+v',
  pasteandmatchstyle: 'alt+shift+mod+v',
  delete: undefined,
  selectall: 'mod+a',
  showsubstitutions: undefined,
  togglesmartquotes: undefined,
  togglesmartdashes: undefined,
  toggletextreplacement: undefined,
  startspeaking: undefined,
  stopspeaking: undefined,
  resetzoom: 'mod+0',
  zoomin: 'mod+plus',
  zoomout: 'mod+-',
  togglefullscreen: 'ctrl+mod+f',
  windowmenu: 'mod+m',
  help: undefined,
};

/** The keys of an item of the menu: its own, or its role's. */
function keysOf({ accelerator, role }: MenuItemConstructorOptions): string[] {
  if (accelerator) return [same(String(accelerator))];
  if (!role) return [];
  const name = role.toLowerCase();
  if (!(name in ROLE_KEYS)) throw new Error(`Say in ROLE_KEYS which keys the role ${role} has.`);
  const keys = ROLE_KEYS[name];
  return keys ? [same(keys)] : [];
}

const rows = SHORTCUT_GROUPS.flatMap((g) => g.rows);
const menuKeys = flat(menuTemplate({ recent: [] }, 'darwin', () => {})).flatMap(keysOf);

describe('the table of keys', () => {
  it('has every shortcut of the app’s menu, its roles’ too, and both that work anywhere on the Mac', () => {
    const listed = rows.map((r) => same(r.keys));
    for (const keys of [...menuKeys, ...GLOBAL_SHORTCUTS.map((s) => same(s.accelerator))])
      expect(listed, keys).toContain(keys);
  });

  it('has every key of an open image', () => {
    const ARROWS = ['up', 'down', 'left', 'right'];
    const names: Record<string, string> = { plus: '+', enter: 'Enter' };
    /* What a key does to the image, with its tool for text in hand, which has the most of them. */
    const does = (key: string, held: { metaKey?: boolean; shiftKey?: boolean } = {}) =>
      stageKey({ key, shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, ...held }, 'text').type;
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
    const all = [...printable, 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].flatMap((key) => [
      does(key),
      does(key, { metaKey: true }),
      does(key, { metaKey: true, shiftKey: true }),
    ]);
    const image = SHORTCUT_GROUPS.find((g) => g.name === 'An open image')?.rows ?? [];
    const listed = image.flatMap(({ keys }) => {
      const parts = keys.split('+');
      const held = { metaKey: parts.includes('mod'), shiftKey: parts.includes('shift') };
      return parts
        .filter((part) => part !== 'mod' && part !== 'shift' && part !== 'escape')
        .map((part) =>
          does(ARROWS.includes(part) ? `Arrow${part[0].toUpperCase()}${part.slice(1)}` : (names[part] ?? part), held),
        );
    });
    expect(new Set(listed)).toEqual(new Set(all.filter((type) => type !== 'none')));
    expect(listed).not.toContain('none');
  });

  it('gives the app no key that does nothing there', () => {
    const known = [...menuKeys, ...GLOBAL_SHORTCUTS.map((s) => same(s.accelerator))];
    // The terminal pane's own (terminalKeyAction).
    known.push(same('mod+k'), same('shift+mod+a'));
    for (const row of rows.filter((r) => r.app)) expect(known, row.keys).toContain(same(row.keys));
  });

  it('leaves a browser the keys its page has, under no empty heading', () => {
    const browser = shortcutGroups(false);
    expect(browser.flatMap((g) => g.rows).some((r) => r.app)).toBe(false);
    expect(browser.every((g) => g.rows.length > 0)).toBe(true);
    expect(browser.flatMap((g) => g.rows.map((r) => r.keys))).toEqual(rows.filter((r) => !r.app).map((r) => r.keys));
    expect(shortcutGroups(true)).toEqual(SHORTCUT_GROUPS);
  });

  it('feeds /help, which every client of the engine prints: the page’s keys and none of the app’s', () => {
    const help = PAGE_SHORTCUTS.join('\n');
    for (const key of ['`enter`', '`shift+enter`', '`cmd+enter`', '`↑`', '`/`', '`@path`', '`esc`', '`cmd+p`'])
      expect(help, key).toContain(key);
    for (const row of rows) {
      const does = `${row.does[0].toLowerCase()}${row.does.slice(1)}`;
      if (row.app) expect(help, row.does).not.toContain(does);
      else expect(help, row.does).toContain(does);
    }
    expect(PAGE_SHORTCUTS.every((line) => line.startsWith('- '))).toBe(true);
  });
});

describe('a key of the app’s menu', () => {
  /** The keydown a shortcut of the table makes. */
  const KEYS: Record<string, string> = { up: 'ArrowUp', down: 'ArrowDown', enter: 'Enter', space: ' ' };
  const pressed = (keys: string) => {
    const held = keys.split('+');
    const key = held.pop() as string;
    return {
      type: 'keydown',
      key: KEYS[key] ?? key,
      metaKey: held.includes('mod'),
      ctrlKey: held.includes('ctrl'),
      altKey: held.includes('alt'),
      shiftKey: held.includes('shift'),
      defaultPrevented: false,
      target: null,
    };
  };
  const moves = ['ctrl+mod+s', 'mod+[', 'mod+]', 'alt+mod+up', 'alt+mod+down', 'mod+/'];

  it('that moves about is in the table, and is no key of the page’s own or of the terminal’s', () => {
    for (const keys of moves) {
      expect(rows.find((r) => r.keys === keys)?.app, keys).toBe(true);
      const e = pressed(keys);
      // An empty box while a reply runs takes the most keys.
      const box = composerKey({ ...e, composing: false }, { text: '', busy: true, menu: 'none' } as never);
      expect(['none', 'openCommands'], keys).toContain(box.type);
      expect(previewKey(e), keys).toBeUndefined();
      expect(focusesSearch(e), keys).toBe(false);
      expect(isFindActionKey(e, 'MacIntel'), keys).toBe(false);
      expect(terminalKeyAction(e as never, false), keys).toBe('app');
      expect(terminalKeyAction(e as never, true), keys).toBe('app');
    }
  });

  it('that moves about never answers an approval', () => {
    const block = { choices: ['yes', 'no'] } as never;
    for (const keys of moves) expect(approvalKey(pressed(keys), block), keys).toBeUndefined();
    // What it is measured against: the two that do.
    expect(approvalKey(pressed('mod+enter'), block)).toBe('yes');
    expect(approvalKey({ ...pressed('escape'), key: 'Escape' }, block)).toBe('no');
  });
});

/**
 * The conversation page with the action search and the sheet, wired as main.tsx wires them. `approve` and `busy` are
 * the engine's frames, `requests` what it was sent, and `show` a change of page. With `app` it is the desktop's page.
 */
const SHEET = {
  stdin: {
    contents: `
      import { createElement as h, Fragment, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { allowHeld } from './web/src/approval';
      import { keepHeldEnter } from './web/src/focus';
      import { askShortcuts } from './web/src/shortcuts';
      import { Conversations } from './web/src/store';
      import { ActionSearch } from './web/src/views/ActionSearch';
      import { Conversation } from './web/src/views/Conversation';
      import { ShortcutsSheet } from './web/src/views/Shortcuts';
      export { allowHeld, askShortcuts };
      export async function start(app) {
        const listeners = new Set();
        const requests = [];
        const connection = {
          onSaved: () => () => {},
          onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          isReady: () => true,
          onState: () => () => {},
          onUnsure: () => () => {},
          follow: () => {},
          offers: () => false,
          capabilities: [],
          request: async (method, params) => {
            requests.push([method, params]);
            if (method === 'command.list') return { commands: [{ name: '/help', aliases: [], help: 'Help' }, { name: '/copy', aliases: [], help: 'Copy' }] };
            return method === 'session.open' ? { sessionId: 's', mode: 'code', model: 'm', title: 'T' } : {};
          },
        };
        const conversations = new Conversations(connection);
        await conversations.open({});
        let seq = 0;
        const frame = (controller) => {
          for (const fn of [...listeners]) fn({ kind: 'event', sessionId: 's', seq: ++seq, controller });
        };
        keepHeldEnter(window);
        let show;
        function Page() {
          const [route, setRoute] = useState({ page: 'conversation', id: 's' });
          show = setRoute;
          return h(Fragment, null,
            route.page === 'conversation' ? h(Conversation, { connection, conversations, sessionId: route.id }) : h('p', null, 'Another page'),
            h(ActionSearch, {
              route, connection, conversations, saved: { titles: async () => [] }, go: setRoute, fail: () => {},
              menu: (c) => c.kind === 'shortcuts' && askShortcuts('toggle'),
            }),
            h(ShortcutsSheet, { app, route }),
          );
        }
        const at = document.createElement('div');
        document.body.append(at);
        createRoot(at).render(h(Page));
        return {
          show: (route) => show(route),
          answers: () => requests.filter(([m]) => m === 'decision.answer' || m === 'turn.interrupt').map(([m]) => m),
          busy: () => frame({ kind: 'status.changed', mode: 'code', model: 'm', auto: false, planMode: false, busy: true }),
          ask: () => frame({ kind: 'prompt.requested', promptId: 'q', type: 'pick', title: 'Which?', items: ['One', 'Two'].map((label) => ({ label, value: label })) }),
          approve: (decisionId) =>
            frame({ kind: 'approval.requested', decisionId, tool: 'run_command', label: 'ls', command: 'ls', risk: 'exec', choices: ['yes', 'no'] }),
        };
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

const HELPERS = `
  document.documentElement.setAttribute('data-astryx-theme', 'neutral');
  const sheet = () => document.querySelector('dialog[open]:has(.shortcut-list)');
  const said = () => [...(sheet()?.querySelectorAll('dt') ?? [])].map((r) => r.textContent);
  const press = (key, o = {}) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...o });
    (document.activeElement ?? document.body).dispatchEvent(e);
    return e;
  };
  const toggle = async () => { T.askShortcuts('toggle'); await wait(); };
  const later = () => new Promise((r) => setTimeout(r, 500));
`;

// biome-ignore lint/suspicious/noExplicitAny: a page script returns any JSON value, as in test/terminal-harness.ts
const page = (script: string, o: { app?: boolean; size?: { width: number; height: number } } = {}): Promise<any> =>
  inPage({
    entry: SHEET,
    body: '',
    css: STYLES,
    size: o.size,
    focused: true,
    script: `${HELPERS}
      const p = await T.start(${o.app === true});
      await wait();
      const box = document.querySelector('.composer-text');
      ${script}`,
  });

describe.runIf(process.platform === 'darwin')('the shortcuts sheet', () => {
  it('opens from ⌘P in a browser, with the page’s own keys, and gives the keyboard back when it closes', async () => {
    const got = await page(`
      box.focus();
      press('p', { metaKey: true }); await wait();
      const search = document.querySelector('dialog.action-search[open] input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'keyboard');
      search.dispatchEvent(new Event('input', { bubbles: true })); await wait();
      press('Enter'); await wait();
      const opened = {
        name: sheet()?.getAttribute('aria-labelledby') ? document.getElementById(sheet().getAttribute('aria-labelledby')).textContent : sheet()?.getAttribute('aria-label'),
        within: sheet()?.contains(document.activeElement),
        said: said(),
        find: [...sheet().querySelectorAll('dt')].find((r) => r.textContent === 'Find any action')?.nextElementSibling.querySelector('[aria-label]').getAttribute('aria-label'),
      };
      await later();
      press('Escape'); await wait();
      return { opened, open: !!sheet(), back: document.activeElement === box };
    `);
    expect(got.opened.name).toBe('Keyboard shortcuts');
    expect(got.opened.within).toBe(true);
    expect(got.opened.said).toEqual(rows.filter((r) => !r.app).map((r) => r.does));
    expect(got.opened.find).toMatch(/Command/);
    expect([got.open, got.back]).toEqual([false, true]);
  }, 60_000);

  it('has the app’s keys in the app, where a second ⌘/ closes it, and another page', async () => {
    const got = await page(
      `
      await toggle();
      const app = said();
      await toggle();
      const again = !!sheet();
      await toggle();
      p.show({ page: 'health' }); await wait();
      return { app, again, turned: !!sheet() };
    `,
      { app: true },
    );
    expect(got.app).toEqual(rows.map((r) => r.does));
    expect([got.again, got.turned]).toEqual([false, false]);
  }, 60_000);

  it('leaves an approval that waits under it, and the reply, unanswered, and gives its keys back after', async () => {
    const got = await page(
      `
      p.busy();
      p.approve('d1');
      await later();
      box.focus();
      await toggle();
      const held = T.allowHeld();
      const allow = press('Enter', { metaKey: true }).defaultPrevented; await wait();
      const allowed = { open: !!sheet(), answers: p.answers() };
      press('Escape'); await wait();
      press('Escape'); await wait();
      const escaped = { open: !!sheet(), answers: p.answers(), held: T.allowHeld() };
      await later();
      press('Enter', { metaKey: true }); await wait();
      return { held, allow, allowed, escaped, answers: p.answers() };
    `,
      { app: true },
    );
    expect([got.held, got.allow]).toEqual([true, true]);
    expect(got.allowed).toEqual({ open: true, answers: [] });
    expect(got.escaped).toEqual({ open: false, answers: [], held: false });
    expect(got.answers).toEqual(['decision.answer']);
  }, 60_000);

  it('leaves ⌥⌘↑ and ⌥⌘↓ to the app’s menu, over a menu of the message box and a question', async () => {
    const got = await page(`
      const taken = (o) => ['ArrowUp', 'ArrowDown'].map((key) => press(key, o).defaultPrevented);
      const both = async () => { const chord = taken({ metaKey: true, altKey: true }); await wait(); return { chord, plain: taken() }; };
      p.busy();
      box.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, '/');
      box.dispatchEvent(new Event('input', { bubbles: true })); await wait();
      const inMenu = await both();
      p.ask(); await wait();
      document.querySelector('.prompt button').focus();
      return { inMenu, inQuestion: await both() };
    `);
    const chordOnly = { chord: [false, false], plain: [true, true] };
    expect(got).toEqual({ inMenu: chordOnly, inQuestion: chordOnly });
  }, 60_000);

  it('does not open over another dialog', async () => {
    const got = await page(`
      const over = document.createElement('dialog');
      document.body.append(over);
      over.showModal();
      await toggle();
      const covered = !!sheet();
      over.close();
      await toggle();
      return { covered, open: !!sheet() };
    `);
    expect(got).toEqual({ covered: false, open: true });
  }, 60_000);

  it.each([
    [375, 667],
    [1100, 700],
  ])(
    'fits a window %i wide, scrolling inside itself from the keyboard',
    async (width, height) => {
      const got = await page(
        `
        await toggle();
        await Promise.allSettled(document.getAnimations().map((a) => a.finished));
        const at = sheet().getBoundingClientRect();
        const fits = at.left >= 0 && at.right <= innerWidth && at.top >= 0 && at.bottom <= innerHeight;
        const all = [...sheet().querySelectorAll('dd, dt, h3')];
        const spills = all.filter((el) => {
          const r = el.getBoundingClientRect();
          return r.left < at.left || r.right > at.right || el.scrollWidth > el.clientWidth + 1;
        }).map((el) => el.textContent);
        const scroller = [sheet(), ...sheet().querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY));
        // The arrows scroll what is around the focus.
        const keys = scroller?.contains(document.activeElement);
        scroller?.scrollTo(0, scroller.scrollHeight);
        const reach = all.at(-1).getBoundingClientRect().bottom <= at.bottom;
        return { fits, spills, keys, reach, wide: scroller?.scrollWidth > scroller?.clientWidth };
      `,
        { app: true, size: { width, height } },
      );
      expect(got).toEqual({ fits: true, spills: [], keys: true, reach: true, wide: false });
    },
    60_000,
  );
});

/**
 * The app itself, with a bridge, and an engine behind its port that has three conversations saved. The page is a file
 * here, whose history takes no other address: `paths` has what the app asked it to be.
 */
const APP = {
  stdin: {
    contents: `
      export const states = [];
      export const paths = [];
      const commands = new Set();
      export const menu = (kind, o) => { for (const fn of [...commands]) fn({ kind, ...o }); };
      const now = Date.now();
      const sessions = ['a', 'b', 'c'].map((id, i) => ({ id, title: 'Title ' + id, cwd: '/w', mode: 'code', model: 'm', turns: 1, created: now - i, updated: now - i * 1000 }));
      const answer = ({ method, params }) => {
        if (method === 'sessions.list') return { sessions };
        if (method === 'session.attach') return { sessionId: params.sessionId, seq: 0, status: { mode: 'code', model: 'm', cwd: '/w', busy: false } };
        return {};
      };
      function requestPort() {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
          const frame = JSON.parse(data);
          const reply = frame.kind === 'hello'
            ? { kind: 'ready', engine: { version: '1', instance: 'i' }, capabilities: [] }
            : { kind: 'reply', requestId: frame.requestId, ok: true, result: answer(frame) };
          port1.postMessage(JSON.stringify(reply));
        };
        const arrives = new MessageEvent('message', { data: 'quail:port', ports: [port2], source: window, origin: location.origin });
        setTimeout(() => window.dispatchEvent(arrives));
      }
      export function start() {
        const push = history.pushState.bind(history);
        history.pushState = (state, title, path) => { paths.push(path); push(state, title); };
        globalThis.quailDesktop = {
          requestPort,
          state: (s) => states.push(s),
          onCommand: (fn) => { commands.add(fn); return () => commands.delete(fn); },
          recentFolders: async () => [],
          engineInfo: async () => ({ appVersion: '1', configPath: '', log: '' }),
          titleBarHidden: true,
        };
        require('./web/src/main');
      }`,
    resolveDir: process.cwd(),
    loader: 'tsx' as const,
  },
  loader: { '.css': 'empty' as const },
};

describe.runIf(process.platform === 'darwin')('the app’s window', () => {
  it('says where it can go and whether its sidebar shows, and goes there from the menu', async () => {
    const got = await inPage({
      entry: APP,
      body: '<div id="root"></div>',
      css: STYLES,
      size: { width: 1100, height: 700 },
      focused: true,
      script: `
        T.start();
        const settle = () => new Promise((r) => setTimeout(r, 700));
        // The moves the page last said it has, and whether its sidebar shows.
        const said = () => {
          const { sidebarHidden, ...state } = T.states.at(-1);
          const moves = ['canGoBack', 'canGoForward', 'hasPrevious', 'hasNext'].filter((name) => state[name]);
          return { moves, sidebarHidden, drawn: !document.querySelector('.shell-reveal') };
        };
        const after = async (...kinds) => { for (const kind of kinds) T.menu(kind); await settle(); return said(); };
        const steps = { opened: await after(), start: await after('newConversation') };
        steps.hidden = await after('toggleSidebar');
        steps.shown = await after('toggleSidebar');
        const inBox = () => document.activeElement?.matches('.composer-text') === true;
        document.querySelector('.composer-text').focus();
        steps.first = await after('nextConversation');
        // Pressed faster than a page comes in, each goes on from the one before; past the end nothing opens.
        steps.last = await after('nextConversation', 'nextConversation', 'nextConversation');
        const typing = inBox();
        // A row of the sidebar that has the keyboard keeps it.
        document.querySelector('[data-recent]').focus();
        steps.up = await after('previousConversation');
        const onRow = document.activeElement?.matches('[data-recent]') === true;
        steps.back = await after('back');
        T.menu('shortcuts'); await wait();
        return { steps, typing, onRow, paths: T.paths, sheet: !!document.querySelector('dialog[open]:has(.shortcut-list)') };
      `,
    });
    const at = (moves: string[], sidebarHidden = false) => ({ moves, sidebarHidden, drawn: !sidebarHidden });
    expect(got.steps).toMatchObject({
      opened: at(['hasNext']),
      start: at(['canGoBack', 'hasNext']),
      hidden: at(['canGoBack', 'hasNext'], true),
      shown: at(['canGoBack', 'hasNext']),
      first: at(['canGoBack', 'hasNext']),
      last: at(['canGoBack', 'hasPrevious']),
      up: at(['canGoBack', 'hasPrevious', 'hasNext']),
    });
    expect(got.steps.back.moves).toEqual(expect.arrayContaining(['canGoBack', 'canGoForward']));
    expect(got.paths).toEqual(['/', '/c/a', '/c/b', '/c/c', '/c/b']);
    // The message box had the keyboard before, so the next one's has it: the owner types on.
    expect([got.typing, got.onRow]).toEqual([true, true]);
    expect(got.sheet).toBe(true);
  }, 60_000);

  /* Runs the app in a window `width` wide, and returns the addresses it went to in each step of `script`. */
  const moved = (width: number, script: string) =>
    inPage({
      entry: APP,
      body: '<div id="root"></div>',
      css: STYLES,
      size: { width, height: 700 },
      focused: true,
      script: `
        T.start();
        const settle = () => new Promise((r) => setTimeout(r, 700));
        await settle();
        const after = async (...kinds) => {
          const from = T.paths.length;
          for (const kind of kinds) { T.menu(kind); await settle(); }
          return T.paths.slice(from);
        };
        ${script}`,
    });

  it('stays on its page while a dialog is open, whose marks or words would go with it unasked', async () => {
    const got = await moved(
      1100,
      `
      await after('nextConversation');
      const over = document.createElement('dialog');
      document.body.append(over);
      over.showModal();
      const held = await after('nextConversation', 'previousConversation', 'newConversation', 'forward', 'back');
      const stayed = T.states.at(-1).sessionId;
      over.remove();
      // The list of keys and the search hold nothing, and close as the page changes.
      T.menu('shortcuts'); await settle();
      const sheet = !!document.querySelector('dialog[open]:has(.shortcut-list)');
      const underSheet = await after('nextConversation');
      T.menu('findAction'); await settle();
      const search = !!document.querySelector('dialog.action-search[open]');
      const underSearch = await after('nextConversation');
      return { held, stayed, sheet, underSheet, search, underSearch, open: !!document.querySelector('dialog[open]') };`,
    );
    expect(got).toEqual({
      held: [],
      stayed: 'a',
      sheet: true,
      underSheet: ['/c/b'],
      search: true,
      underSearch: ['/c/c'],
      open: false,
    });
  }, 60_000);

  it('moves with the sidebar open over it in a narrow window', async () => {
    const got = await moved(
      480,
      `
      document.querySelector('[aria-label="Open navigation"], .astryx-mobile-nav-toggle, header button').click();
      await settle();
      const drawer = !!document.querySelector('dialog[open] .astryx-mobile-nav-drawer');
      return { drawer, went: await after('nextConversation') };`,
    );
    expect(got).toEqual({ drawer: true, went: ['/c/a'] });
  }, 60_000);

  it('shows its keys when another window asks, and leaves them there when it already does', async () => {
    const got = await moved(
      1100,
      `
      const shown = () => !!document.querySelector('dialog[open]:has(.shortcut-list)');
      const ask = async (o) => { T.menu('shortcuts', o); await settle(); return shown(); };
      return [await ask({ show: true }), await ask({ show: true }), await ask(), await ask()];`,
    );
    expect(got).toEqual([true, true, false, true]);
  }, 60_000);
});
