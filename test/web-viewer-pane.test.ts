import { join } from 'node:path';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Letter } from '../src/mockup/limits';
import { buildPart, type Part } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { newScene } from '../src/model3d/scene';
import { encodePart } from '../src/model3d/wire';
import { RequestError } from '../web/src/connection';
import type { DesktopCommand } from '../web/src/desktop';
import { loadPutAway } from '../web/src/putaway';
import type { ConversationState } from '../web/src/store';
import { type LiveTerminal, liveTerminals } from '../web/src/terminal/live';
import { LOST_WEBGL, NO_WEBGL } from '../web/src/viewer/snapshot';
import { FakeEvent, FakeNode, installFakeWindow } from './fake-dom';

/*
 * The 3D viewer pane in a running conversation page, its drawing stood in for by a renderer that keeps what it is
 * given (there is no WebGL here): what the page answers when the model opens a part and asks for a snapshot at once,
 * the colours it draws in when the theme changes, and putting it (and the mockups beside it) away and back.
 */
const drawing = vi.hoisted(() => ({
  /** What the pane's renderers were given, newest last. */
  made: [] as {
    meshId?: string;
    colors?: object;
    drawnIn?: object;
    disposed?: boolean;
    /** The browser takes its WebGL back from the renderer (true) or gives it again. */
    onContext?: (lost: boolean) => void;
  }[],
  /** How often a renderer was asked for, given or not. */
  tried: 0,
  /** The browser gives no WebGL. */
  broken: false,
  /** The browser gave WebGL and has taken it back. */
  lost: false,
}));
vi.mock('../web/src/viewer/renderer', () => ({
  PartRenderer: class {
    meshId?: string;
    colors?: object;
    /** The colours of the last drawing. */
    drawnIn?: object;
    disposed?: boolean;
    constructor(
      _canvas: unknown,
      _labels?: unknown,
      readonly onContext?: (lost: boolean) => void,
    ) {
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
      return !drawing.lost && sceneMeshId !== undefined && sceneMeshId === this.meshId;
    }
    get contextLost() {
      return drawing.lost;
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
vi.mock('../web/src/views/Brand', () => ({
  EmptyConversation: () => null,
  HomeBird: () => null,
  SuggestionChips: () => null,
}));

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
let HomePage: typeof import('../web/src/views/Home').HomePage;
let emptyConversation: typeof import('../web/src/store').emptyConversation;
let part: Part;
let root: Root | undefined;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ HomePage } = await import('../web/src/views/Home'));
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
  drawing.lost = false;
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
  /** What becomes of a flag the owner saves: the engine takes it, unless a test says why not. */
  let flagFails: Error | undefined;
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
      if (method === 'viewer.flag' && flagFails) throw flagFails;
      return method === 'session.diff' ? { heading: 'No changes', patch: '' } : {};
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
  /** One piece of the open part selected, as a click on it does. */
  const select = (piece: string) =>
    act(async () => {
      const { viewer } = state;
      if (viewer?.scene) change({ viewer: { ...viewer, scene: { ...viewer.scene, selection: [piece] } } });
    });
  const flagsFail = (e: Error | undefined) => {
    flagFails = e;
  };
  /** The words in the flag editor, or undefined while it is closed. */
  const flagField = () =>
    node.querySelector('.view3d-flag-text')?.querySelector('input') as (FakeNode & { value: string }) | undefined;
  const writeFlag = (text: string) =>
    act(async () => {
      const field = flagField();
      if (!field) throw new Error('The flag editor is closed');
      field.value = text;
      field.dispatchEvent(new FakeEvent('input'));
    });
  /** The engine's summary of one set with a version for each letter, changed at `changedAt`. */
  const showMockup = (changedAt: number, letters: Letter[] = ['A']) => {
    const versions = letters.map((letter) => ({ letter, width: 'phone' as const, changedAt }));
    change({ mockups: { sets: [{ name: 'home', versions, pick: null }], open: null } });
  };
  /** Every mockup removed from elsewhere: by the model, or in another window. */
  const clearMockups = () => act(async () => change({ mockups: { sets: [], open: null } }));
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
  /** The snapshots answered with a reason instead of a picture. */
  const reasons = () =>
    asked
      .filter((a) => a.method === 'viewer.snapshot' && a.params.error !== undefined)
      .map(({ params }) => [params.snapshotId, params.error]);
  /** The label of the button that has the focus, or 'the message box'. */
  const focused = () => {
    const at = win.document.activeElement;
    return at?.getAttribute('class') === 'composer-text' ? 'the message box' : at?.getAttribute('aria-label');
  };
  /** Puts the keyboard in the element `selector` finds, as a click in it does. */
  const focusIn = (selector: string) => act(async () => (node.querySelector(selector) as FakeNode).focus());
  /** The labels of the buttons on the page that name `what`. */
  const buttons = (what: string) =>
    [...node.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? '').filter((l) => l.includes(what));
  const press = async (label: string) => {
    const button = [...node.querySelectorAll('button')].find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent) === label,
    );
    if (!button) throw new Error(`No button "${label}"`);
    // As a keyboard or a mouse does: the button has the focus when it is pressed.
    await act(async () => {
      button.focus();
      button.dispatchEvent(new FakeEvent('click'));
    });
  };
  /** What the 3D viewer says in place of the part. */
  const note = () => node.querySelector('.view3d-note')?.textContent;
  /** Whether the viewer's canvases are out of sight (app.css): a browser paints one whose WebGL it took white. */
  const canvasesHidden = () => node.querySelector('.view3d-stage.undrawn') !== null;
  /** Whether the viewer's own controls can be used. */
  const usable = () =>
    [...node.querySelectorAll('button')].some(
      (b) => b.textContent === 'Fit' && !b.hasAttribute('disabled') && b.getAttribute('aria-disabled') !== 'true',
    );
  /** Whether a pane is on the page. */
  const shows = (pane: '.view3d' | '.mockups-pane' | '.terminal-pane') => node.querySelector(pane) !== null;
  /** The page gone and loaded again, with what the engine and the browser remember. */
  const reload = async () => {
    await act(async () => root?.unmount());
    root = undefined;
    loadPutAway(browser);
    return page(state);
  };
  return {
    open,
    select,
    flagsFail,
    flagWords: () => flagField()?.value,
    writeFlag,
    showMockup,
    clearMockups,
    askSnapshot,
    partsArrive,
    partsFail,
    drop,
    reconnect,
    snapshots,
    reasons,
    focused,
    focusIn,
    buttons,
    press,
    note,
    canvasesHidden,
    usable,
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

  it('is answered with the reason by a page whose browser gives no WebGL', async () => {
    drawing.broken = true;
    const p = await page();
    await act(async () => {
      p.open('mesh-1');
      p.askSnapshot('first');
    });
    await p.partsArrive();
    expect(p.reasons()).toEqual([['first', NO_WEBGL]]);
    await act(async () => p.askSnapshot('second'));
    expect(p.reasons()).toEqual([
      ['first', NO_WEBGL],
      ['second', NO_WEBGL],
    ]);
  });

  it('is answered with the reason while the browser has taken WebGL back', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.partsArrive();
    drawing.lost = true;
    await act(async () => p.askSnapshot('first'));
    expect(p.reasons()).toEqual([['first', LOST_WEBGL]]);
  });

  it('is answered with the reason when the engine refuses the part, and so is the next one', async () => {
    const p = await page();
    await act(async () => {
      p.open('mesh-1');
      p.askSnapshot('first');
    });
    await p.partsFail(new RequestError('tooLarge', "This part's mesh is 80 MB. Open a simpler part."));
    const why = "the part could not be loaded: This part's mesh is 80 MB. Open a simpler part.";
    expect(p.reasons()).toEqual([['first', why]]);
    await act(async () => p.askSnapshot('second'));
    expect(p.reasons()).toEqual([
      ['first', why],
      ['second', why],
    ]);
    // Another part is another matter: its snapshot waits for it.
    await act(async () => {
      p.open('mesh-2', 2);
      p.askSnapshot('third');
    });
    expect(p.reasons()).toHaveLength(2);
    await p.partsArrive();
    expect(p.snapshots().at(-1)).toEqual(['third', 'mesh-2']);
  });

  it('waits for the part when only the connection dropped, which is no reason to give up', async () => {
    const p = await page();
    await act(async () => {
      p.open('mesh-1');
      p.askSnapshot('first');
    });
    await p.drop();
    expect(p.snapshots()).toEqual([]);
    await p.reconnect();
    await p.partsArrive();
    expect(p.snapshots()).toEqual([['first', 'mesh-1']]);
  });
});

