import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The conversation's Back and Forward buttons in a running page: React's client renderer on a fake document, over a
 * tab history that records what the buttons ask of it. Each button is off while there is nowhere to go, and turns on
 * as soon as the app opens a page.
 */
const win = installFakeWindow();
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });

const asked: string[] = [];
let state: unknown = null;
vi.stubGlobal('history', {
  get state() {
    return state;
  },
  pushState: (next: unknown) => {
    state = next;
  },
  replaceState: (next: unknown) => {
    state = next;
  },
  back: () => asked.push('back'),
  forward: () => asked.push('forward'),
});
const stored = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => stored.set(k, v),
});

let createRoot: typeof import('react-dom/client').createRoot;
let PageNav: typeof import('../web/src/views/PageNav').PageNav;
let tabHistory: typeof import('../web/src/pagehistory').tabHistory;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ PageNav } = await import('../web/src/views/PageNav'));
  ({ tabHistory } = await import('../web/src/pagehistory'));
});
afterAll(() => vi.unstubAllGlobals());

describe('the back and forward buttons', () => {
  it('are off on the first page, and Back goes back once a page has opened', async () => {
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => root.render(createElement(PageNav)));
    const button = (name: string) => {
      const found = container.querySelectorAll('button').find((b) => b.getAttribute('aria-label') === name);
      if (!found) throw new Error(`no ${name} button`);
      return found;
    };
    const off = (b: FakeNode) => b.getAttribute('disabled') !== null || b.getAttribute('aria-disabled') === 'true';
    expect(off(button('Back'))).toBe(true);
    expect(off(button('Forward'))).toBe(true);

    await act(async () => tabHistory().push('/c/one'));
    expect(off(button('Back'))).toBe(false);
    expect(off(button('Forward'))).toBe(true);

    await act(async () => {
      button('Back').dispatchEvent(new FakeEvent('click'));
    });
    expect(asked).toEqual(['back']);
    await act(async () => root.unmount());
  });
});
