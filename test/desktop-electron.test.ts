import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeQuestion,
  conversationHidden,
  conversationPath,
  dockUpdate,
  ENGINE_STOPPED,
  engineStoppedNotice,
  PendingQuestion,
  quitQuestion,
  quitStep,
  signalStep,
  windowShowing,
} from '../electron/attention';
import { documentPagePath } from '../electron/documents';
import {
  type EngineChild,
  EngineSupervisor,
  EXIT_WAIT_MS,
  LogTail,
  restartDelayMs,
  SHUTDOWN_WAIT_MS,
} from '../electron/engineproc';
import { droppedFolder, linkAction } from '../electron/links';
import {
  type DockCommand,
  dockFolders,
  dockMenu,
  isForDocuments,
  type MenuCommand,
  type MenuState,
  menuTemplate,
} from '../electron/menu';
import {
  asEngineToMain,
  DEFAULT_NOTIFY,
  ENGINE_SHUTDOWN_GUARD_MS,
  type EngineToMain,
  type MainToEngine,
} from '../electron/messages';
import {
  asOpenedFolder,
  MAX_RECENT,
  recentFrom,
  withEgg,
  withOpened,
  withoutFolder,
  withPinned,
} from '../electron/recent';
import { APP_ORIGIN, APP_SECURITY_HEADERS, schemeTarget, schemeTile } from '../electron/scheme';
import {
  asWindowState,
  CommandInbox,
  cascadedSpot,
  MAX_WINDOWS,
  pagePath,
  restorable,
  settingsOpening,
  titleBarFor,
  visibleBounds,
  WINDOW_BUTTONS,
} from '../electron/windows';
import { type MapDisplay, mapsTarget, placeLink } from '../src/interaction/map';
import { SAME_SIGNAL_MS } from '../src/shutdown';
import { SECURITY_HEADERS } from '../src/web/static';
import { TileSource } from '../src/web/tiles';
import {
  commandAction,
  type DesktopCommand,
  HIDDEN_TITLE_BAR_ARG,
  LIQUID_GLASS_ARG,
  type RecentFolder,
  type WindowState,
} from '../web/src/desktop';
import { parseRoute } from '../web/src/router';

describe('linkAction', () => {
  it('sends http, https and mailto links to the default browser', () => {
    expect(linkAction('https://example.com')).toBe('external');
    expect(linkAction('http://example.com/a?b=c')).toBe('external');
    expect(linkAction('mailto:a@b.c')).toBe('external');
  });

  it('hands a plain phone number to macOS, and refuses one that dials anything more', () => {
    expect(linkAction('tel:+15035550142')).toBe('external');
    expect(linkAction('tel:5035550142')).toBe('external');
    for (const url of [
      'tel:',
      'tel:*21*5035550142#',
      'tel:5035550142,,9',
      'tel:5035550142;ext=9',
      'tel://5035550142',
    ]) {
      expect(linkAction(url), url).toBe('deny');
    }
  });

  it("keeps the app's own pages inside the window", () => {
    expect(linkAction('quail://app/c/x')).toBe('internal');
    expect(linkAction(`${APP_ORIGIN}/`)).toBe('internal');
  });

  it('refuses everything else, so nothing else can navigate a window', () => {
    for (const url of [
      'quail://other/x',
      'quail://user@app/c/x',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'not a url',
      '',
    ])
      expect(linkAction(url), url).toBe('deny');
  });

  it('opens a map\'s "Open in Maps" link outside the app, as any https link, and no Maps scheme of its own', () => {
    const route: MapDisplay = {
      kind: 'map',
      points: [
        { lat: 45.52025, lon: -122.67419, label: 'Portland, Oregon' },
        { lat: 45.52306, lon: -122.68133, label: "Powell's City of Books & Café" },
      ],
      route: [
        [45.52025, -122.67419],
        [45.52306, -122.68133],
      ],
      travel: 'car',
    };
    for (const url of [mapsTarget(route).url, placeLink(route.points[1])]) {
      expect(new URL(url).origin, url).toBe('https://maps.apple.com');
      expect(linkAction(url), url).toBe('external');
    }
    // The allow-list is not widened for the Maps app: its own schemes stay refused.
    expect(linkAction('maps://?ll=45.5,-122.6')).toBe('deny');
    expect(linkAction('maps:?q=coffee')).toBe('deny');
  });
});

describe('droppedFolder', () => {
  const folders = new Set(['/Users/me/work/app', '/Users/me/My Projects/site']);
  const isDirectory = (path: string) => folders.has(path);

  it('reads a folder dropped on a window from the file: address the window would have loaded', () => {
    expect(droppedFolder('file:///Users/me/work/app/', isDirectory)).toBe('/Users/me/work/app');
    expect(droppedFolder('file:///Users/me/work/app', isDirectory)).toBe('/Users/me/work/app');
    expect(droppedFolder('file:///Users/me/My%20Projects/site/', isDirectory)).toBe('/Users/me/My Projects/site');
    expect(droppedFolder('file://localhost/Users/me/work/app/', isDirectory)).toBe('/Users/me/work/app');
  });

  it('opens no package, which is a folder that Finder shows as a file', () => {
    const always = () => true;
    for (const name of ['Letter.rtfd', 'Notes.app/', 'My%20Plan.PAGES', 'quail.xcodeproj/'])
      expect(droppedFolder(`file:///Users/me/${name}`, always)).toBeUndefined();
    expect(droppedFolder('file:///Users/me/Notes.app/Contents', always)).toBe('/Users/me/Notes.app/Contents');
  });

  it('opens nothing for a file, a missing folder, another host or another scheme, which stay denied', () => {
    expect(droppedFolder('file:///Users/me/work/app/notes.md', isDirectory)).toBeUndefined();
    expect(droppedFolder('file:///Users/me/gone/', isDirectory)).toBeUndefined();
    expect(droppedFolder('file://server/Users/me/work/app/', isDirectory)).toBeUndefined();
    expect(droppedFolder('https://example.com/Users/me/work/app/', isDirectory)).toBeUndefined();
    expect(droppedFolder('quail://app/Users/me/work/app', isDirectory)).toBeUndefined();
    expect(droppedFolder('not a url', isDirectory)).toBeUndefined();
  });
});

describe('schemeTarget', () => {
  let staticRoot = '';
  beforeEach(() => {
    staticRoot = realpathSync(mkdtempSync(join(tmpdir(), 'quail-scheme-')));
    writeFileSync(join(staticRoot, 'index.html'), '<!doctype html>');
    writeFileSync(join(staticRoot, 'app.js'), '');
  });

  it("gives a page of the app its index.html, as quail web's server does", () => {
    expect(schemeTarget(staticRoot, 'quail://app/c/abc')).toMatchObject({
      ok: true,
      file: join(staticRoot, 'index.html'),
    });
    expect(schemeTarget(staticRoot, 'quail://app/app.js')).toMatchObject({
      ok: true,
      file: join(staticRoot, 'app.js'),
    });
  });

  it('serves nothing for another host', () => {
    expect(schemeTarget(staticRoot, 'quail://evil/app.js')).toMatchObject({ ok: false, status: 404 });
  });

  it('refuses a path that tries to leave the folder', () => {
    expect(schemeTarget(staticRoot, 'quail://app/..%2f..%2fetc')).toMatchObject({ ok: false, status: 400 });
  });

  it('ignores the query', () => {
    expect(schemeTarget(staticRoot, 'quail://app/sessions?q=x')).toMatchObject({ ok: true });
  });
});

describe('APP_SECURITY_HEADERS', () => {
  it("lets the app's pages compile WebAssembly for the terminal, and leaves quail web's policy without it", () => {
    const app = APP_SECURITY_HEADERS['Content-Security-Policy'];
    expect(app).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(app).toContain("default-src 'self'");
    expect(app).toContain("frame-ancestors 'none'");
    expect(app).not.toContain("'unsafe-eval'");
    expect(SECURITY_HEADERS['Content-Security-Policy']).not.toContain('wasm-unsafe-eval');
    expect(SECURITY_HEADERS['Content-Security-Policy']).not.toContain('script-src');
  });
});

