import { join } from 'node:path';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPart, type Part } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { newScene } from '../src/model3d/scene';
import { encodePart } from '../src/model3d/wire';
import { RequestError } from '../web/src/connection';
import { loadPutAway } from '../web/src/putaway';
import type { ConversationState } from '../web/src/store';
import { FakeEvent, FakeNode, installFakeWindow } from './fake-dom';

/*
 * The 3D viewer pane in a running conversation page, its drawing stood in for by a renderer that keeps what it is
 * given (there is no WebGL here): what the page answers when the model opens a part and asks for a snapshot at once,
 * the colours it draws in when the theme changes, and putting it (and the mockups beside it) away and back.
 */
const drawing = vi.hoisted(() => ({
  /** What the pane's renderers were given, newest last. */
  made: [] as { meshId?: string; colors?: object; drawnIn?: object; disposed?: boolean }[],
  /** How often a renderer was asked for, given or not. */
  tried: 0,
  /** The browser gives no WebGL. */
  broken: false,
}));
vi.mock('../web/src/viewer/renderer', () => ({
  PartRenderer: class {
    meshId?: string;
    colors?: object;
    /** The colours of the last drawing. */
    drawnIn?: object;
    disposed?: boolean;
    constructor() {
      drawing.tried++;
      if (drawing.broken) throw new Error('no WebGL');
      drawing.made.push(this);
    }
    setPart(_part: unknown, meshId: string) {
      this.meshId = meshId;
    }
    dropPart() {
      this.meshId = undefined;
    }
    canSnapshot(sceneMeshId: string | undefined) {
      return sceneMeshId !== undefined && sceneMeshId === this.meshId;
    }
    /** The "picture" is the id of the mesh it was drawn from. */
    capture() {
      return { png: this.meshId, visible: [], hiddenFlags: [] };
    }
    setColors(colors: object) {
      this.colors = colors;
    }
    setScene() {}
    setHandCamera() {}
    resize() {}
    render() {
      this.drawnIn = this.colors;
    }
    dispose() {
      this.disposed = true;
    }
  },
}));

const win = installFakeWindow();
/** The animation frames asked for: the test draws them (`drawFrames`), so none is waited for. */
const frames = new Map<number, () => void>();
let lastFrame = 0;
vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
  frames.set(++lastFrame, fn);
  return lastFrame;
});
vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
const drawFrames = () => {
  const due = [...frames.values()];
  frames.clear();
  for (const fn of due) fn();
};
/** Lets every promise settle and every timer of no delay run, those that the first ones set included. */
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
vi.stubGlobal('ResizeObserver', Observer);
vi.stubGlobal('MutationObserver', Observer);
/** The stylesheet, as far as the pane reads it: its background and accent in each theme. */
const SHEET = {
  light: { backgroundColor: '#eeeeee', color: '#663366' },
  dark: { backgroundColor: '#111111', color: '#ddaadd' },
};
vi.stubGlobal('getComputedStyle', () => ({ ...SHEET[theme?.getTheme() ?? 'light'], getPropertyValue: () => '' }));
vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: (p: { children: unknown }) => p.children }));
// Back and Forward read the tab's history, which the fake window has none of.
vi.mock('../web/src/views/PageNav', () => ({ PageNav: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));

/** A 2D context that gives back the last '#rrggbb' it was filled with, which is all the pane asks of one. */
const paint = () => {
  const ctx = {
    fillStyle: '',
    fillRect() {},
    getImageData: () => ({ data: [...Buffer.from(ctx.fillStyle.slice(1), 'hex')] }),
  };
  return ctx;
};

let theme: typeof import('../web/src/theme') | undefined;
let createRoot: typeof import('react-dom/client').createRoot;
let Conversation: typeof import('../web/src/views/Conversation').Conversation;
let emptyConversation: typeof import('../web/src/store').emptyConversation;
let part: Part;
let root: Root | undefined;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ emptyConversation } = await import('../web/src/store'));
  theme = await import('../web/src/theme');
  part = buildPart(await readModel(join(__dirname, 'fixtures', 'model3d', 'cube.stl')));
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  drawing.made.length = 0;
  drawing.tried = 0;
  drawing.broken = false;
  loadPutAway(undefined);
});
afterAll(() => vi.unstubAllGlobals());

const kept = new Map<string, string>();
/** The browser's storage, which outlives a page. */
const browser = {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
};
beforeEach(() => {
  kept.clear();
  loadPutAway(browser);
});

