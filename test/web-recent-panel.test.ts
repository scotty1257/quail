import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RecentItem } from '../web/src/recent';
import type { Route } from '../web/src/router';
import type { RecentMenu } from '../web/src/views/Shell';
import { FakeEvent, FakeNode, type FakeWindow, installFakeWindow } from './fake-dom';

/*
 * Recent's panel in a running page: the whole shell, mounted by React's client renderer on the fake document, so
 * Astryx's own popover opens, closes and moves the focus as it does in a browser. Escape and a press outside are
 * Astryx's to handle; this file covers what quail adds: closing on a pick and on any move to another page, and drawing
 * nothing on a phone, whose drawer lists Recent itself.
 */

const win = installFakeWindow();
layOutFakePage(win);

/**
 * What Astryx's layers read of a page beyond what the fake document has, added for this file alone (each test file
 * loads its own copy of fake-dom.ts):
 * - a layout box for every element (a layer opens only against a trigger that has one) and document order (it
 *   orders the focus candidates by it);
 * - parentElement (a layer is mounted from its marker's parent) and a <dialog>'s showModal (the phone's drawer);
 * - the window's navigator, performance clock and field constructors, and computed styles with a writing mode;
 * - selectors the fake matcher can't read, which Astryx asks (`:disabled`, `:popover-open`, `:scope > …`, and
 *   `details > summary:first-child` in its list of focusable things): each part the fake can't read matches nothing,
 *   as none of those states or elements occurs here. This file's own queries use simple compounds alone, and chain
 *   querySelector for a descendant.
 */
function layOutFakePage(page: FakeWindow) {
  const proto = FakeNode.prototype as FakeNode & Record<string, unknown>;
  proto.getClientRects = () => [{ x: 0, y: 0, width: 32, height: 32 }];
  proto.compareDocumentPosition = function (this: FakeNode, other: FakeNode) {
    const order = page.document.findAll(() => true);
    return order.indexOf(other) > order.indexOf(this) ? 4 : 2;
  };
  Object.defineProperty(proto, 'parentElement', {
    get(this: FakeNode) {
      const parent = this.parentNode;
      return parent && parent.nodeType === 1 ? parent : null;
    },
  });
  proto.showModal = function (this: FakeNode) {
    this.setAttribute('open', '');
  };
  proto.close = function (this: FakeNode) {
    this.removeAttribute('open');
  };
  const strict = FakeNode.prototype.matches;
  FakeNode.prototype.matches = function (this: FakeNode, selectors: string) {
    return selectors.split(',').some((one) => {
      try {
        return strict.call(this, one);
      } catch {
        return false;
      }
    });
  };
  const view = page as FakeWindow & Record<string, unknown>;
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
}

/** The media query under which Astryx's AppShell draws a phone's top bar and drawer in place of the rail. */
const PHONE = '(width < 768px)';

let createRoot: typeof import('react-dom/client').createRoot;
let Shell: typeof import('../web/src/views/Shell').Shell;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Shell } = await import('../web/src/views/Shell'));
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  win.matching.clear();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const recent: RecentItem[] = [
  { id: 'a', title: 'Alpha', updated: Date.now() },
  { id: 'b', title: 'Beta', updated: Date.now() },
];

const menu: RecentMenu = {
  rename: async () => {},
  pin: () => {},
  remove: () => {},
  preview: () => {},
  deleting: false,
};

/**
 * The shell, mounted on the open conversation `a`, and how to draw it again on another page, and to find and press
 * things in it.
 */
async function page() {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const show = (current: Route['page'], currentId?: string) =>
    act(async () =>
      root.render(
        createElement(
          Shell,
          { current, currentId, recent, recentMenu: menu } as Parameters<typeof Shell>[0],
          'the page',
        ),
      ),
    );
  await show('conversation', 'a');
  const body = win.document.body;
  const button = (label: string) => body.querySelectorAll('button').find((b) => b.getAttribute('aria-label') === label);
  const press = (target: FakeNode | undefined) =>
    act(async () => {
      if (!target) throw new Error('nothing to press');
      target.dispatchEvent(new FakeEvent('click'));
    });
  /** The open panel: Astryx gives its surface the dialog role only while it shows. */
  const panel = () => body.querySelector('.shell-recent-panel[role="dialog"]');
  const link = (href: string) =>
    panel()
      ?.querySelectorAll('a')
      .find((a) => a.getAttribute('href') === href);
  const focused = () => win.document.activeElement as FakeNode | null;
  return { show, button, press, panel, link, focused, body };
}