describe('schemeTile', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('street')]);
  let asked: string[] = [];
  let tiles: TileSource;
  beforeEach(() => {
    asked = [];
    const dir = mkdtempSync(join(tmpdir(), 'quail-scheme-tiles-'));
    const fetch = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return url.toString().includes('/9/')
        ? new Response('busy', { status: 503 })
        : new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
    }) as typeof globalThis.fetch;
    tiles = new TileSource({ fetch, dir: () => dir });
  });

  it('leaves every request outside /tiles/ to schemeTarget', async () => {
    expect(await schemeTile('quail://app/app.js', 'GET', tiles)).toBeUndefined();
    expect(await schemeTile('quail://app/tilesx/1/0/0.png', 'GET', tiles)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('serves a tile through the engine, with the security headers, and the second from disk', async () => {
    const res = await schemeTile('quail://app/tiles/15/5241/11720.png', 'GET', tiles);
    expect(res?.status).toBe(200);
    expect(res?.headers.get('content-type')).toBe('image/png');
    expect(res?.headers.get('cache-control')).toMatch(/^private, max-age=/);
    expect(res?.headers.get('content-security-policy')).toContain("img-src 'self' data: blob:");
    expect(res?.headers.get('content-security-policy')).toBe(APP_SECURITY_HEADERS['Content-Security-Policy']);
    expect(Buffer.from(await (res as Response).arrayBuffer()).equals(PNG)).toBe(true);
    await schemeTile('quail://app/tiles/15/5241/11720.png', 'GET', tiles);
    expect(asked).toEqual(['https://tile.openstreetmap.org/15/5241/11720.png']);
  });

  it('refuses another host, a path that is not a tile, and answers 502 when the tile server fails', async () => {
    expect(await schemeTile('quail://evil/tiles/1/0/0.png', 'GET', tiles)).toBeUndefined();
    expect((await schemeTile('quail://app/tiles/1/2/0.png', 'GET', tiles))?.status).toBe(404);
    expect((await schemeTile('quail://app/tiles/01/0/0.png', 'GET', tiles))?.status).toBe(404);
    expect((await schemeTile('quail://app/tiles/9/0/0.png', 'GET', tiles))?.status).toBe(502);
    expect(asked).toEqual(['https://tile.openstreetmap.org/9/0/0.png']);
  });

  it('answers HEAD with no body', async () => {
    const res = await schemeTile('quail://app/tiles/2/1/1.png', 'HEAD', tiles);
    expect(res?.status).toBe(200);
    expect(res?.body).toBeNull();
  });
});

describe('restorable', () => {
  const bounds = { x: 10, y: 20, width: 800, height: 600 };

  it('keeps a conversation route and its bounds', () => {
    expect(restorable([{ path: '/c/abc', bounds }, { path: '/' }])).toEqual([
      { path: '/c/abc', bounds },
      { path: '/' },
    ]);
  });

  it('drops sign-in pages, unknown pages, non-objects and paths that are not strings', () => {
    const saved = [
      { path: '/signin' },
      { path: '/enroll' },
      { path: '/approve' },
      { path: '/nowhere' },
      { path: '//evil.example/c/x' },
      { path: 'sessions' },
      'not an object',
      null,
      { path: 42 },
      {},
      { path: '/sessions?q=x' },
      { path: '/sessions?folder=%2Fw%2Fsite' },
    ];
    expect(restorable(saved)).toEqual([{ path: '/sessions?q=x' }, { path: '/sessions?folder=%2Fw%2Fsite' }]);
  });

  it('keeps the window but not bounds that are malformed', () => {
    expect(restorable([{ path: '/memory', bounds: { x: 'a', y: 0, width: 1, height: 1 } }])).toEqual([
      { path: '/memory' },
    ]);
    expect(restorable([{ path: '/memory', bounds: { x: 0, y: 0, width: 0, height: 600 } }])).toEqual([
      { path: '/memory' },
    ]);
  });

  it(`reopens at most ${MAX_WINDOWS} windows`, () => {
    const saved = Array.from({ length: 15 }, (_, i) => ({ path: `/c/s${i}` }));
    expect(restorable(saved)).toHaveLength(MAX_WINDOWS);
    expect(restorable(saved)[0]).toEqual({ path: '/c/s0' });
  });

  it('gives nothing for a file that is not a list', () => {
    expect(restorable({ path: '/' })).toEqual([]);
    expect(restorable(undefined)).toEqual([]);
  });
});

describe('visibleBounds', () => {
  const screen = { x: 0, y: 0, width: 1512, height: 944 };

  it('keeps a window that is on a screen where it was', () => {
    const bounds = { x: 100, y: 50, width: 900, height: 700 };
    expect(visibleBounds(bounds, [screen])).toEqual(bounds);
  });

  it('keeps only the size of a window left on a display that is gone, so the system places it', () => {
    expect(visibleBounds({ x: 2000, y: 100, width: 900, height: 700 }, [screen])).toEqual({ width: 900, height: 700 });
    expect(visibleBounds({ x: 1500, y: 100, width: 900, height: 700 }, [screen])).toEqual({ width: 900, height: 700 });
  });

  it('keeps a window on a second screen while that screen is there', () => {
    const bounds = { x: 2000, y: 100, width: 900, height: 700 };
    expect(visibleBounds(bounds, [screen, { x: 1512, y: 0, width: 2560, height: 1415 }])).toEqual(bounds);
  });
});

describe('cascadedSpot', () => {
  const screen = { x: 0, y: 33, width: 1512, height: 911 };
  const size = { width: 1100, height: 760 };
  const at = (x: number, y: number) => ({ x, y, ...size });

  it('leaves the first window to the system', () => {
    expect(cascadedSpot(size, [], [screen])).toBeUndefined();
  });

  it('opens a window a step down and right of the one in front', () => {
    expect(cascadedSpot(size, [at(206, 108)], [screen])).toEqual({ x: 230, y: 132 });
  });

  it('never lands on a window already there, as when several files open at once from one window', () => {
    const open = [at(100, 50)];
    for (let i = 0; i < 12; i++)
      open.push({ ...size, ...(cascadedSpot(size, open, [screen]) as { x: number; y: number }) });
    expect(new Set(open.map((w) => `${w.x},${w.y}`)).size).toBe(open.length);
  });

  it('starts again at the top left of the same screen when the next step would leave it', () => {
    expect(cascadedSpot(size, [at(400, 170)], [screen])).toEqual({ x: 0, y: 33 });
    const right = { x: 1512, y: 0, width: 1512, height: 944 };
    expect(cascadedSpot(size, [at(1912, 180)], [screen, right])).toEqual({ x: 1512, y: 0 });
  });

  it('still steps when the screen is smaller than the window', () => {
    const small = { x: 0, y: 0, width: 1024, height: 640 };
    expect(cascadedSpot(size, [at(0, 0)], [small])).toEqual({ x: 24, y: 24 });
  });
});

describe('pagePath', () => {
  it("is the path and query of one of the app's own pages, and nothing for anything else", () => {
    expect(pagePath('quail://app/sessions?q=x')).toBe('/sessions?q=x');
    expect(pagePath('quail://app/')).toBe('/');
    expect(pagePath('https://example.com/c/x')).toBeUndefined();
    expect(pagePath('quail://other/c/x')).toBeUndefined();
  });
});

describe('asWindowState', () => {
  it('reads what a page says about its window', () => {
    const state = { sessionId: 's1', cwd: '/w', canStop: true, approvalWaiting: false };
    expect(asWindowState(state)).toEqual(state);
    expect(asWindowState({ canStop: false, approvalWaiting: true })).toEqual({ canStop: false, approvalWaiting: true });
    expect(asWindowState({ ...state, allowHeld: true })).toEqual({ ...state, allowHeld: true });
    const moves = { sidebarHidden: false, canGoBack: true, canGoForward: false, hasPrevious: true, hasNext: false };
    expect(asWindowState({ ...state, ...moves })).toEqual({ ...state, ...moves });
  });

  it('refuses anything else', () => {
    for (const bad of [
      null,
      'x',
      { canStop: 'yes', approvalWaiting: false },
      { canStop: true },
      { canStop: true, approvalWaiting: false, sessionId: 3 },
      { canStop: true, approvalWaiting: true, allowHeld: 'yes' },
      { canStop: true, approvalWaiting: true, questionWaiting: 1 },
      { canStop: true, approvalWaiting: true, sidebarHidden: 'no' },
      { canStop: true, approvalWaiting: true, hasNext: 'c2' },
    ])
      expect(asWindowState(bad)).toBeUndefined();
  });
});

describe('recent folders', () => {
  it('puts the folder opened last first, once, and keeps at most the limit', () => {
    let list = withOpened([], { path: '/a', mode: 'code' }, 1);
    list = withOpened(list, { path: '/b', mode: 'chat' }, 2);
    list = withOpened(list, { path: '/a', mode: 'ask' }, 3);
    expect(list).toEqual([
      { path: '/a', mode: 'ask', openedAt: 3 },
      { path: '/b', mode: 'chat', openedAt: 2 },
    ]);
    for (let i = 0; i < MAX_RECENT + 5; i++) list = withOpened(list, { path: `/f${i}`, mode: 'code' }, 10 + i);
    expect(list).toHaveLength(MAX_RECENT);
    expect(list[0].path).toBe(`/f${MAX_RECENT + 4}`);
  });

  it('forgets a folder', () => {
    const list = [
      { path: '/a', mode: 'code' as const, openedAt: 2 },
      { path: '/b', mode: 'code' as const, openedAt: 1 },
    ];
    expect(withoutFolder(list, '/a')).toEqual([list[1]]);
  });

  it('reads the saved list newest first and drops what is malformed', () => {
    const saved = [
      { path: '/old', mode: 'code', openedAt: 1 },
      { path: 'relative', mode: 'code', openedAt: 5 },
      { path: '/bad-mode', mode: 'shell', openedAt: 5 },
      { path: '/no-time', mode: 'chat' },
      'junk',
      null,
      42,
      { path: '/new', mode: 'chat', openedAt: 9 },
      { path: '/new', mode: 'code', openedAt: 3 },
    ];
    expect(recentFrom(saved)).toEqual([
      { path: '/new', mode: 'chat', openedAt: 9 },
      { path: '/old', mode: 'code', openedAt: 1 },
    ]);
    expect(recentFrom({})).toEqual([]);
  });

  it('accepts only an absolute folder and a known mode from a page', () => {
    expect(asOpenedFolder({ path: '/w', mode: 'code' })).toEqual({ path: '/w', mode: 'code' });
    expect(asOpenedFolder({ path: '/w', mode: 'code', extra: 1 })).toEqual({ path: '/w', mode: 'code' });
    for (const bad of [null, { path: 'w', mode: 'code' }, { path: '/w', mode: 'root' }, { path: 1, mode: 'chat' }])
      expect(asOpenedFolder(bad)).toBeUndefined();
  });

  describe('that are pinned', () => {
    const a = { path: '/a', mode: 'code' as const, openedAt: 2 };
    const b = { path: '/b', mode: 'work' as const, openedAt: 1 };
    /* The list as the next launch reads it from recent.json. */
    const saved = (list: RecentFolder[]) => recentFrom(JSON.parse(JSON.stringify(list)));
    /* `count` folders opened one after the other from `from` on, none of them pinned. */
    const openedAfter = (list: RecentFolder[], count: number, from: number) => {
      let next = list;
      for (let i = 0; i < count; i++) next = withOpened(next, { path: `/f${i}`, mode: 'code' }, from + i);
      return next;
    };

    it('stay pinned over a restart, and when opened again in the same mode or another', () => {
      let list = withPinned([a, b], '/b', true, 5);
      expect(saved(list)).toEqual([a, { ...b, pinnedAt: 5 }]);
      list = withOpened(list, { path: '/b', mode: 'work' }, 6);
      expect(list).toEqual([{ ...b, openedAt: 6, pinnedAt: 5 }, a]);
      list = withOpened(list, { path: '/b', mode: 'ask' }, 7);
      expect(saved(list)).toEqual([{ path: '/b', mode: 'ask', openedAt: 7, pinnedAt: 5 }, a]);
    });

    it('keep their place in the list, which stays newest opened first', () => {
      const list = withPinned(withPinned([a, b], '/b', true, 5), '/a', true, 6);
      expect(list.map((f) => f.path)).toEqual(['/a', '/b']);
      expect(saved(list)).toEqual(list);
    });

    it('are not pinned any more once unpinned or forgotten', () => {
      const list = withPinned([a, b], '/b', true, 5);
      const unpinned = withPinned(list, '/b', false, 6);
      expect(unpinned).toEqual([a, b]);
      expect(unpinned[1]).not.toHaveProperty('pinnedAt');
      const again = withOpened(withoutFolder(list, '/b'), { path: '/b', mode: 'work' }, 7);
      expect(again[0]).toEqual({ ...b, openedAt: 7 });
    });

    it('change nothing for a path the list does not hold', () => {
      const list = [a, b];
      for (const path of ['/c', '/a/', '/a/b', '']) {
        expect(withPinned(list, path, true, 5)).toBe(list);
        expect(withPinned(list, path, false, 5)).toBe(list);
      }
    });

    const egg = { shell: 'sky', marks: 'navy', pattern: 'bands', seed: 7 } as const;

    it('keep the egg chosen for them over a restart, a pin and when opened again, until it is taken off', () => {
      let list = withEgg([a, b], '/b', egg);
      expect(saved(list)).toEqual([a, { ...b, egg }]);
      list = withPinned(withPinned(list, '/b', true, 5), '/b', false, 6);
      list = withOpened(list, { path: '/b', mode: 'ask' }, 7);
      expect(list).toEqual([{ path: '/b', mode: 'ask', openedAt: 7, egg }, a]);
      const other = { ...egg, seed: 8 };
      expect(withEgg(list, '/b', other)[0].egg).toEqual(other);
      expect(withEgg(list, '/b', undefined)[0]).not.toHaveProperty('egg');
      expect(withOpened(withoutFolder(list, '/b'), { path: '/b', mode: 'ask' }, 8)[0]).not.toHaveProperty('egg');
    });

    it('take no egg for a path the list does not hold', () => {
      const list = [a, b];
      expect(withEgg(list, '/c', egg)).toBe(list);
      expect(withEgg(list, '/a/', undefined)).toBe(list);
    });

    it('lose an egg the file has wrong, or that only a newer quail knows, and stay in the list with their pin', () => {
      for (const wrong of [null, 'sky', {}, { ...egg, shell: 'opal' }, { ...egg, seed: -1 }])
        expect(recentFrom([{ ...a, pinnedAt: 5, egg: wrong }])).toStrictEqual([{ ...a, pinnedAt: 5 }]);
    });

    it('stay however many were opened since, beside as many others as the list keeps', () => {
      const list = openedAfter(withPinned([b], '/b', true, 5), MAX_RECENT + 5, 10);
      expect(list).toHaveLength(MAX_RECENT + 1);
      expect(list.at(-1)).toEqual({ ...b, pinnedAt: 5 });
      expect(list.at(-2)?.path).toBe('/f5');
      expect(saved(list)).toEqual(list);
    });

    it('leave the list once unpinned when enough others were opened since', () => {
      const list = openedAfter(withPinned([b], '/b', true, 5), MAX_RECENT, 10);
      expect(withPinned(list, '/b', false, 50)).toEqual(list.slice(0, MAX_RECENT));
    });

    it('lose a pin the file has wrong, and stay in the list', () => {
      for (const pinnedAt of ['5', null, true, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
        const [folder] = recentFrom([{ ...a, pinnedAt }]);
        expect(folder).toEqual(a);
        expect(folder).not.toHaveProperty('pinnedAt');
      }
    });

    it('are pinned by withPinned alone: a page that says it opened one can’t pin it that way', () => {
      expect(asOpenedFolder({ path: '/w', mode: 'code', pinnedAt: 5 })).toEqual({ path: '/w', mode: 'code' });
    });
  });
});

describe('restartDelayMs', () => {
  it('backs off over exits in the last minute and stops at the sixth', () => {
    const now = 1_000_000;
    const exits: number[] = [];
    const delays: (number | undefined)[] = [];
    for (let i = 0; i < 6; i++) {
      exits.push(now - 5_000 + i * 1_000);
      delays.push(restartDelayMs(exits, now));
    }
    expect(delays).toEqual([0, 1000, 2000, 4000, 8000, undefined]);
  });

  it('does not count an exit older than a minute', () => {
    const now = 1_000_000;
    expect(restartDelayMs([now - 61_000, now - 1_000], now)).toBe(0);
    expect(restartDelayMs([now - 120_000, now - 61_000, now - 2_000, now - 1_000], now)).toBe(1000);
  });
});

describe('LogTail', () => {
  it('keeps the last lines, joining lines split across chunks', () => {
    const tail = new LogTail(3);
    tail.push('one\ntw');
    tail.push('o\nthree\nfour\nfi');
    expect(tail.text()).toBe('three\nfour\nfi');
    tail.push('ve\n');
    expect(tail.text()).toBe('three\nfour\nfive');
  });
});

/** A fake utility process: what the supervisor posted to it, and ways to make it speak, exit or be killed. */
class FakeChild implements EngineChild<string> {
  posted: { msg: MainToEngine; ports: string[] }[] = [];
  killed = false;
  private messageFns: ((data: unknown) => void)[] = [];
  private exitFns: ((code: number) => void)[] = [];
  private stderrFns: ((text: string) => void)[] = [];
  postMessage(msg: MainToEngine, ports: string[] = []) {
    this.posted.push({ msg, ports });
  }
  onMessage(fn: (data: unknown) => void) {
    this.messageFns.push(fn);
  }
  onExit(fn: (code: number) => void) {
    this.exitFns.push(fn);
  }
  onStderr(fn: (text: string) => void) {
    this.stderrFns.push(fn);
  }
  kill() {
    this.killed = true;
  }
  say(msg: EngineToMain) {
    for (const fn of this.messageFns) fn(msg);
  }
  exit(code: number) {
    for (const fn of this.exitFns) fn(code);
  }
  stderr(text: string) {
    for (const fn of this.stderrFns) fn(text);
  }
  ready() {
    this.say({ type: 'ready', version: '1.2.3', notify: { on: true, afterSeconds: 20 } });
  }
}

describe('asEngineToMain', () => {
  it('passes well-formed messages through, keeping only their own fields', () => {
    expect(
      asEngineToMain({ type: 'ready', version: '1.2.3', notify: { on: false, afterSeconds: 5 }, extra: 1 }),
    ).toEqual({ type: 'ready', version: '1.2.3', notify: { on: false, afterSeconds: 5 } });
    const controller = { kind: 'approval.requested', decisionId: 'd1', label: 'rm -rf /' };
    expect(asEngineToMain({ type: 'attention', sessionId: 's', cwd: '/w', controller, extra: 1 })).toEqual({
      type: 'attention',
      sessionId: 's',
      cwd: '/w',
      controller,
    });
    expect(asEngineToMain({ type: 'closed', extra: 1 })).toEqual({ type: 'closed' });
  });

  it('keeps a ready whose notify settings are malformed, with the defaults in their place', () => {
    for (const notify of [undefined, null, 'on', 3, [], {}])
      expect(asEngineToMain({ type: 'ready', version: '1', notify }), String(notify)).toEqual({
        type: 'ready',
        version: '1',
        notify: DEFAULT_NOTIFY,
      });
    for (const afterSeconds of [-1, Number.NaN, Number.POSITIVE_INFINITY, '20', null])
      expect(asEngineToMain({ type: 'ready', version: '1', notify: { on: false, afterSeconds } })).toEqual({
        type: 'ready',
        version: '1',
        notify: { on: false, afterSeconds: DEFAULT_NOTIFY.afterSeconds },
      });
    for (const on of ['false', 0, 1, null])
      expect(asEngineToMain({ type: 'ready', version: '1', notify: { on, afterSeconds: 0 } })).toEqual({
        type: 'ready',
        version: '1',
        notify: { on: DEFAULT_NOTIFY.on, afterSeconds: 0 },
      });
    expect(DEFAULT_NOTIFY).toEqual({ on: true, afterSeconds: 20 });
  });

  it('keeps a ready whose version is not a string, since the engine is still ready', () => {
    expect(asEngineToMain({ type: 'ready', version: 7, notify: DEFAULT_NOTIFY })).toEqual({
      type: 'ready',
      version: 'unknown',
      notify: DEFAULT_NOTIFY,
    });
  });

  it('reads the lists of conversations entry by entry, leaving out what is not one', () => {
    const row = { sessionId: 's', title: 'Fix it', cwd: '/w' };
    expect(
      asEngineToMain({
        type: 'conversations',
        waiting: [{ ...row, extra: 1 }, null, 'x', { ...row, sessionId: 1 }, { ...row, cwd: undefined }],
        running: 'none',
        unseen: [
          { ...row, title: null },
          { ...row, title: 7 },
        ],
        extra: 1,
      }),
    ).toEqual({
      type: 'conversations',
      waiting: [row],
      running: [],
      unseen: [
        { ...row, title: null },
        { ...row, title: null },
      ],
    });
    expect(asEngineToMain({ type: 'conversations' })).toEqual({
      type: 'conversations',
      waiting: [],
      running: [],
      unseen: [],
    });
  });

  it('drops an attention whose session or folder is not a string', () => {
    for (const bad of [
      { sessionId: 1, cwd: '/w' },
      { cwd: '/w' },
      { sessionId: 's', cwd: null },
      { sessionId: 's', cwd: ['/w'] },
      { sessionId: 's' },
    ])
      expect(asEngineToMain({ type: 'attention', controller: { kind: 'turn.started' }, ...bad })).toBeUndefined();
  });

  it('drops anything that is not a message the main process knows', () => {
    for (const bad of [null, undefined, 'ready', 42, [], {}, { type: 'connect' }, { type: 'shutdown' }])
      expect(asEngineToMain(bad)).toBeUndefined();
  });
});

describe('EngineSupervisor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function supervise() {
    const children: FakeChild[] = [];
    const stopped: { code: number; restartInMs?: number; failure?: string }[] = [];
    const closedPorts: string[] = [];
    const logged: string[] = [];
    const messages: EngineToMain[] = [];
    const supervisor = new EngineSupervisor<string>({
      fork: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
      onStopped: (s) => stopped.push(s),
      onMessage: (m) => messages.push(m),
      onLog: (text) => logged.push(text),
      closePort: (p) => closedPorts.push(p),
    });
    const last = () => children[children.length - 1];
    return { supervisor, children, last, stopped, closedPorts, logged, messages };
  }

  it('holds a window’s port until the engine is ready, then hands it over', () => {
    const s = supervise();
    expect(s.supervisor.connect('early')).toBe(true);
    s.supervisor.start();
    expect(s.last().posted).toEqual([]);
    s.last().ready();
    expect(s.last().posted).toEqual([{ msg: { type: 'connect' }, ports: ['early'] }]);
    s.supervisor.connect('later');
    expect(s.last().posted[1]).toEqual({ msg: { type: 'connect' }, ports: ['later'] });
    expect(s.messages[0]).toMatchObject({ type: 'ready' });
  });

  it('tells a ready engine the Mac woke, and drops it for an engine that is starting or gone', () => {
    const s = supervise();
    s.supervisor.tell({ type: 'resumed' });
    s.supervisor.start();
    s.supervisor.tell({ type: 'resumed' });
    expect(s.last().posted).toEqual([]);
    s.last().ready();
    s.supervisor.tell({ type: 'resumed' });
    expect(s.last().posted).toEqual([{ msg: { type: 'resumed' }, ports: [] }]);
  });

  it('writes the engine’s output and when it was ready to the log', () => {
    const s = supervise();
    s.supervisor.start();
    s.last().stderr('quail: config ui.notify must be true or false\n');
    s.last().ready();
    expect(s.logged.join('')).toContain('quail: config ui.notify must be true or false');
    expect(s.supervisor.info().log).toMatch(/ready/);
  });

  it('restarts an engine that exits, tells the windows, and queues ports meanwhile', () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    s.last().exit(1);
    expect(s.stopped).toEqual([{ code: 1, restartInMs: 0 }]);
    s.supervisor.connect('during restart');
    vi.advanceTimersByTime(0);
    expect(s.children).toHaveLength(2);
    expect(s.last().posted).toEqual([]);
    s.last().ready();
    expect(s.last().posted).toEqual([{ msg: { type: 'connect' }, ports: ['during restart'] }]);
  });

  it('remembers the last unexpected exit after the engine came back, so Settings can show why it stopped', () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    expect(s.supervisor.info().lastExit).toBeUndefined();
    vi.setSystemTime(1_800_000_000_000);
    s.last().stderr('TypeError: boom\n');
    s.last().exit(3);
    vi.advanceTimersByTime(0);
    s.last().ready();
    const info = s.supervisor.info();
    expect(info.failure).toBeUndefined();
    expect(info.lastExit).toEqual({ code: 3, at: 1_800_000_000_000 });
    expect(info.log).toContain('TypeError: boom');
  });

  it('does not count the exit Quit asked for as a stop', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    const shutdown = s.supervisor.shutdown();
    s.last().exit(0);
    await shutdown;
    expect(s.supervisor.info().lastExit).toBeUndefined();
  });

  it('closes ports that were waiting for an engine that then exited', () => {
    const s = supervise();
    s.supervisor.start();
    s.supervisor.connect('waiting');
    s.last().exit(1);
    expect(s.closedPorts).toEqual(['waiting']);
  });

  it('backs off on an engine that keeps failing at startup, then gives up and keeps why', () => {
    const s = supervise();
    s.supervisor.start();
    for (const delay of [0, 1000, 2000, 4000, 8000]) {
      s.last().stderr('Unknown profile "fast"\n');
      s.last().exit(1);
      expect(s.stopped.at(-1)).toEqual({ code: 1, restartInMs: delay });
      const before = s.children.length;
      vi.advanceTimersByTime(Math.max(delay - 1, 0));
      if (delay > 0) expect(s.children).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(s.children).toHaveLength(before + 1);
    }
    s.last().exit(1);
    const last = s.stopped.at(-1);
    expect(last?.restartInMs).toBeUndefined();
    expect(last?.failure).toMatch(/stopped 6 times in a minute/);
    vi.advanceTimersByTime(60_000);
    expect(s.children).toHaveLength(6);
    const info = s.supervisor.info();
    expect(info.failure).toBe(last?.failure);
    expect(info.log).toContain('Unknown profile "fast"');
  });

  it('ignores a message or exit from an engine it already replaced', () => {
    const s = supervise();
    s.supervisor.start();
    const first = s.last();
    first.exit(1);
    vi.advanceTimersByTime(0);
    first.exit(1);
    first.ready();
    expect(s.stopped).toHaveLength(1);
    s.supervisor.connect('p');
    expect(s.last().posted).toEqual([]);
  });

  it('shuts down by asking the engine and finishes when it says closed', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    let done = false;
    const shutdown = s.supervisor.shutdown().then(() => {
      done = true;
    });
    expect(s.last().posted.at(-1)).toEqual({ msg: { type: 'shutdown' }, ports: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    s.last().say({ type: 'closed' });
    await shutdown;
    expect(s.last().killed).toBe(false);
    s.last().exit(0);
    expect(s.stopped).toEqual([]);
    expect(s.children).toHaveLength(1);
  });

  it('counts the engine exiting as shutdown finished, since closed may never arrive', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    const shutdown = s.supervisor.shutdown();
    s.last().exit(0);
    await shutdown;
    expect(s.last().killed).toBe(false);
    expect(s.stopped).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.children).toHaveLength(1);
  });

  it("kills the engine only after the engine's own guard has had its turn, so its exit handlers run", async () => {
    // The engine exits through process.exit after ENGINE_SHUTDOWN_GUARD_MS, which stops run_command's background
    // jobs, MCP servers and language servers; a kill before that would leave them running after Quit.
    expect(SHUTDOWN_WAIT_MS).toBeGreaterThan(ENGINE_SHUTDOWN_GUARD_MS);
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    const shutdown = s.supervisor.shutdown();
    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAIT_MS - 1);
    expect(s.last().killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await shutdown;
    expect(s.last().killed).toBe(true);
  });

  it('ends an engine that is still saving through its own exit, so its exit handlers run', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().ready();
    void s.supervisor.shutdown();
    let done = false;
    const gone = s.supervisor.exitNow().then(() => {
      done = true;
    });
    expect(s.last().posted.at(-1)).toEqual({ msg: { type: 'exit' }, ports: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    s.last().exit(1);
    await gone;
    expect(s.last().killed).toBe(false);
    expect(s.children).toHaveLength(1);
  });

  it('kills an engine too stuck to exit, and has nothing to wait for without one', async () => {
    const s = supervise();
    await s.supervisor.exitNow();
    s.supervisor.start();
    s.last().ready();
    void s.supervisor.shutdown();
    const gone = s.supervisor.exitNow();
    await vi.advanceTimersByTimeAsync(EXIT_WAIT_MS);
    await gone;
    expect(s.last().killed).toBe(true);
  });

  it('does not restart, start or take ports once shutdown began', async () => {
    const s = supervise();
    s.supervisor.start();
    s.last().exit(1);
    await s.supervisor.shutdown();
    vi.advanceTimersByTime(60_000);
    expect(s.children).toHaveLength(1);
    s.supervisor.start();
    expect(s.children).toHaveLength(1);
    expect(s.supervisor.connect('late')).toBe(false);
    expect(s.closedPorts).toContain('late');
  });

  it('after giving up, a port is closed, not queued, so the window can be told the engine stopped', () => {
    const s = supervise();
    s.supervisor.start();
    for (let i = 0; i < 6; i++) {
      s.last().exit(1);
      vi.advanceTimersByTime(8_000);
    }
    expect(s.supervisor.info().failure).toMatch(/stopped 6 times in a minute/);
    expect(s.supervisor.connect('after giving up')).toBe(false);
    expect(s.closedPorts).toEqual(['after giving up']);
    s.supervisor.start();
    expect(s.children).toHaveLength(6);
  });

  it('starts again when the owner asks after it gave up, with a fresh count of its exits', () => {
    const s = supervise();
    s.supervisor.start();
    s.supervisor.startAgain();
    expect(s.children).toHaveLength(1);
    for (let i = 0; i < 6; i++) {
      s.last().exit(1);
      vi.advanceTimersByTime(8_000);
    }
    s.supervisor.startAgain();
    expect(s.children).toHaveLength(7);
    expect(s.supervisor.info().failure).toBeUndefined();
    expect(s.supervisor.connect('asked again')).toBe(true);
    s.last().ready();
    expect(s.last().posted).toEqual([{ msg: { type: 'connect' }, ports: ['asked again'] }]);
    s.last().exit(1);
    expect(s.stopped.at(-1)).toEqual({ code: 1, restartInMs: 0 });
  });

  it('does not start again once the app is quitting', () => {
    const s = supervise();
    s.supervisor.start();
    for (let i = 0; i < 6; i++) {
      s.last().exit(1);
      vi.advanceTimersByTime(8_000);
    }
    void s.supervisor.shutdown();
    s.supervisor.startAgain();
    expect(s.children).toHaveLength(6);
  });

  it('passes on only well-formed messages, and is ready even when the ready is malformed', () => {
    const s = supervise();
    s.supervisor.start();
    s.supervisor.connect('port-a');
    s.last().say({ type: 'ready', version: 9, notify: 'loud' } as unknown as EngineToMain);
    expect(s.last().posted).toEqual([{ msg: { type: 'connect' }, ports: ['port-a'] }]);
    s.last().say({ type: 'attention', sessionId: 's', cwd: 42, controller: {} } as unknown as EngineToMain);
    expect(s.messages).toEqual([{ type: 'ready', version: 'unknown', notify: DEFAULT_NOTIFY }]);
  });

  it('treats an engine that cannot be forked as one that exited', () => {
    let forks = 0;
    const stopped: { code: number; restartInMs?: number }[] = [];
    const supervisor = new EngineSupervisor<string>({
      fork: () => {
        forks++;
        throw new Error('no such file');
      },
      onStopped: (s) => stopped.push(s),
    });
    supervisor.start();
    expect(stopped[0]).toMatchObject({ restartInMs: 0 });
    expect(supervisor.info().log).toContain('no such file');
    vi.advanceTimersByTime(60_000);
    expect(forks).toBe(6);
    expect(supervisor.info().failure).toBeDefined();
  });
});

