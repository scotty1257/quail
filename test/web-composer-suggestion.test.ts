import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A suggestion filling the composer in a running page: React's client renderer on a fake document. A suggestion's …
 * stands for the words the owner has to fill in, so it is selected once it shows and typing replaces it.
 */

const win = installFakeWindow();
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

let createRoot: typeof import('react-dom/client').createRoot;
let Composer: typeof import('../web/src/views/Composer').Composer;
let draft: typeof import('../web/src/draft');
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
  draft = await import('../web/src/draft');
});

afterEach(async () => {
  for (const { root, node } of mounted.splice(0)) {
    await act(async () => root.unmount());
    node.parentNode?.removeChild(node);
  }
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Home's composer (no conversation yet), with the selection the box is given recorded. */
async function page() {
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  mounted.push({ root, node: container });
  await act(async () =>
    root.render(
      createElement(Composer, {
        connection: { request: async () => ({}) } as never,
        onSend: async () => {},
        onError: () => {},
      }),
    ),
  );
  const box = container.querySelector('textarea');
  if (!box) throw new Error('no message box');
  const selected = { start: -1, end: -1 };
  Object.assign(box, {
    setSelectionRange: (start: number, end: number) => Object.assign(selected, { start, end }),
  });
  /** Runs `fill` and lets React commit: the box is selected as it shows the new words, with no frame to wait for. */
  const settle = (fill: () => void) =>
    act(async () => {
      fill();
    });
  return { box, selected, settle };
}

describe('a suggestion filling the composer', () => {
  it('selects its …, in the focused box, so typing replaces it', async () => {
    const p = await page();
    await p.settle(() => draft.suggest('search the web for … and cite what you find'));
    expect(p.box.value).toBe('search the web for … and cite what you find');
    expect(win.document.activeElement).toBe(p.box);
    expect(p.selected).toEqual({ start: 19, end: 20 });
  });

  it('selects the … again when the same suggestion is picked again, though the box shows the same words', async () => {
    const p = await page();
    const text = 'explain how … works in this repo';
    await p.settle(() => draft.suggest(text));
    Object.assign(p.selected, { start: 3, end: 3 });
    await p.settle(() => draft.suggest(text));
    expect(p.box.value).toBe(text);
    expect(p.selected).toEqual({ start: 12, end: 13 });
  });

  it('leaves the caret alone for one with no …', async () => {
    const p = await page();
    await p.settle(() => draft.suggest('what did we work on last week?'));
    expect(p.box.value).toBe('what did we work on last week?');
    expect(p.selected).toEqual({ start: -1, end: -1 });
  });

  it('selects nothing in words that are not a suggestion, such as a message put back to edit', async () => {
    const p = await page();
    await p.settle(() => draft.setDraft('wait… try the other branch'));
    expect(p.box.value).toBe('wait… try the other branch');
    expect(p.selected).toEqual({ start: -1, end: -1 });
  });
});