describe('a flag the owner writes', () => {
  it('opens again with its words when the connection lost it, and stays closed when the engine has it', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.partsArrive();
    await p.select('f1');
    await p.press('Add flag');
    await p.writeFlag('Too thin here');
    p.flagsFail(new RequestError('offline', 'The connection dropped.'));
    await p.press('Save');
    await act(settle);
    expect(p.flagWords()).toBe('Too thin here');

    p.flagsFail(undefined);
    await p.press('Save');
    await act(settle);
    expect(p.flagWords()).toBeUndefined();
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

describe('what the viewer says when nothing can be drawn', () => {
  /** Runs the page as the Quail app's, which has a View menu and no browser settings. */
  const inTheApp = () => vi.stubGlobal('quailDesktop', { onCommand: () => () => {} });
  afterEach(() => vi.stubGlobal('quailDesktop', undefined));

  it.each([
    [
      'a browser',
      () => {},
      "This browser could not start WebGL, so the part can't be drawn. Reload the page. If that doesn't help, check that hardware acceleration is on in the browser's settings, then restart the browser.",
    ],
    [
      'the app',
      inTheApp,
      "Quail could not start WebGL, so the part can't be drawn. Choose Reload in the View menu. If that doesn't help, quit Quail and open it again.",
    ],
  ])('keeps saying what to do about WebGL in %s until it starts, whatever comes of the part', async (_, run, says) => {
    run();
    drawing.broken = true;
    const p = await page();
    await act(async () => p.open('mesh-1'));
    expect(p.note()).toBe(says);
    await p.partsArrive();
    expect(p.note()).toBe(says);
    expect(p.usable()).toBe(false);
    await act(async () => p.open('mesh-2', 2));
    await p.partsFail(new RequestError('tooLarge', 'This part is too large.'));
    expect(p.note()).toBe(says);

    // The pane tries again whenever it is opened.
    drawing.broken = false;
    await p.press('Close the 3D viewer');
    await p.press('Show the 3D viewer');
    await p.partsArrive();
    expect(p.note()).toBeUndefined();
    expect(p.usable()).toBe(true);
  });

  it.each([
    [
      'a browser',
      () => {},
      "The browser stopped drawing 3D. The part should come back by itself. If it doesn't, reload the page.",
    ],
    [
      'the app',
      inTheApp,
      "Quail stopped drawing 3D. The part should come back by itself. If it doesn't, choose Reload in the View menu.",
    ],
  ])('says so in %s while WebGL is lost midway, also when another part comes', async (_, run, says) => {
    run();
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.partsArrive();
    expect(p.note()).toBeUndefined();
    await act(async () => drawing.made.at(-1)?.onContext?.(true));
    expect(p.note()).toBe(says);
    expect(p.canvasesHidden()).toBe(true);
    await act(async () => p.open('mesh-2', 2));
    await p.partsArrive();
    expect(p.note()).toBe(says);
    expect(p.usable()).toBe(false);
    await act(async () => drawing.made.at(-1)?.onContext?.(false));
    expect(p.note()).toBeUndefined();
    expect(p.canvasesHidden()).toBe(false);
    expect(p.usable()).toBe(true);
  });

  it("stops saying that a part could not be loaded once the scene's part is here", async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.partsFail(new RequestError('tooLarge', 'This part is too large.'));
    expect(p.note()).toBe('The part could not be loaded: This part is too large.');
    await act(async () => p.open('mesh-2', 2));
    await p.partsArrive();
    expect(p.note()).toBeUndefined();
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

  it('answers a snapshot the pane was still loading the part for when it was closed during an outage', async () => {
    const p = await page();
    await act(async () => {
      p.open('mesh-1');
      p.askSnapshot('first');
    });
    await p.drop();
    await p.press('Close the 3D viewer');
    await p.reconnect();
    await p.partsArrive();
    expect(p.shows('.view3d')).toBe(false);
    expect(p.snapshots()).toEqual([['first', 'mesh-1']]);
  });

  it('answers a snapshot from the part that replaced the one on its way, while the viewer is away', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.press('Close the 3D viewer');
    const later = await p.reload();
    await act(async () => later.askSnapshot('first'));
    // The file changed on disk: the same part opened then, so the viewer stays away, with a new mesh.
    await act(async () => later.open('mesh-2'));
    expect(later.shows('.view3d')).toBe(false);
    await later.partsArrive();
    // The one that arrived is no longer the scene's: the new one is on its way.
    expect(later.snapshots()).toEqual([]);
    expect(later.fetches()).toBe(1);
    await later.partsArrive();
    expect(later.snapshots()).toEqual([['first', 'mesh-2']]);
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

  it('gives the focus to the button that brings a pane back when its own button closed it', async () => {
    const p = await page({ status: { ...emptyConversation().status, mode: 'code' } });
    await act(async () => {
      p.open('m');
      p.showMockup(5);
    });
    await p.press('Close the 3D viewer');
    expect(p.focused()).toBe('Show the 3D viewer');
    await p.press('Close the mockups');
    expect(p.focused()).toBe('Show the mockups');
    await p.press('Show the changes');
    await p.press('Close the changes');
    expect(p.focused()).toBe('Show the changes');
  });

  it('gives the focus to the corner once the terminal has closed, and leaves it when a running command is kept', async () => {
    let may = false;
    const running = { kind: 'running' as const };
    const terminal: LiveTerminal = {
      cwd: '/p',
      element: win.document.createElement('div') as unknown as HTMLElement,
      phase: running,
      onAttach: () => {},
      emulator: () => undefined,
      watch: (fn) => {
        fn(running);
        return () => {};
      },
      commands: async () => [],
      mayEnd: async () => may,
      end: () => {},
    };
    liveTerminals.acquire('s', () => terminal);
    vi.stubGlobal('quailDesktop', { terminal: {}, onCommand: () => () => {} });
    const p = await page({ status: { ...emptyConversation().status, cwd: '/p' } });
    await p.press('Show the terminal');
    await p.press('Close the terminal');
    expect(p.focused()).toBe('Close the terminal');
    may = true;
    await p.press('Close the terminal');
    expect(p.focused()).toBe('Show the terminal');
    vi.stubGlobal('quailDesktop', undefined);
  });

  it('gives the keyboard to the message box when the mockups that had it are cleared, and to nothing when they had not', async () => {
    const p = await page();
    await act(async () => p.showMockup(5));
    await p.focusIn('[aria-label="Close the mockups"]');
    await p.clearMockups();
    expect(p.shows('.mockups-pane')).toBe(false);
    expect(p.focused()).toBe('the message box');

    await act(async () => {
      p.open('m');
      p.showMockup(6);
    });
    await p.press('Hide the 3D viewer');
    await p.clearMockups();
    expect(p.focused()).toBe('Show the 3D viewer');
  });

  it('leaves the keyboard in the message box when the mockups are cleared while the owner types', async () => {
    const p = await page();
    await act(async () => {
      p.open('m');
      p.showMockup(5);
    });
    await p.focusIn('.composer-text');
    await p.clearMockups();
    expect(p.shows('.mockups-pane')).toBe(false);
    expect(p.focused()).toBe('the message box');
  });

  it('gives the keyboard back to the Compare button, or to the message box when the mockups were cleared', async () => {
    const p = await page();
    await act(async () => p.showMockup(5, ['A', 'B']));
    await p.press('Compare');
    expect(p.focused()).toBe('Compare home');
    await p.press('Close Compare');
    expect(win.document.activeElement?.textContent).toBe('Compare');

    await p.press('Compare');
    await p.clearMockups();
    expect(p.focused()).toBe('the message box');
  });

  describe('in the app', () => {
    let commands: Set<(c: DesktopCommand) => void>;
    /** A View menu command, or its shortcut typed in the page. */
    const command = (kind: 'toggleTerminal' | 'toggleDiff') =>
      act(async () => {
        for (const fn of commands) fn({ kind });
        await settle();
      });
    beforeEach(() => {
      commands = new Set();
      const onCommand = (fn: (c: DesktopCommand) => void) => {
        commands.add(fn);
        return () => commands.delete(fn);
      };
      vi.stubGlobal('quailDesktop', { terminal: {}, onCommand });
      vi.stubGlobal('location', { origin: 'quail://app' });
    });
    afterEach(() => {
      vi.stubGlobal('quailDesktop', undefined);
      vi.stubGlobal('location', undefined);
    });

    it("gives the keyboard to the corner's button when a menu shortcut closes the pane that has it", async () => {
      const p = await page({ status: { ...emptyConversation().status, mode: 'code', cwd: '/p' } });
      await command('toggleDiff');
      await p.focusIn('[aria-label="Close the changes"]');
      await command('toggleDiff');
      expect(p.focused()).toBe('Show the changes');

      // The terminal itself has the keyboard: what is typed in it goes to the shell, except the menu's own shortcuts.
      await command('toggleTerminal');
      await p.focusIn('.terminal-screen');
      await command('toggleTerminal');
      expect(p.shows('.terminal-pane')).toBe(false);
      expect(p.focused()).toBe('Show the terminal');
    });

    it("gives the keyboard to home's button when the Close button of its terminal closed it", async () => {
      const node = win.document.createElement('div');
      win.document.body.appendChild(node);
      root = createRoot(node as unknown as Element);
      const request = (() => new Promise(() => {})) as never;
      await act(async () => root?.render(createElement(HomePage, { request, onStart: async () => {} })));
      const press = (label: string) =>
        act(async () => {
          const button = [...node.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label);
          button?.focus();
          button?.dispatchEvent(new FakeEvent('click'));
          await settle();
        });
      await press('Show the terminal');
      expect(node.querySelector('.terminal-pane')).not.toBeNull();
      await press('Close the terminal');
      expect(node.querySelector('.terminal-pane')).toBeNull();
      expect(win.document.activeElement?.getAttribute('aria-label')).toBe('Show the terminal');
    });
  });

  it('tries once and gives the reason when the browser cannot draw or the engine refuses the part', async () => {
    const p = await page();
    await act(async () => p.open('mesh-1'));
    await p.press('Close the 3D viewer');
    drawing.broken = true;
    drawing.tried = 0;
    await act(async () => p.askSnapshot('first'));
    await p.partsArrive();
    await p.partsArrive();
    expect(p.reasons()).toEqual([['first', NO_WEBGL]]);
    expect(drawing.tried).toBe(1);
    // The part is held by now, so another is opened to have one refused, and put away before it comes.
    await act(async () => p.open('mesh-2', 2));
    await p.press('Close the 3D viewer');
    await act(async () => p.askSnapshot('second'));
    await p.partsFail(new RequestError('untrusted', 'A deny rule covers it.'));
    expect(p.reasons().at(-1)).toEqual(['second', 'the part could not be loaded: A deny rule covers it.']);
  });
});
