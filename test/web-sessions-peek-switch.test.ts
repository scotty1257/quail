import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { installFakeWindow } from './fake-dom';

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
let SessionPeek: typeof import('../web/src/views/Sessions').SessionPeek;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ SessionPeek } = await import('../web/src/views/Sessions'));
});
afterAll(() => vi.unstubAllGlobals());

const row = (id: string, title: string) => ({ id, title, mode: 'code', model: 'm', cwd: '/p', created: 0, updated: 0 });

describe('Preview moving to another conversation', () => {
  it('does not show the last one under the new title when the new one cannot be read', async () => {
    const request = (async (_: string, p: { sessionId: string }) => {
      if (p.sessionId === 'b') throw new Error('Could not read it.');
      return { session: row('a', 'First'), messages: 1, first: 'words of the first conversation' };
    }) as never;
    Object.assign(win.document, { getElementById: () => null });
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const show = (id: string, title: string) =>
      act(async () =>
        root.render(createElement(SessionPeek, { request, session: row(id, title) as never, onClose: () => {} })),
      );
    await show('a', 'First');
    expect(container.textContent).toContain('words of the first conversation');
    await show('b', 'Second');
    expect(container.textContent).toContain('Second');
    expect(container.textContent).not.toContain('words of the first conversation');
    await act(async () => root.unmount());
  });
});
