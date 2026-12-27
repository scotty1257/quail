import { act, createElement, type KeyboardEvent, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ContextBreakdown } from '../src/interaction/contextview';
import type { Connection } from '../web/src/connection';
import { leavesEdit, type Revising } from '../web/src/revise';
import type * as Store from '../web/src/store';
import type * as Menu from '../web/src/views/ContextMenu';
import type * as Page from '../web/src/views/Conversation';
import { FakeEvent, FakeNode, installFakeWindow } from './fake-dom';

/*
 * The context menu in a running page, mounted by React's client renderer on the fake document with Astryx's own
 * Popover, which wires the ring's press, moves the focus and hears Escape as it does in a browser.
 */
const win = installFakeWindow();
layOutFakePage();

/** What Astryx's layers read of a page beyond what the fake document has (web-recent-panel.test.ts says why). */
function layOutFakePage() {
  const proto = FakeNode.prototype as FakeNode & Record<string, unknown>;
  proto.getClientRects = () => [{ x: 0, y: 0, width: 32, height: 32 }];
  proto.compareDocumentPosition = function (this: FakeNode, other: FakeNode) {
    const order = win.document.findAll(() => true);
    return order.indexOf(other) > order.indexOf(this) ? 4 : 2;
  };
  Object.defineProperty(proto, 'parentElement', {
    get(this: FakeNode) {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null;
    },
  });
  const strict = proto.matches;
  proto.matches = function (this: FakeNode, selectors: string) {
    return selectors.split(',').some((one) => {
      try {
        return strict.call(this, one);
      } catch {
        return false;
      }
    });
  };
  const view = win as unknown as Record<string, unknown>;
  view.navigator = { userAgent: 'fake', maxTouchPoints: 0 };
  view.performance = performance;
  for (const name of ['HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement']) {
    view[name] = class {};
    vi.stubGlobal(name, view[name]);
  }
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: () => '',
    direction: 'ltr',
    writingMode: 'horizontal-tb',
  }));
  vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
  class Observer {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  vi.stubGlobal('ResizeObserver', Observer);
  vi.stubGlobal('MutationObserver', Observer);
}

vi.mock('@astryxdesign/core/Chat', async (original) => ({
  ...(await original<object>()),
  ChatLayout: (p: { composer: unknown; children: unknown }) =>
    createElement('div', null, p.children as never, p.composer as never),
  useChatLayoutContext: () => null,
}));
vi.mock('../web/src/views/Bird', () => ({ ChatCorner: () => null }));
vi.mock('../web/src/views/Brand', () => ({ EmptyConversation: () => null }));

let createRoot: typeof import('react-dom/client').createRoot;
let Conversation: typeof Page.Conversation;
let SessionContextMenu: typeof Menu.SessionContextMenu;
let emptyConversation: typeof Store.emptyConversation;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Conversation } = await import('../web/src/views/Conversation'));
  ({ SessionContextMenu } = await import('../web/src/views/ContextMenu'));
  ({ emptyConversation } = await import('../web/src/store'));
});
let root: Root | undefined;
let node: FakeNode | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  if (node) node.parentNode?.removeChild(node);
});
afterAll(() => vi.unstubAllGlobals());

function mountPoint(): Root {
  node = win.document.createElement('div');
  win.document.body.appendChild(node);
  root = createRoot(node as unknown as Element);
  return root;
}
const ring = () => win.document.body.querySelector('.context-meter') as FakeNode | null;
/** The open menu's surface: Astryx gives it the dialog role only while it shows. */
const menu = () =>
  win.document.body.querySelectorAll('[role="dialog"]').find((d) => d.getAttribute('aria-label') === 'Context');
const menuOpen = () => menu() !== undefined;
const press = () =>
  act(async () => {
    ring()?.dispatchEvent(new FakeEvent('click'));
  });

const NOTHING: ContextBreakdown = {
  used: 0,
  measured: false,
  budget: 1000,
  free: 1000,
  buffer: 0,
  images: 0,
  categories: [],
  largest: [],
};

/**
 * A conversation the engine has counted `used` tokens in (none: not counted yet), and how to change the count. `refuses`
 * is the engine's answer to a command.
 */
