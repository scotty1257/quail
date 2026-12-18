import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Recent's panel in a running page: React's client renderer on a fake document. The panel is Astryx's popover, which
 * closes itself on Escape and on a press outside it; following one of its links is quail's to close it on.
 */

const win = installFakeWindow();

let createRoot: typeof import('react-dom/client').createRoot;
let RecentList: typeof import('../web/src/views/Shell').RecentList;
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ RecentList } = await import('../web/src/views/Shell'));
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

/** The panel's list, mounted, and how many times picking from it asked the panel to close. */
async function openPanel() {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted.push({ root, node });
  const picks: string[] = [];
  await act(async () =>
    root.render(
      createElement(RecentList, {
        current: 'home',
        recent: [
          { id: 'a', title: 'Alpha', updated: Date.now() },
          { id: 'b', title: 'Beta', updated: Date.now() },
        ],
        onPick: () => picks.push('close'),
      }),
    ),
  );
  /** The link the panel shows for `href`. */
  const link = (href: string) => {
    const found = [...node.querySelectorAll('a')].find((a) => a.getAttribute('href') === href);
    if (!found) throw new Error(`no link to ${href}`);
    return found;
  };
  const click = (target: FakeNode) =>
    act(async () => {
      target.dispatchEvent(new FakeEvent('click'));
    });
  return { link, click, picks };
}

describe("following a link in Recent's panel", () => {
  it('closes the panel when a conversation is picked', async () => {
    const { link, click, picks } = await openPanel();
    await click(link('/c/b'));
    expect(picks).toEqual(['close']);
  });

  it('closes the panel on the way to the Conversations page', async () => {
    const { link, click, picks } = await openPanel();
    await click(link('/sessions'));
    expect(picks).toEqual(['close']);
  });
});
