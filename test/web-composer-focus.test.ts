import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The message box's accent edge (app.css) shows for a keyboard's focus only. A textarea matches :focus-visible on any
 * focus, and the page opens with the box focused, so a rule on that ringed the composer on every open, click and tap:
 * markKeyboardFocus marks the box when Tab or Shift+Tab put the focus there, and the edge follows the mark.
 */

const win = installFakeWindow();
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

let createRoot: typeof import('react-dom/client').createRoot;
let Composer: typeof import('../web/src/views/Composer').Composer;
let markKeyboardFocus: typeof import('../web/src/composer').markKeyboardFocus;
let KEYBOARD_FOCUS: string;
const mounted: { root: Root; node: FakeNode }[] = [];
const stops: (() => void)[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
  ({ markKeyboardFocus, KEYBOARD_FOCUS } = await import('../web/src/composer'));
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  for (const child of [...win.document.body.childNodes]) win.document.body.removeChild(child);
  win.document.activeElement = win.document.body;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** A key pressed where the focus is, as a browser sends it before the key's own default action. */
const press = (key: string, shiftKey = false) => {
  const at = win.document.activeElement ?? win.document.body;
  at.dispatchEvent(new FakeEvent('keydown', { key, shiftKey }));
};

/** A pointer pressed on `target`, as a click or a tap starts. */
const pointer = (target: FakeNode) => target.dispatchEvent(new FakeEvent('pointerdown'));

/** A button before the field and the field, in the page, the field watched. */
function page() {
  const before = win.document.createElement('button');
  const field = win.document.createElement('textarea');
  win.document.body.appendChild(before);
  win.document.body.appendChild(field);
  stops.push(markKeyboardFocus(field as unknown as HTMLElement));
  return { before, field, marked: () => field.hasAttribute(KEYBOARD_FOCUS) };
}

describe('the keyboard focus mark', () => {
  it('is set when Tab or Shift+Tab puts the focus in the field', () => {
    const p = page();
    p.before.focus();
    press('Tab');
    p.field.focus();
    expect(p.marked()).toBe(true);
    p.before.focus();
    expect(p.marked()).toBe(false);
    press('Tab', true);
    p.field.focus();
    expect(p.marked()).toBe(true);
  });

  it('is not set for a focus the page gives, as it does on opening a conversation', () => {
    const p = page();
    p.field.focus();
    expect(p.marked()).toBe(false);
  });

  it('is not set for a click or a tap, even after a Tab earlier on', () => {
    const p = page();
    p.before.focus();
    press('Tab');
    pointer(p.field);
    p.field.focus();
    expect(p.marked()).toBe(false);
  });

  it('is not set when another key came after the Tab, before the focus', () => {
    const p = page();
    press('Tab');
    press('Enter');
    p.field.focus();
    expect(p.marked()).toBe(false);
  });

  it('stays while the owner types, and goes with the focus or at a press of the pointer', () => {
    const p = page();
    p.before.focus();
    press('Tab');
    p.field.focus();
    press('h');
    press('i');
    expect(p.marked()).toBe(true);
    pointer(p.field);
    expect(p.marked()).toBe(false);
    p.before.focus();
    press('Tab');
    p.field.focus();
    p.before.focus();
    expect(p.marked()).toBe(false);
  });

  it('goes, and is not set again, once the watch stops', () => {
    const p = page();
    p.before.focus();
    press('Tab');
    p.field.focus();
    stops.pop()?.();
    expect(p.marked()).toBe(false);
    p.before.focus();
    press('Tab');
    p.field.focus();
    expect(p.marked()).toBe(false);
  });
});

describe("the composer's message box", () => {
  async function composer() {
    const node = win.document.createElement('div');
    win.document.body.appendChild(node);
    const root = createRoot(node as unknown as Element);
    mounted.push({ root, node });
    await act(async () =>
      root.render(
        createElement(Composer, {
          connection: { request: async () => ({}) } as never,
          sessionId: 's1',
          onError: () => {},
        }),
      ),
    );
    const box = node.querySelector('textarea');
    if (!box) throw new Error('no message box');
    return box;
  }

  it('is marked when Tab brings the focus in, and not when the page or a press does', async () => {
    const box = await composer();
    const before = win.document.createElement('button');
    win.document.body.appendChild(before);
    await act(async () => box.focus());
    expect(box.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
    await act(async () => before.focus());
    await act(async () => {
      press('Tab');
      box.focus();
    });
    expect(box.hasAttribute(KEYBOARD_FOCUS)).toBe(true);
    await act(async () => pointer(box));
    expect(box.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
  });
});