describe('quitQuestion', () => {
  it('asks nothing when no turn runs', () => {
    expect(quitQuestion({ waiting: 3, running: 0 })).toBeUndefined();
  });

  it('says how many conversations are running a turn, and that each is saved', () => {
    expect(quitQuestion({ waiting: 0, running: 1 })).toBe(
      'A turn is still running in 1 conversation. Quit anyway? Each one is saved up to where it stops.',
    );
    expect(quitQuestion({ waiting: 1, running: 2 })).toBe(
      'A turn is still running in 2 conversations. Quit anyway? Each one is saved up to where it stops.',
    );
  });

  it('asks when a terminal is running a command, alone or beside a running turn', () => {
    expect(quitQuestion({ waiting: 0, running: 0 }, false)).toBeUndefined();
    expect(quitQuestion({ waiting: 0, running: 0 }, true)).toBe(
      'A command is still running in a terminal. Quit anyway? Quitting ends it.',
    );
    expect(quitQuestion({ waiting: 0, running: 1 }, true)).toBe(
      'A turn is still running in 1 conversation, and a command in a terminal. Quit anyway? Each conversation is saved up to where it stops, and the command ends.',
    );
  });
});

describe('signalStep', () => {
  it('quits on the first signal, whatever is under way', () => {
    expect(signalStep({ shuttingDown: false })).toBe('quit');
    expect(signalStep({ shuttingDown: true })).toBe('quit');
  });

  it('takes a signal straight after another as the same one', () => {
    expect(signalStep({ sinceLastMs: 5, shuttingDown: true })).toBe('ignore');
    expect(signalStep({ sinceLastMs: 5, shuttingDown: false })).toBe('ignore');
  });

  it('ends the app on a later one while the engine saves, and asks again when the last Quit was cancelled', () => {
    expect(signalStep({ sinceLastMs: SAME_SIGNAL_MS, shuttingDown: true })).toBe('exit');
    expect(signalStep({ sinceLastMs: SAME_SIGNAL_MS, shuttingDown: false })).toBe('quit');
  });
});

