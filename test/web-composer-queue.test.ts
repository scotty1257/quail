import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * The messages queued while quail works, in a running page: React's client renderer on a fake document, with an
 * engine that answers queue.recall as quail's does. A press on a message puts it back in the box to edit; its ✕ drops
 * it. Either way the engine is told which message by its place and its words.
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

/**
 * A busy conversation's composer with `queue` waiting. The engine's queue is a copy: a recall takes the message named
 * when it is still there, as quail's does, and answers with nothing once it is not.
 */
async function page(queue: string[], engine = [...queue]) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const request = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method !== 'queue.recall') return {};
    const at = engine.indexOf(params.text as string);
    if (at < 0) return { text: null };
    const [text] = engine.splice(at, 1);
    return { text };
  };
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  mounted.push({ root, node: container });
  await act(async () =>
    root.render(
      createElement(Composer, {
        connection: { request } as never,
        sessionId: 's1',
        busy: true,
        queue,
        onError: () => {},
      }),
    ),
  );
  const box = container.querySelector('textarea');
  if (!box) throw new Error('no message box');
  const click = (node: FakeNode | undefined) =>
    act(async () => {
      if (!node) throw new Error('nothing to press');
      node.dispatchEvent(new FakeEvent('click'));
    });
  return {
    box,
    calls: () => calls.filter((c) => c.method === 'queue.recall').map((c) => c.params),
    edit: (i: number) => click(container.querySelectorAll('.queued-edit')[i]),
    remove: (i: number) => click(container.querySelectorAll('.queued-remove')[i]),
    type: (text: string) =>
      act(async () => {
        Object.assign(box, { value: text, selectionStart: text.length, selectionEnd: text.length });
        box.dispatchEvent(new FakeEvent('input'));
      }),
  };
}

describe('a queued message in the page', () => {
  it('drops on its ✕, telling the engine which one by its place and its words, and leaves the box as it was', async () => {
    const p = await page(['first', 'second']);
    await p.type('still writing');
    await p.remove(1);
    expect(p.calls()).toEqual([{ sessionId: 's1', index: 1, text: 'second' }]);
    expect(p.box.value).toBe('still writing');
    // The ✕ pressed is gone from the page with its message, so the keyboard goes on in the box.
    expect(win.document.activeElement).toBe(p.box);
  });

  it('goes back in the box on a press, to edit and send again', async () => {
    const p = await page(['first', 'second']);
    await p.edit(0);
    expect(p.calls()).toEqual([{ sessionId: 's1', index: 0, text: 'first' }]);
    expect(p.box.value).toBe('first');
    expect(win.document.activeElement).toBe(p.box);
  });

  it('joins what is already in the box rather than replacing it', async () => {
    const p = await page(['first']);
    await p.type('a note');
    await p.edit(0);
    expect(p.box.value).toBe('a note\n\nfirst');
  });

  it('changes nothing when it went to quail before the press reached the engine', async () => {
    const p = await page(['first'], []);
    await p.type('a note');
    await p.edit(0);
    expect(p.box.value).toBe('a note');
  });
});