/** A page showing one conversation, with nothing beside it yet; its parts arrive when the test lets them. */
async function page(start: Partial<ConversationState> = {}) {
  const events = new Set<(f: unknown) => void>();
  const changes = new Set<() => void>();
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const parts: { arrive: () => void; fail: (e: Error) => void }[] = [];
  let state: ConversationState = { ...emptyConversation(), ...start };
  const connection = {
    onEvent: (fn: (f: unknown) => void) => {
      events.add(fn);
      return () => events.delete(fn);
    },
    onState: (fn: (s: string) => void) => {
      fn('ready');
      return () => {};
    },
    offers: () => false,
    capabilities: [],
    request: async (method: string, params: Record<string, unknown>) => {
      asked.push({ method, params });
      return {};
    },
    requestBinary: () => {
      const meshId = state.viewer?.meshId as string;
      return new Promise((resolve, reject) => {
        const arrive = () => resolve({ result: {}, bytes: encodePart(part, meshId) });
        parts.push({ arrive, fail: reject });
      });
    },
  };
  const conversations = {
    subscribe: (fn: () => void) => {
      changes.add(fn);
      return () => changes.delete(fn);
    },
    get: () => state,
    resets: () => 0,
  };
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  root = createRoot(node as unknown as Element);
  const props = { connection, conversations, sessionId: 's' } as never;
  await act(async () => root?.render(createElement(Conversation, props)));

  const change = (next: Partial<ConversationState>) => {
    state = { ...state, ...next };
    for (const fn of changes) fn();
  };
  /** The engine's scene for a part opened as mesh `meshId`, as the store takes it. */
  const open = (meshId: string, openedAt = 1) => {
    const file = { path: `/p/${meshId}.stl`, size: 1, mtimeMs: 1, openedAt };
    change({ viewer: { scene: newScene(file, part), meshId } });
  };
  /** The engine's summary of one set with one version, changed at `changedAt`. */
  const showMockup = (changedAt: number) =>
    change({
      mockups: {
        sets: [{ name: 'home', versions: [{ letter: 'A', width: 'phone', changedAt }], pick: null }],
        open: null,
      },
    });
  const askSnapshot = (snapshotId: string) => {
    const controller = { kind: 'viewer.snapshot.requested', snapshotId, numbers: 'faces' };
    for (const fn of events) fn({ kind: 'event', sessionId: 's', seq: 1, controller });
  };
  /** The parts asked for so far arrive, and the page draws them. */
  const partsArrive = () =>
    act(async () => {
      for (const { arrive } of parts.splice(0)) arrive();
      await settle();
      drawFrames();
    });
  /** The parts asked for so far never come: the engine refused them, or the connection dropped. */
  const partsFail = (e: Error) =>
    act(async () => {
      for (const { fail } of parts.splice(0)) fail(e);
      await settle();
    });
  /** The connection drops, with whatever was asked over it. */
  const drop = () => partsFail(new RequestError('offline', 'The connection dropped.'));
  /** The page attaches again: the reply brings the scene there is, as a new object. */
  const reconnect = () => act(async () => change({ viewer: state.viewer && { ...state.viewer } }));
  const snapshots = () =>
    asked.filter((a) => a.method === 'viewer.snapshot').map(({ params }) => [params.snapshotId, params.png]);
  /** The labels of the buttons on the page that name `what`. */
  const buttons = (what: string) =>
    [...node.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? '').filter((l) => l.includes(what));
  const press = async (label: string) => {
    const button = [...node.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label);
    if (!button) throw new Error(`No button "${label}"`);
    await act(async () => void button.dispatchEvent(new FakeEvent('click')));
  };
  /** Whether a pane is on the page. */
  const shows = (pane: '.view3d' | '.mockups-pane') => node.querySelector(pane) !== null;
  /** The page gone and loaded again, with what the engine and the browser remember. */
  const reload = async () => {
    await act(async () => root?.unmount());
    root = undefined;
    loadPutAway(browser);
    return page(state);
  };
  return {
    open,
    showMockup,
    askSnapshot,
    partsArrive,
    partsFail,
    drop,
    reconnect,
    snapshots,
    buttons,
    press,
    shows,
    reload,
    fetches: () => parts.length,
  };
}

describe('a snapshot asked for right after opening a part', () => {
  it('is answered once the part is drawn, though the pane was not there when it was asked for', async () => {
    const p = await page();
    // One message: both frames are here before the page draws the pane.
    await act(async () => {
      p.open('mesh-1');
      p.askSnapshot('first');
    });
    expect(p.snapshots()).toEqual([]);
    await p.partsArrive();
    expect(p.snapshots()).toEqual([['first', 'mesh-1']]);
  });

  it('is a picture of the new part when one was open already', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.partsArrive();
    await act(async () => {
      p.open('mesh-2');
      p.askSnapshot('second');
    });
    expect(p.snapshots()).toEqual([]);
    await p.partsArrive();
    expect(p.snapshots()).toEqual([['second', 'mesh-2']]);
    // The part drawn is the scene's: the next one is answered at once.
    await act(async () => p.askSnapshot('third'));
    expect(p.snapshots()).toEqual([
      ['second', 'mesh-2'],
      ['third', 'mesh-2'],
    ]);
  });

  it('gets no answer from a page that cannot draw, so another can give one', async () => {
    drawing.broken = true;
    const p = await page();
    await act(async () => {
      p.open('mesh-1');
      p.askSnapshot('first');
    });
    await p.partsArrive();
    expect(p.snapshots()).toEqual([]);
  });
});