describe('closeQuestion', () => {
  it('says what closing a pane or a window would end', () => {
    expect(closeQuestion('pane')).toBe(
      'A command is still running in this terminal. Close it anyway? Closing it ends the command.',
    );
    expect(closeQuestion('window')).toBe(
      'A command is still running in a terminal in this window. Close it anyway? Closing it ends the command.',
    );
  });
});

describe('quitStep', () => {
  const running = { waiting: 0, running: 1 };
  const idle = { waiting: 2, running: 0 };
  const step = (o: Partial<Parameters<typeof quitStep>[0]>) =>
    quitStep({ shuttingDown: false, asking: false, bySignal: false, counts: idle, ...o });

  it('shuts down at once when no turn runs', () => {
    expect(step({})).toEqual({ kind: 'shutDown' });
  });

  it('asks first while a turn runs, and waits for the answer when Quit comes again', () => {
    expect(step({ counts: running })).toEqual({ kind: 'ask', question: quitQuestion(running) });
    expect(step({ counts: running, asking: true })).toEqual({ kind: 'wait' });
  });

  it('never asks or waits on the question for a quit from a signal, which has nobody at the dialog', () => {
    expect(step({ counts: running, bySignal: true })).toEqual({ kind: 'shutDown' });
    expect(step({ counts: running, bySignal: true, asking: true })).toEqual({ kind: 'shutDown' });
  });

  it('asks first while a terminal runs a command, though no turn runs', () => {
    expect(step({ terminalBusy: true })).toEqual({ kind: 'ask', question: quitQuestion(idle, true) });
    expect(step({ terminalBusy: true, bySignal: true })).toEqual({ kind: 'shutDown' });
  });

  it('never asks for a quit from a macOS logout or shut down, which counts as a signal so the logout is not held up', () => {
    expect(step({ counts: running, terminalBusy: true, bySignal: true })).toEqual({ kind: 'shutDown' });
  });

  it('waits once shutdown has begun', () => {
    expect(step({ shuttingDown: true })).toEqual({ kind: 'wait' });
    expect(step({ shuttingDown: true, bySignal: true })).toEqual({ kind: 'wait' });
  });
});