describe("Recent's panel, mounted in the shell", () => {
  it('opens from the rail’s Conversations, with the focus on its first row', async () => {
    const { button, press, panel, focused } = await page();
    expect(panel()).toBeNull();
    await press(button('Conversations'));
    expect(button('Conversations')?.getAttribute('aria-expanded')).toBe('true');
    expect(panel()?.getAttribute('aria-label')).toBe('Recent conversations');
    expect(focused()?.textContent).toBe('Alpha');
  });

  it('stays open while the page stays, and closes on the way to another page, giving the focus back', async () => {
    const { show, button, press, panel, focused } = await page();
    await press(button('Conversations'));
    await show('conversation', 'a');
    expect(panel()).not.toBeNull();
    await show('memory');
    expect(panel()).toBeNull();
    expect(button('Conversations')?.getAttribute('aria-expanded')).toBe('false');
    expect(focused()).toBe(button('Conversations'));
  });

  it('closes on the way to another conversation', async () => {
    const { show, button, press, panel } = await page();
    await press(button('Conversations'));
    await show('conversation', 'b');
    expect(panel()).toBeNull();
  });

  it('closes when a conversation is picked, the open one too, where the page does not change', async () => {
    const { button, press, panel, link } = await page();
    await press(button('Conversations'));
    await press(link('/c/a'));
    expect(panel()).toBeNull();
    await press(button('Conversations'));
    await press(link('/c/b'));
    expect(panel()).toBeNull();
  });

  it('closes on the way to the Conversations page', async () => {
    const { button, press, panel, link } = await page();
    await press(button('Conversations'));
    await press(link('/sessions'));
    expect(panel()).toBeNull();
  });

  it("closes when the window narrows to a phone's, and stays closed when it widens again", async () => {
    const { show, button, press, panel } = await page();
    await press(button('Conversations'));
    win.matching.add(PHONE);
    await show('conversation', 'a');
    expect(button('Conversations')).toBeUndefined();
    win.matching.delete(PHONE);
    await show('conversation', 'a');
    expect(button('Conversations')?.getAttribute('aria-expanded')).toBe('false');
    expect(panel()).toBeNull();
  });
});

describe("Recent on a phone's width", () => {
  it('has no panel, open or closed: the drawer lists Recent itself', async () => {
    win.matching.add(PHONE);
    const { body } = await page();
    expect(body.querySelector('.shell-recent-panel')).toBeNull();
  });

  it("gives the focus back to the drawer row's ⋯ when its rename is closed with Esc", async () => {
    win.matching.add(PHONE);
    const { button, press, body, focused } = await page();
    await press(button('Open navigation'));
    const more = () => body.querySelectorAll('.shell-recent-more').filter((m) => m.closest('dialog'));
    const betaMore = () => more().find((m) => m.getAttribute('aria-label') === 'More for Beta');
    await press(betaMore());
    const menuId = betaMore()?.getAttribute('aria-controls');
    const rowMenu = body.querySelectorAll('[id]').find((e) => e.getAttribute('id') === menuId);
    await press(rowMenu?.querySelectorAll('[role="menuitem"]').find((i) => i.textContent === 'Rename'));
    const field = () => body.querySelector('form.shell-recent-rename')?.querySelector('input');
    await vi.waitFor(() => act(async () => expect(field()).toBeTruthy()), 4000);
    // An input method's own Escape only drops what is being composed.
    await act(async () => void field()?.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', keyCode: 229 })));
    expect(field()).toBeTruthy();
    await act(async () => {
      field()?.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }));
    });
    // The row's ⋯ takes the focus on the next frame, once the row is drawn again.
    await vi.waitFor(() => act(async () => expect(focused()).toBe(betaMore())), 4000);
  });
});

describe("the rail's foot menus", () => {
  /** The menu `label`'s button controls, once it is pressed open. */
  async function openMenu(label: string) {
    const { button, press, body } = await page();
    await press(button(label));
    const id = button(label)?.getAttribute('aria-controls');
    return body.querySelectorAll('[id]').find((e) => e.getAttribute('id') === id);
  }

  it("open beside the rail as Recent's panel does, clear of its edge", async () => {
    expect((await openMenu('Settings, Memory and Health'))?.className).toContain('shell-rail-menu');
    expect((await openMenu('Account: Owner'))?.className).toContain('shell-rail-menu');
  });

  it('sit straight in the popover surface that app.css moves off the rail and edges', async () => {
    // app.css reaches the surface as `[popover] > .astryx-popover:has(> .shell-rail-menu)`.
    for (const label of ['Settings, Memory and Health', 'Account: Owner']) {
      const surface = (await openMenu(label))?.parentNode as FakeNode | undefined;
      expect(surface?.getAttribute('class'), label).toContain('astryx-popover');
      expect((surface?.parentNode as FakeNode | undefined)?.hasAttribute('popover'), label).toBe(true);
    }
  });

  it("open above their button in the phone's drawer, where nothing is beside them", async () => {
    win.matching.add(PHONE);
    const { button, press } = await page();
    await press(button('Open navigation'));
    await press(button('Settings, Memory and Health'));
    const id = button('Settings, Memory and Health')?.getAttribute('aria-controls');
    const menu = win.document.body.querySelectorAll('[id]').find((e) => e.getAttribute('id') === id);
    expect(menu).toBeDefined();
    expect(menu?.className).not.toContain('shell-rail-menu');
  });
});