describe('the colours the part is drawn in', () => {
  it('follow a theme change while the part is open, both ways, in the same drawing', async () => {
    const context = vi.spyOn(FakeNode.prototype, 'getContext').mockImplementation(paint);
    theme?.setTheme('light');
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.partsArrive();
    const [pane] = drawing.made;
    expect(pane.drawnIn).toEqual({ background: '#eeeeee', accent: '#663366' });

    const change = async (to: 'light' | 'dark') => {
      await act(async () => theme?.setTheme(to));
      drawFrames();
    };
    await change('dark');
    expect(pane.drawnIn).toEqual({ background: '#111111', accent: '#ddaadd' });
    await change('light');
    expect(pane.drawnIn).toEqual({ background: '#eeeeee', accent: '#663366' });
    // The camera, the clip and the selection live in the renderer and the scene: neither was made again.
    expect(drawing.made).toEqual([pane]);
    expect(pane.meshId).toBe('mesh-1');
    context.mockRestore();
  });
});

describe('putting a pane away', () => {
  const PANES = [
    { pane: '.view3d', named: '3D viewer', show: (p: Awaited<ReturnType<typeof page>>, at: number) => p.open('m', at) },
    {
      pane: '.mockups-pane',
      named: 'mockups',
      show: (p: Awaited<ReturnType<typeof page>>, at: number) => p.showMockup(at),
    },
  ] as const;

  it.each(PANES)('closes $pane, keeps it closed over a reload, and brings it back', async ({ pane, named, show }) => {
    const p = await page();
    // Nothing to show: nothing to close or bring back.
    expect(p.buttons(named)).toEqual([]);
    await act(async () => show(p, 5));
    expect(p.shows(pane)).toBe(true);
    await p.press(`Close the ${named}`);
    expect(p.shows(pane)).toBe(false);
    expect(p.buttons(named)).toEqual([`Show the ${named}`]);

    const again = await p.reload();
    expect(again.shows(pane)).toBe(false);
    await again.press(`Show the ${named}`);
    expect(again.shows(pane)).toBe(true);
    // The corner's button closes it too, as it does the changes.
    await again.press(`Hide the ${named}`);
    expect(again.shows(pane)).toBe(false);
  });

  it.each(PANES)(
    'shows $pane again for something new, made with the page open or not',
    async ({ pane, named, show }) => {
      const p = await page();
      await act(async () => show(p, 5));
      await p.press(`Close the ${named}`);
      // The same part opened again: only when it was opened differs.
      await act(async () => show(p, 6));
      expect(p.shows(pane)).toBe(true);
      await p.press(`Close the ${named}`);
      await act(async () => root?.unmount());
      root = undefined;
      const later = await page();
      await act(async () => show(later, 7));
      expect(later.shows(pane)).toBe(true);
    },
  );

  it('answers a snapshot while the viewer is away, without showing it, and keeps no drawing', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.press('Close the 3D viewer');
    const later = await p.reload();
    // The part is only fetched when a picture of it is asked for: it can be tens of megabytes.
    expect(later.fetches()).toBe(0);
    await act(async () => later.askSnapshot('first'));
    await later.partsArrive();
    expect(later.snapshots()).toEqual([['first', 'mesh-1']]);
    await act(async () => later.askSnapshot('second'));
    await later.partsArrive();
    expect(later.snapshots()).toEqual([
      ['first', 'mesh-1'],
      ['second', 'mesh-1'],
    ]);
    expect(later.shows('.view3d')).toBe(false);
    expect(drawing.made.every((r) => r.disposed)).toBe(true);
  });

  it('answers a snapshot whose part was lost with the connection, once it is back, while the viewer is away', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.press('Close the 3D viewer');
    const later = await p.reload();
    await act(async () => later.askSnapshot('first'));
    // It drops again while the part is on its way a second time.
    for (let i = 0; i < 2; i++) {
      await later.drop();
      await later.reconnect();
      expect(later.fetches()).toBe(1);
    }
    await later.partsArrive();
    expect(later.snapshots()).toEqual([['first', 'mesh-1']]);
    // Nothing is fetched again for a scene once the part has come.
    await later.reconnect();
    expect(later.fetches()).toBe(0);
  });

  it('answers a snapshot asked for in the message that opened a new part, from the pane that opens for it', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.press('Close the 3D viewer');
    await act(async () => {
      p.open('mesh-2', 2);
      p.askSnapshot('new');
    });
    await p.partsArrive();
    expect(p.shows('.view3d')).toBe(true);
    expect(p.snapshots()).toEqual([['new', 'mesh-2']]);
  });

  it('tries once and stays silent when the browser cannot draw', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.press('Close the 3D viewer');
    drawing.broken = true;
    drawing.tried = 0;
    await act(async () => p.askSnapshot('first'));
    await p.partsArrive();
    await p.partsArrive();
    expect(p.snapshots()).toEqual([]);
    expect(drawing.tried).toBe(1);
  });
});