describe('PendingQuestion', () => {
  it('is asking while the dialog is up and not after it is answered', async () => {
    const question = new PendingQuestion();
    let answer: (yes: boolean) => void = () => {};
    const asked = question.ask(() => new Promise((resolve) => (answer = resolve)));
    expect(question.asking).toBe(true);
    answer(true);
    expect(await asked).toBe(true);
    expect(question.asking).toBe(false);
  });

  it('counts a dialog that fails as Cancel, so Quit is never left waiting on it', async () => {
    const question = new PendingQuestion();
    expect(await question.ask(() => Promise.reject(new Error('no window')))).toBe(false);
    expect(question.asking).toBe(false);
  });
});

describe('engineStoppedNotice', () => {
  it('says Quail is restarting the engine while a restart is coming', () => {
    expect(engineStoppedNotice({ code: 1, restartInMs: 0 })).toEqual(ENGINE_STOPPED);
    expect(ENGINE_STOPPED).toEqual({
      title: 'Quail’s engine stopped',
      body: 'Quail is restarting it. Open Settings to see why it stopped.',
    });
  });

  it('says Quail could not restart it once the supervisor has given up', () => {
    expect(engineStoppedNotice({ code: 1, failure: 'It stopped 6 times.' })).toEqual({
      title: ENGINE_STOPPED.title,
      body: "Quail couldn't restart it. Open Settings to see why it stopped.",
    });
  });
});

