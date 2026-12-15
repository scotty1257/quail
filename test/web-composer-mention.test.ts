import { act, createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { completeMention } from '../web/src/composer';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

const win = installFakeWindow();
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);
Object.assign(win, {
  innerHeight: 800,
  visualViewport: { offsetTop: 0, height: 800, addEventListener: () => {}, removeEventListener: () => {} },
});
let createRoot: typeof import('react-dom/client').createRoot;
let Composer: typeof import('../web/src/views/Composer').Composer;
beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
});
afterAll(() => vi.unstubAllGlobals());

async function page(paths: string[]) {
  const request = async (method: string) => (method === 'files.complete' ? { paths } : {});
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () =>
    root.render(createElement(Composer, { connection: { request } as never, sessionId: 's1', onError: () => {} })),
  );
  const box = container.querySelector('textarea') as FakeNode;
  const fire = (type: string, init: ConstructorParameters<typeof FakeEvent>[1] = {}) =>
    act(async () => void box.dispatchEvent(new FakeEvent(type, init)));
  await act(async () => box.focus());
  return {
    box,
    type: async (value: string, caret = value.length) => {
      Object.assign(box, { value, selectionStart: caret, selectionEnd: caret });
      await fire('input');
    },
    enter: () => fire('keydown', { key: 'Enter' }),
  };
}

describe('completing an @ path in the middle of a message', () => {
  it('keeps the words after the caret', async () => {
    const p = await page(['README.md']);
    const text = 'compare @REA with the changelog and fix both';
    await p.type(text, 'compare @REA'.length);
    await p.enter();
    expect(p.box.value).toBe('compare @README.md with the changelog and fix both');
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect((p.box as unknown as { selectionStart: number }).selectionStart).toBe('compare @README.md '.length);
  });

  it('completes at the end of a message as before', async () => {
    const p = await page(['README.md']);
    await p.type('compare @REA');
    await p.enter();
    expect(p.box.value).toBe('compare @README.md ');
  });
});

describe('completeMention', () => {
  it('replaces only the @ token and puts the caret after the path', () => {
    const text = 'compare @REA with the changelog';
    const r = completeMention(text, { start: 8 }, 12, 'README.md');
    expect(r.value).toBe('compare @README.md with the changelog');
    expect(r.caret).toBe('compare @README.md '.length);
  });

  it('keeps a tail that does not start with a space apart from the path', () => {
    const r = completeMention('see @RE,ok', { start: 4 }, 7, 'README.md');
    expect(r.value).toBe('see @README.md ,ok');
    expect(r.caret).toBe('see @README.md '.length);
  });

  it('leaves a folder open for the next part and keeps the tail', () => {
    const r = completeMention('open @sr and more', { start: 5 }, 8, 'src/');
    expect(r.value).toBe('open @src/ and more');
    expect(r.caret).toBe('open @src/'.length);
  });
});
