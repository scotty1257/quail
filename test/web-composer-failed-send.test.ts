import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A send that fails while the owner goes on typing, in a running page: the failed message comes back to the box
 * ahead of what was typed since, so neither is lost.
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
const mounted: { root: Root; node: FakeNode }[] = [];

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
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

describe('a send that fails after more was typed', () => {
  it('puts the failed message back ahead of the words typed since', async () => {
    let refuse: (e: Error) => void = () => {};
    const request = (method: string) =>
      method === 'turn.submit' ? new Promise((_, reject) => (refuse = reject)) : Promise.resolve({});
    const errors: string[] = [];
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    mounted.push({ root, node: container });
    await act(async () =>
      root.render(
        createElement(Composer, {
          connection: { request } as never,
          sessionId: 's1',
          onError: (m: string) => errors.push(m),
        }),
      ),
    );
    const box = container.querySelector('textarea');
    if (!box) throw new Error('no message box');
    const type = (text: string) =>
      act(async () => {
        Object.assign(box, { value: text, selectionStart: text.length, selectionEnd: text.length });
        box.dispatchEvent(new FakeEvent('input'));
      });
    await type('fix the parser');
    await act(async () => void box.dispatchEvent(new FakeEvent('keydown', { key: 'Enter' })));
    expect(box.value).toBe('');
    await type('and the tests');
    await act(async () => refuse(new Error('The engine is busy.')));
    expect(box.value).toBe('fix the parser\n\nand the tests');
    expect(errors).toEqual(['The engine is busy.']);
  });
});