const state = (s: Partial<WindowState> = {}): WindowState => ({ canStop: false, approvalWaiting: false, ...s });

describe('conversationHidden', () => {
  it('is false only when the focused window shows the conversation', () => {
    expect(conversationHidden('a', state({ sessionId: 'a' }))).toBe(false);
  });

  it('is true when the app is not focused, or the focused window shows something else', () => {
    expect(conversationHidden('a', undefined)).toBe(true);
    expect(conversationHidden('a', state({ sessionId: 'b' }))).toBe(true);
    expect(conversationHidden('a', state())).toBe(true);
  });
});

describe('windowShowing', () => {
  const windows: [number, WindowState][] = [
    [1, state({ sessionId: 'x' })],
    [2, state({ sessionId: 'a' })],
    [3, state({ sessionId: 'a' })],
  ];

  it('finds a window showing the conversation, the preferred one first', () => {
    expect(windowShowing('a', windows)).toBe(2);
    expect(windowShowing('a', windows, 3)).toBe(3);
    expect(windowShowing('a', windows, 1)).toBe(2);
  });

  it('finds none when no window shows it, so the caller opens one', () => {
    expect(windowShowing('z', windows)).toBeUndefined();
    expect(windowShowing('a', [])).toBeUndefined();
  });
});

describe('conversationPath', () => {
  it('is the page of a conversation, and nothing for an id that is not one', () => {
    expect(conversationPath('2026-12-12_ab-c')).toBe('/c/2026-12-12_ab-c');
    for (const bad of ['', '../settings', 'a/b', 'a?b', 'x'.repeat(200)]) expect(conversationPath(bad)).toBeUndefined();
  });
});

describe('dockUpdate', () => {
  it('sets the badge when the waiting count changes, and bounces only when it grows while the app is away', () => {
    expect(dockUpdate({ waiting: 0, running: 1 }, { waiting: 1, running: 1 }, false)).toEqual({
      badge: 1,
      bounce: true,
    });
    expect(dockUpdate({ waiting: 0, running: 1 }, { waiting: 1, running: 1 }, true)).toEqual({
      badge: 1,
      bounce: false,
    });
    expect(dockUpdate({ waiting: 2, running: 1 }, { waiting: 1, running: 1 }, false)).toEqual({
      badge: 1,
      bounce: false,
    });
  });

  it('leaves the badge alone when only the running count changed or nothing did', () => {
    expect(dockUpdate({ waiting: 1, running: 0 }, { waiting: 1, running: 1 }, false)).toEqual({ bounce: false });
    expect(dockUpdate({ waiting: 1, running: 1 }, { waiting: 1, running: 1 }, false)).toEqual({ bounce: false });
  });

  it('clears the badge on a reset', () => {
    expect(dockUpdate({ waiting: 2, running: 3 }, { waiting: 0, running: 0 }, false)).toEqual({
      badge: 0,
      bounce: false,
    });
  });
});

/** The items of a menu template, submenus included, flattened in order. */
function items(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? items(item.submenu as MenuItemConstructorOptions[]) : []),
  ]);
}

function menu(s: Partial<MenuState> = {}, platform: NodeJS.Platform = 'darwin') {
  const sent: MenuCommand[] = [];
  const template = menuTemplate({ recent: [], ...s }, platform, (c) => sent.push(c));
  const find = (label: string) => {
    const item = items(template).find((i) => i.label === label);
    if (!item) throw new Error(`No menu item ${label}`);
    return item;
  };
  // The template's items only call send, so they are clicked here with none of Electron's arguments.
  const click = (label: string) => (find(label).click as (() => void) | undefined)?.();
  return { template, find, click, sent };
}

