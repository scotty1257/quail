import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

const win = installFakeWindow();
vi.stubGlobal('CSS', { supports: () => false, escape: (s: string) => s });
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal(
  'MutationObserver',
  class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  },
);
let createRoot: typeof import('react-dom/client').createRoot;
let Fact: typeof import('../web/src/views/Memory').Fact;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Fact } = await import('../web/src/views/Memory'));
});
afterAll(() => vi.unstubAllGlobals());

describe('the edit form of a fact that changed since the row was drawn (Undo, another device, a second edit)', () => {
  it('starts from the fact as it is now', async () => {
    const actions = {
      add: async () => {},
      edit: async () => {},
      forget: async () => {},
      history: async () => [],
      now: async () => memory('Lives in Porto') as never,
    };
    const memory = (text: string) => ({ uid: 'u1', kind: 'fact', text, source: 'user', created: 0, sensitive: false });
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const show = (text: string) =>
      act(async () => root.render(createElement(Fact, { memory: memory(text) as never, actions })));
    await show('Lives in Lisbon');
    // The list reloads with the new text (what Menu > Undo last change does); the row is keyed by uid and stays.
    await show('Lives in Porto');
    const edit = container.querySelectorAll('button').find((b: FakeNode) => b.textContent === 'Edit');
    await act(async () => void edit?.dispatchEvent(new FakeEvent('click')));
    const box = container.querySelector('textarea');
    // React sets a textarea's text as its defaultValue when it mounts.
    expect((box as unknown as { defaultValue: string }).defaultValue).toBe('Lives in Porto');
    await act(async () => root.unmount());
  });
});
