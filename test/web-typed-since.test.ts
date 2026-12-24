import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { KeySaved } from '../web/src/desktop';
import { TYPED_SINCE_TEXT } from '../web/src/views/page';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * Words typed while a save is out: the answer closes the form, which must not take them along. The Extensions page's
 * forms are in web-extensions-mounted.test.ts.
 */

vi.mock('@astryxdesign/core/DropdownMenu', () => ({ DropdownMenu: () => null }));
// The loading spinner reads the page by id to announce itself, which the fake document does not model.
vi.mock('@astryxdesign/core/Spinner', () => ({ Spinner: () => null }));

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

let createRoot: typeof import('react-dom/client').createRoot;
let KeyRow: typeof import('../web/src/views/Settings').KeyRow;
let root: Root | undefined;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ KeyRow } = await import('../web/src/views/Settings'));
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});
afterAll(() => vi.unstubAllGlobals());

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

/** The element on a page, and what the owner does there. */
async function mount(element: ReactElement) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  root = createRoot(node as unknown as Element);
  await act(async () => root?.render(element));
  await settle();
  const button = (words: string) => node.querySelectorAll('button').find((b: FakeNode) => b.textContent === words);
  const field = () => node.querySelector('input') as FakeNode & { value: string };
  return {
    text: () => node.textContent,
    field,
    isOpen: () => node.querySelector('form') !== null,
    press: async (words: string) => {
      const found = button(words);
      if (!found) throw new Error(`no button ${words}`);
      await act(async () => void found.dispatchEvent(new FakeEvent('click')));
    },
    type: async (text: string) => {
      const box = field();
      box.value = text;
      await act(async () => void box.dispatchEvent(new FakeEvent('input')));
    },
    submit: () => act(async () => void node.querySelector('form')?.dispatchEvent(new FakeEvent('submit'))),
  };
}

/** Calls that are answered, all of them, when the test says so. */
function held<T>(answer: T) {
  const waiting: (() => void)[] = [];
  const calls: unknown[][] = [];
  return {
    calls,
    call: (...args: unknown[]) => {
      calls.push(args);
      return new Promise<T>((resolve) => waiting.push(() => resolve(answer)));
    },
    answer: async () => {
      for (const resolve of waiting.splice(0)) resolve();
      await settle();
    },
  };
}

describe('a key in Settings', () => {
  const NAME = 'BRAVE_API_KEY';
  const row = (bridge: { setKey?: unknown; removeKey?: unknown }) =>
    createElement(KeyRow, { status: { name: NAME, source: 'keychain' }, bridge: bridge as never, onChanged() {} });

  it('keeps what was typed after Save, says that it is not saved, and saves it next', async () => {
    const set = held<KeySaved>({ ok: true });
    const page = await mount(row({ setKey: set.call }));
    await page.press('Set');
    await page.type('first');
    await page.submit();
    await page.type('first-and-more');
    await set.answer();
    expect(page.field().value).toBe('first-and-more');
    expect(page.text()).toContain(TYPED_SINCE_TEXT);
    await page.submit();
    await set.answer();
    expect(page.text()).toContain(`${NAME} is stored in your Keychain.`);
    expect(set.calls).toEqual([
      [NAME, 'first'],
      [NAME, 'first-and-more'],
    ]);
    expect(page.isOpen()).toBe(false);
    await page.press('Set');
    expect(page.text()).not.toContain(TYPED_SINCE_TEXT);
  });

  it('keeps a new value typed while the old one is removed', async () => {
    const remove = held<KeySaved>({ ok: true });
    const page = await mount(row({ removeKey: remove.call }));
    await page.press('Remove');
    await page.press('Set');
    await page.type('new');
    await remove.answer();
    expect(page.field().value).toBe('new');
    expect(page.text()).toContain(`${NAME} is removed from your Keychain.`);
  });
});