describe('menuTemplate', () => {
  it('gives each command its shortcut, and Decline none', () => {
    const m = menu();
    expect(m.find('New Conversation').accelerator).toBe('CmdOrCtrl+N');
    expect(m.find('New Window').accelerator).toBe('CmdOrCtrl+Shift+N');
    expect(m.find('Open Folder…').accelerator).toBe('CmdOrCtrl+O');
    expect(m.find('Settings…').accelerator).toBe('CmdOrCtrl+,');
    expect(m.find('Stop').accelerator).toBe('CmdOrCtrl+.');
    expect(m.find('Allow Once').accelerator).toBe('CmdOrCtrl+Return');
    expect(m.find('Reveal in Finder').accelerator).toBe('CmdOrCtrl+Shift+R');
    expect(m.find('Decline').accelerator).toBeUndefined();
  });

  it('sends each command when its item is chosen', () => {
    const m = menu({ focused: state({ sessionId: 'a', cwd: '/w', canStop: true, approvalWaiting: true }) });
    for (const label of [
      'New Conversation',
      'New Window',
      'Open Folder…',
      'Settings…',
      'Stop',
      'Allow Once',
      'Decline',
      'Reveal in Finder',
    ])
      m.click(label);
    expect(m.sent).toEqual([
      { kind: 'newConversation' },
      'newWindow',
      'openFolderDialog',
      'settings',
      { kind: 'stop' },
      { kind: 'allowOnce', at: expect.any(Number) },
      { kind: 'decline' },
      { kind: 'reveal' },
    ]);
  });

  it('says when Allow Once was chosen, since a page that stands still hears of it late', () => {
    const m = menu({ focused: state({ sessionId: 'a', approvalWaiting: true }) });
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    try {
      m.click('Allow Once');
      vi.setSystemTime(1_800_000_000_500);
      m.click('Allow Once');
    } finally {
      vi.useRealTimers();
    }
    expect(m.sent).toEqual([
      { kind: 'allowOnce', at: 1_800_000_000_000 },
      { kind: 'allowOnce', at: 1_800_000_000_500 },
    ]);
  });

  it('greys Allow Once while the page holds it for an open Edit or note form', () => {
    const m = menu({ focused: state({ sessionId: 'a', approvalWaiting: true, allowHeld: true }) });
    expect(m.find('Allow Once').enabled).toBe(false);
    expect(m.find('Decline').enabled).toBe(true);
  });

  it('toggles the terminal from View with Ctrl-`, when the focused window shows a folder', () => {
    expect(menu().find('Terminal').enabled).toBe(false);
    const m = menu({ focused: state({ sessionId: 'a', cwd: '/w' }) });
    expect(m.find('Terminal').accelerator).toBe('Ctrl+`');
    expect(m.find('Terminal').enabled).toBe(true);
    m.click('Terminal');
    expect(m.sent).toEqual([{ kind: 'toggleTerminal' }]);
  });

  it('toggles the changes from View with Ctrl-Shift-G, when the focused window shows a folder', () => {
    expect(menu().find('Changes').enabled).toBe(false);
    const m = menu({ focused: state({ sessionId: 'a', cwd: '/w' }) });
    expect(m.find('Changes').accelerator).toBe('Ctrl+Shift+G');
    expect(m.find('Changes').enabled).toBe(true);
    m.click('Changes');
    expect(m.sent).toEqual([{ kind: 'toggleDiff' }]);
  });

  it('finds an action from View with ⌘P, in any window of the app, but never in a document’s', () => {
    const m = menu();
    expect(m.find('Find Action…').accelerator).toBe('CmdOrCtrl+P');
    expect(m.find('Find Action…').enabled).not.toBe(false);
    m.click('Find Action…');
    expect(m.sent).toEqual([{ kind: 'findAction' }]);
    // The page opens the search itself, and a document window has none: the app window comes forward instead.
    expect(commandAction({ kind: 'findAction' }, { page: 'home' })).toBeUndefined();
    expect(isForDocuments({ kind: 'findAction' })).toBe(false);
    const view = m.template.find((i) => i.label === 'View')?.submenu as MenuItemConstructorOptions[];
    expect(view[0].label).toBe('Find Action…');
  });

  it('hides the sidebar from View with ⌃⌘S, or shows it once it is hidden', () => {
    const shown = menu({ focused: state({ sidebarHidden: false }) });
    expect(shown.find('Hide Sidebar')).toMatchObject({ accelerator: 'Ctrl+Cmd+S', enabled: true });
    shown.click('Hide Sidebar');
    const hidden = menu({ focused: state({ sidebarHidden: true }) });
    expect(hidden.find('Show Sidebar')).toMatchObject({ accelerator: 'Ctrl+Cmd+S', enabled: true });
    hidden.click('Show Sidebar');
    expect([...shown.sent, ...hidden.sent]).toEqual([{ kind: 'toggleSidebar' }, { kind: 'toggleSidebar' }]);
    // A document's window has no sidebar, and with no window there is none to hide.
    for (const m of [menu(), menu({ focused: state({}) })]) expect(m.find('Hide Sidebar').enabled).toBe(false);
  });

  it('goes through the pages and the conversations from View, each only when there is one that way', () => {
    const moves = [
      ['Back', 'CmdOrCtrl+[', 'canGoBack', 'back'],
      ['Forward', 'CmdOrCtrl+]', 'canGoForward', 'forward'],
      ['Previous Conversation', 'CmdOrCtrl+Alt+Up', 'hasPrevious', 'previousConversation'],
      ['Next Conversation', 'CmdOrCtrl+Alt+Down', 'hasNext', 'nextConversation'],
    ] as const;
    for (const [label, accelerator, field, kind] of moves) {
      const m = menu({ focused: state({ [field]: true }) });
      expect(m.find(label)).toMatchObject({ accelerator, enabled: true });
      m.click(label);
      expect(m.sent).toEqual([{ kind }]);
      for (const [other] of moves) if (other !== label) expect(m.find(other).enabled, `${label}: ${other}`).toBe(false);
      expect(menu().find(label).enabled).toBe(false);
      expect(isForDocuments({ kind })).toBe(false);
    }
  });

  it('has a Help menu last, which macOS puts its search in, with the keys, the guide and what is new', () => {
    const m = menu();
    const help = m.template[m.template.length - 1];
    expect(help).toMatchObject({ role: 'help', label: 'Help' });
    const labels = (help.submenu as MenuItemConstructorOptions[]).flatMap((i) => i.label ?? []);
    expect(labels).toEqual(['Keyboard Shortcuts', 'Quail Guide', 'What’s New']);
    expect(m.find('Keyboard Shortcuts').accelerator).toBe('CmdOrCtrl+/');
    for (const label of labels) {
      expect(m.find(label).enabled, label).not.toBe(false);
      m.click(label);
    }
    expect(m.sent).toEqual([{ kind: 'shortcuts' }, 'guide', 'whatsNew']);
    expect(isForDocuments({ kind: 'shortcuts' })).toBe(false);
  });

  it("toggles home's terminal from View in its folder, where Changes and Reveal, which need a conversation, stay off", () => {
    const m = menu({ focused: state({ cwd: '/w' }) });
    expect(m.find('Terminal').enabled).toBe(true);
    expect(m.find('Changes').enabled).toBe(false);
    expect(m.find('Reveal in Finder').enabled).toBe(false);
  });

  it('gives no two menu items the same shortcut', () => {
    const accelerators = items(menu().template).flatMap((item) => (item.accelerator ? [item.accelerator] : []));
    expect(new Set(accelerators).size).toBe(accelerators.length);
  });

  it('enables the Conversation items only when the focused window says they apply', () => {
    const none = menu();
    for (const label of ['Stop', 'Allow Once', 'Decline', 'Reveal in Finder'])
      expect(none.find(label).enabled, label).toBe(false);

    const idle = menu({ focused: state({ sessionId: 'a', cwd: '/w' }) });
    expect(idle.find('Stop').enabled).toBe(false);
    expect(idle.find('Allow Once').enabled).toBe(false);
    expect(idle.find('Decline').enabled).toBe(false);
    expect(idle.find('Reveal in Finder').enabled).toBe(true);

    const busy = menu({ focused: state({ sessionId: 'a', canStop: true, approvalWaiting: true }) });
    expect(busy.find('Stop').enabled).toBe(true);
    expect(busy.find('Allow Once').enabled).toBe(true);
    expect(busy.find('Decline').enabled).toBe(true);
    expect(busy.find('Reveal in Finder').enabled).toBe(false);
  });

  it('lists the recent folders under Open Recent, each opening in the mode it was last opened in', () => {
    const m = menu({
      recent: [
        { path: '/Users/me/src/quail', mode: 'code', openedAt: 2 },
        { path: '/Volumes/data/notes', mode: 'chat', openedAt: 1 },
      ],
      home: '/Users/me',
    });
    const openRecent = m.find('Open Recent').submenu as MenuItemConstructorOptions[];
    expect(openRecent.map((i) => i.label)).toEqual(['~/src/quail', '/Volumes/data/notes']);
    const [odd] = menu({
      recent: [{ path: '/Users/me/a\u202Egpj\n.exe', mode: 'code', openedAt: 1 }],
      home: '/Users/me',
    }).find('Open Recent').submenu as MenuItemConstructorOptions[];
    expect(odd.label).toBe('~/a\\u202egpj\\n.exe');
    m.click('~/src/quail');
    m.click('/Volumes/data/notes');
    expect(m.sent).toEqual([
      { kind: 'openFolder', path: '/Users/me/src/quail', mode: 'code' },
      { kind: 'openFolder', path: '/Volumes/data/notes', mode: 'chat' },
    ]);
  });

  it('keeps Open Recent to the newest twenty, though pins make the saved list longer', () => {
    const folder = (i: number) => ({ path: `/w/${i}`, mode: 'code' as const, openedAt: 100 - i });
    const recent = Array.from({ length: MAX_RECENT + 3 }, (_, i) =>
      i % 2 ? folder(i) : { ...folder(i), pinnedAt: i },
    );
    const openRecent = menu({ recent }).find('Open Recent').submenu as MenuItemConstructorOptions[];
    expect(openRecent.map((i) => i.label)).toEqual(recent.slice(0, MAX_RECENT).map((f) => f.path));
  });

  it('shows a recent folder’s & as itself, which Electron takes out of a label on its own', () => {
    const m = menu({ recent: [{ path: '/w/R&D', mode: 'code', openedAt: 1 }] });
    const [folder] = m.find('Open Recent').submenu as MenuItemConstructorOptions[];
    expect(folder.label).toBe('/w/R&&D');
    (folder.click as () => void)();
    expect(m.sent).toEqual([{ kind: 'openFolder', path: '/w/R&D', mode: 'code' }]);
  });

  it('gives the Dock New Conversation and the five newest folders, under the names Open Recent has', () => {
    const recent = ['/Users/me/a', '/w/R&D', '/w/c', '/w/d', '/w/e', '/w/f'].map((path, i) => ({
      path,
      mode: i === 1 ? ('work' as const) : ('code' as const),
      openedAt: 10 - i,
    }));
    const sent: DockCommand[] = [];
    const dock = dockMenu(dockFolders(recent), '/Users/me', (c) => sent.push(c));
    expect(dock.map((i) => i.label ?? i.type)).toEqual([
      'New Conversation',
      'separator',
      '~/a',
      '/w/R&&D',
      '/w/c',
      '/w/d',
      '/w/e',
    ]);
    const names = (menu({ recent, home: '/Users/me' }).find('Open Recent').submenu as MenuItemConstructorOptions[]).map(
      (i) => i.label,
    );
    expect(dock.slice(2).map((i) => i.label)).toEqual(names.slice(0, 5));
    (dock[0].click as () => void)();
    (dock[3].click as () => void)();
    expect(sent).toEqual(['newConversation', { kind: 'openFolder', path: '/w/R&D', mode: 'work' }]);
  });

  it('gives the Dock New Conversation alone when no folder was opened yet', () => {
    expect(dockMenu([], '/Users/me', () => {}).map((i) => i.label ?? i.type)).toEqual(['New Conversation']);
  });

  it('does not see a folder opened again, in the same place and mode, as a change to the Dock’s menu', () => {
    const folder = { path: '/w', mode: 'code' as const };
    expect(dockFolders([{ ...folder, openedAt: 1 }])).toEqual(dockFolders([{ ...folder, openedAt: 2 }]));
  });

  it('finds in the page from Edit, which keeps every item the standard menu has', () => {
    const m = menu();
    const edit = m.template.find((i) => i.label === 'Edit')?.submenu as MenuItemConstructorOptions[];
    expect(edit.flatMap((i) => i.role ?? i.label ?? [])).toEqual([
      ...['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll'],
      ...['Find…', 'Find Next', 'Find Previous', 'Substitutions', 'Speech'],
    ]);
    expect(['Find…', 'Find Next', 'Find Previous'].map((l) => m.find(l).accelerator)).toEqual([
      'CmdOrCtrl+F',
      'CmdOrCtrl+G',
      'CmdOrCtrl+Shift+G',
    ]);
    for (const label of ['Find…', 'Find Next', 'Find Previous']) m.click(label);
    expect(m.sent).toEqual([{ kind: 'find' }, { kind: 'findNext' }, { kind: 'findPrevious' }]);
    // A document window has a page to find in too; New Conversation still goes to an app window.
    expect(m.sent.every((c) => typeof c !== 'string' && isForDocuments(c))).toBe(true);
    expect(isForDocuments({ kind: 'newConversation' })).toBe(false);
    for (const c of m.sent) expect(commandAction(c as DesktopCommand, { sessionId: 'a' })).toBeUndefined();
  });

  it('says so when there are no recent folders', () => {
    const openRecent = menu().find('Open Recent').submenu as MenuItemConstructorOptions[];
    expect(openRecent).toEqual([{ label: 'No recent folders', enabled: false }]);
  });

  it('has a Quail menu with About, Settings and Quit on macOS', () => {
    const { template } = menu();
    expect(template.map((i) => i.label)).toEqual(['Quail', 'File', 'Edit', 'Conversation', 'View', 'Window', 'Help']);
    const app = template[0].submenu as MenuItemConstructorOptions[];
    expect(app.map((i) => i.role ?? i.label)).toEqual(expect.arrayContaining(['about', 'Settings…', 'quit']));
    const file = items(template[1].submenu as MenuItemConstructorOptions[]);
    expect(file.some((i) => i.label === 'Settings…')).toBe(false);
  });

  it('has no Quail menu elsewhere: Settings and Quit sit in File, and Reveal is Show in Folder', () => {
    const m = menu({ focused: state({ sessionId: 'a', cwd: '/w' }) }, 'linux');
    expect(m.template.map((i) => i.label)).toEqual(['File', 'Edit', 'Conversation', 'View', 'Window', 'Help']);
    const file = items(m.template[0].submenu as MenuItemConstructorOptions[]);
    expect(file.map((i) => i.role ?? i.label)).toEqual(expect.arrayContaining(['Settings…', 'quit']));
    expect(m.find('Show in Folder').accelerator).toBe('CmdOrCtrl+Shift+R');
    expect(m.find('Show in Folder').enabled).toBe(true);
    expect(items(m.template).some((i) => i.label === 'Reveal in Finder')).toBe(false);
    expect(items(m.template).some((i) => i.role === 'about')).toBe(false);
  });

  it('exports the conversation in front as Markdown or HTML from File, beside Close', () => {
    const m = menu({ focused: state({ sessionId: 'a' }) });
    const file = items(m.template[1].submenu as MenuItemConstructorOptions[]).map((i) => i.role ?? i.label ?? i.type);
    // Only the items around the pair: what follows Close is not this test's business.
    const at = file.indexOf('Export as Markdown…');
    expect(file.slice(at - 1, at + 4)).toEqual([
      'separator',
      'Export as Markdown…',
      'Export as HTML…',
      'separator',
      'close',
    ]);
    expect(m.find('Export as Markdown…').enabled).toBe(true);
    expect(m.find('Export as HTML…').enabled).toBe(true);
    m.click('Export as Markdown…');
    m.click('Export as HTML…');
    expect(m.sent).toEqual([
      { kind: 'export', format: 'markdown' },
      { kind: 'export', format: 'html' },
    ]);
  });

  it('disables the Export items when no conversation is in front', () => {
    for (const m of [menu(), menu({ focused: state({ cwd: '/w' }) })]) {
      expect(m.find('Export as Markdown…').enabled).toBe(false);
      expect(m.find('Export as HTML…').enabled).toBe(false);
    }
  });

  it('offers the developer tools only in a development run', () => {
    expect(items(menu().template).some((i) => i.role === 'toggleDevTools')).toBe(false);
    expect(items(menu({ development: true }).template).some((i) => i.role === 'toggleDevTools')).toBe(true);
  });
});

