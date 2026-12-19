import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Jump to latest pressed in a running page: React's client renderer on a fake document, the pill in a conversation
 * beside the dock's message box, as Conversation lays them out. The pill goes inert once the page is at the end, so a
 * press that left the focus on it would drop the focus to the page.
 */

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let JumpToLatest: typeof import('../web/src/views/JumpToLatest').JumpToLatest;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ JumpToLatest } = await import('../web/src/views/JumpToLatest'));
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
  win.document.activeElement = win.document.body;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** A conversation with the pill showing over its dock, and the dock's message box. */
async function conversation() {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const onJump = vi.fn();
  await act(async () =>
    root.render(
      createElement(
        'div',
        { className: 'conversation' },
        createElement(JumpToLatest, { behind: true, onJump }),
        createElement('div', { className: 'dock' }, createElement('textarea', { className: 'composer-text' })),
      ),
    ),
  );
  const pill = node.querySelector('button');
  const box = node.querySelector('textarea');
  if (!pill || !box) throw new Error('no pill or no box');
  /** A press on the pill by `pointerType`, counted as a pointer's (`detail` 1) or not (0, a key's). */
  const press = (pointerType: string, detail = 1) =>
    act(async () => {
      if (pointerType) pill.dispatchEvent(Object.assign(new FakeEvent('pointerdown'), { pointerType }));
      pill.dispatchEvent(Object.assign(new FakeEvent('click'), { detail }));
    });
  return { pill, box, onJump, press };
}

describe('Jump to latest, pressed', () => {
  it('by a mouse, jumps and hands the focus to the message box rather than leave it on the pill', async () => {
    const c = await conversation();
    await act(async () => c.pill.focus());
    await c.press('mouse');
    expect(c.onJump).toHaveBeenCalledTimes(1);
    expect(win.document.activeElement).toBe(c.box);
  });

  it('by a key, jumps and hands the focus to the message box', async () => {
    const c = await conversation();
    await act(async () => c.pill.focus());
    await c.press('', 0);
    expect(c.onJump).toHaveBeenCalledTimes(1);
    expect(win.document.activeElement).toBe(c.box);
  });

  it('by a finger, jumps and leaves the focus where it was, so a phone keeps its keyboard down', async () => {
    const c = await conversation();
    await c.press('touch');
    expect(c.onJump).toHaveBeenCalledTimes(1);
    expect(win.document.activeElement).not.toBe(c.box);
    // A key after a tap still hands it over: it counts no presses.
    await c.press('', 0);
    expect(win.document.activeElement).toBe(c.box);
  });
});