function conversation(refuses?: string) {
  const lines: unknown[] = [];
  const listeners = new Set<(f: unknown) => void>();
  const connection = {
    onEvent: (fn: (f: unknown) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onState: (fn: (s: string) => void) => {
      fn('ready');
      return () => {};
    },
    offers: () => false,
    capabilities: [],
    request: async (method: string, params: { line?: string }) => {
      if (method === 'session.context') return NOTHING;
      if (method !== 'command.invoke') return {};
      lines.push(params.line);
      if (refuses) throw new Error(refuses);
      return { ran: true };
    },
  } as never;
  let state = emptyConversation();
  // Subscribed to for real, so a change draws the page once, as a frame from the engine does.
  const changed = new Set<() => void>();
  const conversations = {
    subscribe: (fn: () => void) => {
      changed.add(fn);
      return () => changed.delete(fn);
    },
    get: () => state,
    resets: () => 0,
  } as never;
  const at = mountPoint();
  const change = (status: Partial<typeof state.status>) =>
    act(async () => {
      state = { ...state, status: { ...state.status, ...status } };
      for (const fn of changed) fn();
    });
  return {
    /** The commands the engine got. */
    lines,
    open: () => act(async () => at.render(createElement(Conversation, { connection, conversations, sessionId: 's' }))),
    count: (contextUsed: number) => change({ contextUsed, contextLimit: 100_000 }),
    busy: (busy: boolean) => change({ busy }),
    typeContext: (seq: number) =>
      act(async () => {
        const controller = { kind: 'client.effect', effect: 'open', surface: 'context' };
        for (const fn of listeners) fn({ kind: 'event', sessionId: 's', seq, controller });
      }),
  };
}

describe('the ring and its menu in a conversation', () => {
  it('opens on the very first press after the first count, with no other frame in between', async () => {
    const page = conversation();
    await page.open();
    expect(ring() === null).toBe(true);
    await page.count(12_000);
    expect(ring()?.getAttribute('aria-expanded')).toBe('false');
    await press();
    expect(menuOpen()).toBe(true);
  });

  it('closes when the count goes, as another client’s /clear makes it, and the next count does not reopen it', async () => {
    const page = conversation();
    await page.open();
    await page.count(12_000);
    await press();
    expect(menuOpen()).toBe(true);
    await page.count(0);
    expect(menuOpen()).toBe(false);
    await page.count(900);
    expect(menuOpen()).toBe(false);
  });

  it('opens from a typed /context before any count, stays as the first arrives, and still closes with a clear', async () => {
    const page = conversation();
    await page.open();
    await page.typeContext(1);
    expect(menuOpen()).toBe(true);
    await page.count(500);
    expect(menuOpen()).toBe(true);
    await page.count(0);
    expect(menuOpen()).toBe(false);
    await page.typeContext(2);
    expect(menuOpen()).toBe(true);
  });
});

describe('Summarize now in a conversation', () => {
  const button = () =>
    menu()?.findAll((n) => n.tagName === 'BUTTON' && n.textContent.includes('Summarize now'))[0] as FakeNode;
  const summarize = () => act(async () => void button().dispatchEvent(new FakeEvent('click')));

  it('runs /compact once, as typing it does, shuts the menu and leaves the focus on the ring', async () => {
    const page = conversation();
    await page.open();
    await page.count(12_000);
    await press();
    const twice = button();
    await summarize();
    await act(async () => void twice.dispatchEvent(new FakeEvent('click')));
    expect(page.lines).toEqual(['/compact']);
    expect(menuOpen()).toBe(false);
    expect(win.document.activeElement === ring()).toBe(true);
  });

  it('shows the engine’s own words when it refuses, as another window asked for a summary first', async () => {
    const refusal = 'quail is already summarizing this conversation. Wait for it to finish, or press Stop.';
    const page = conversation(refusal);
    await page.open();
    await page.count(12_000);
    await press();
    await summarize();
    expect(win.document.body.textContent).toContain(refusal);
  });

  it('waits while Quail works', async () => {
    const page = conversation();
    await page.open();
    await page.count(12_000);
    await press();
    await page.busy(true);
    await summarize();
    expect(menu()?.textContent).toContain('Wait until Quail is done');
    expect(menuOpen()).toBe(true);
    expect(page.lines).toEqual([]);
  });
});

/** The dock with the menu in it, open until it is closed. */
function Dock({ onKeyDown, ...menuProps }: DockProps) {
  const [open, setOpen] = useState(true);
  const toggle = { open, onOpen: () => setOpen(true), onClose: () => setOpen(false) };
  const props = { ...menuProps, ...toggle, sessionId: 's', blocked: false, busy: false, onSummarize: () => {} };
  return createElement('div', { onKeyDown }, createElement(SessionContextMenu, props));
}
type DockProps = Pick<Parameters<typeof SessionContextMenu>[0], 'connection' | 'anchorRef'> & {
  onKeyDown: (e: KeyboardEvent) => void;
};

describe('Escape in the menu', () => {
  it('closes it and is claimed with the focus on the dialog itself, so the dock keeps an open edit', async () => {
    const editing = { editing: {} } as unknown as Revising;
    const leaves = vi.fn();
    const button = win.document.createElement('button');
    win.document.body.appendChild(button);
    const at = mountPoint();
    const dock = { onKeyDown: (e: KeyboardEvent) => leavesEdit(e, editing) && leaves() };
    // The engine never answers: the menu shows its loading line, with nothing in it to focus.
    const connection = { request: () => new Promise(() => {}) } as unknown as Connection;
    const anchorRef = { current: button as unknown as HTMLElement };
    await act(async () => at.render(createElement(Dock, { ...dock, connection, anchorRef })));
    const surface = menu();
    expect(surface !== undefined).toBe(true);
    const press = Object.assign(new FakeEvent('keydown'), { key: 'Escape' });
    await act(async () => {
      surface?.dispatchEvent(press);
    });
    expect(press.defaultPrevented).toBe(true);
    expect(leaves).not.toHaveBeenCalled();
    expect(menuOpen()).toBe(false);
    expect(win.document.activeElement === button).toBe(true);
    button.parentNode?.removeChild(button);
  });
});
