import { join } from 'node:path';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildPart, type Part } from '../src/model3d/part';
import { readModel } from '../src/model3d/read';
import { newScene } from '../src/model3d/scene';
import { encodePart } from '../src/model3d/wire';
import { FakeNode, installFakeWindow } from './fake-dom';

/*
 * The 3D viewer pane in a running conversation page, its drawing stood in for by a renderer that keeps what it is
 * given (there is no WebGL here): what the page answers when the model opens a part and asks for a snapshot at once,
 * and the colours it draws in when the theme changes.
 */
const drawing = vi.hoisted(() => ({
  /** What the pane's renderers were given, newest last. */
  made: [] as { meshId?: string; colors?: object; drawnIn?: object }[],
  /** The browser gives no WebGL. */
  broken: false,
}));
vi.mock('../web/src/viewer/renderer', () => ({
  PartRenderer: class {
    meshId?: string;
    colors?: object;
    /** The colours of the last drawing. */
    drawnIn?: object;
    constructor() {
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
    dispose() {}
  },
}));

const win = installFakeWindow();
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
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null }));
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
  drawing.broken = false;
});
afterAll(() => vi.unstubAllGlobals());

/** A page showing one conversation with no part open; its parts arrive when the test lets them. */
async function page() {
  const events = new Set<(f: unknown) => void>();
  const changes = new Set<() => void>();
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const parts: (() => void)[] = [];
  let state = emptyConversation();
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
      return new Promise((resolve) => parts.push(() => resolve({ result: {}, bytes: encodePart(part, meshId) })));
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

  /** The engine's scene for a part opened as mesh `meshId`, as the store takes it. */
  const open = (meshId: string) => {
    const file = { path: `/p/${meshId}.stl`, format: 'stl', size: 1, mtimeMs: 1 };
    state = { ...state, viewer: { scene: newScene(file as never, part), meshId } };
    for (const fn of changes) fn();
  };
  const askSnapshot = (snapshotId: string) => {
    const controller = { kind: 'viewer.snapshot.requested', snapshotId, numbers: 'faces' };
    for (const fn of events) fn({ kind: 'event', sessionId: 's', seq: 1, controller });
  };
  /** The parts asked for so far arrive, and the page draws them. */
  const partsArrive = () =>
    act(async () => {
      for (const arrive of parts.splice(0)) arrive();
      await new Promise((r) => setTimeout(r, 20));
    });
  const snapshots = () =>
    asked.filter((a) => a.method === 'viewer.snapshot').map(({ params }) => [params.snapshotId, params.png]);
  return { open, askSnapshot, partsArrive, snapshots };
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

    const change = (to: 'light' | 'dark') =>
      act(async () => {
        theme?.setTheme(to);
        await new Promise((r) => setTimeout(r, 20));
      });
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