describe('titleBarFor', () => {
  it("hides an app window's title bar, puts its buttons on the page's top row, frosts what is behind and tells the page", () => {
    for (const path of ['/', '/c/abc', '/settings']) {
      expect(titleBarFor(parseRoute(path))).toEqual({
        window: {
          titleBarStyle: 'hidden',
          trafficLightPosition: WINDOW_BUTTONS,
          vibrancy: 'hud',
          visualEffectState: 'active',
          backgroundColor: '#00000000',
        },
        args: [HIDDEN_TITLE_BAR_ARG],
      });
    }
  });

  it("keeps a document window's title bar, which carries the file's icon", () => {
    expect(titleBarFor(parseRoute(documentPagePath('/notes/plan.md')))).toEqual({ window: {}, args: [] });
  });

  it("tells an app window's page that the window draws Liquid Glass behind its sidebar, and a document window nothing", () => {
    expect(titleBarFor(parseRoute('/'), true).args).toEqual([HIDDEN_TITLE_BAR_ARG, LIQUID_GLASS_ARG]);
    expect(titleBarFor(parseRoute('/'), false).args).toEqual([HIDDEN_TITLE_BAR_ARG]);
    expect(titleBarFor(parseRoute(documentPagePath('/notes/plan.md')), true).args).toEqual([]);
  });
});

describe('settingsOpening', () => {
  it("routes the focused window's page to Settings when it takes commands, so an unsent draft survives", () => {
    expect(settingsOpening(4, (id) => id === 4)).toBe('command');
  });

  it("loads Settings in a window whose page can't take commands, and opens a window when none is focused", () => {
    expect(settingsOpening(4, () => false)).toBe('load');
    expect(settingsOpening(undefined, () => true)).toBe('newWindow');
  });
});

describe('CommandInbox', () => {
  it('says whether a window takes commands now', () => {
    const inbox = new CommandInbox<string>(() => {});
    expect(inbox.listens(1)).toBe(false);
    inbox.listening(1);
    expect(inbox.listens(1)).toBe(true);
    inbox.reloading(1);
    expect(inbox.listens(1)).toBe(false);
    inbox.listening(1);
    inbox.closed(1);
    expect(inbox.listens(1)).toBe(false);
  });

  it('holds commands for a window until its page listens, then delivers them in order', () => {
    const delivered: [number, string][] = [];
    const inbox = new CommandInbox<string>((id, c) => delivered.push([id, c]));
    inbox.send(1, 'open /a');
    inbox.send(1, 'open /b');
    expect(delivered).toEqual([]);
    inbox.listening(1);
    expect(delivered).toEqual([
      [1, 'open /a'],
      [1, 'open /b'],
    ]);
    inbox.send(1, 'stop');
    expect(delivered.at(-1)).toEqual([1, 'stop']);
    inbox.listening(1);
    expect(delivered).toHaveLength(3);
  });

  it('holds commands again while a window loads a new page', () => {
    const delivered: [number, string][] = [];
    const inbox = new CommandInbox<string>((id, c) => delivered.push([id, c]));
    inbox.listening(1);
    inbox.reloading(1);
    inbox.send(1, 'open /a');
    expect(delivered).toEqual([]);
    inbox.listening(1);
    expect(delivered).toEqual([[1, 'open /a']]);
  });

  it('drops what a closed window never took', () => {
    const delivered: [number, string][] = [];
    const inbox = new CommandInbox<string>((id, c) => delivered.push([id, c]));
    inbox.send(1, 'open /a');
    inbox.closed(1);
    inbox.listening(1);
    expect(delivered).toEqual([]);
  });
});
