import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MockupSource } from '../web/src/mockup/link';
import { PICTURE_TAKER_TIMEOUT_MS } from '../web/src/mockup/pictures';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A mounted MockupFrame, its frame's window stood in for by the test: the box the owner sees, before and after the
 * frame's shell says how tall the page is.
 */
const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let MockupFrame: typeof import('../web/src/views/MockupFrame').MockupFrame;
let mounted: { root: Root; node: FakeNode } | undefined;

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ MockupFrame } = await import('../web/src/views/MockupFrame'));
});
afterEach(async () => {
  vi.useRealTimers();
  const was = mounted;
  mounted = undefined;
  await act(async () => was?.root.unmount());
});
afterAll(() => vi.unstubAllGlobals());

const source = {
  fetchHtml: async () => ({ html: '<p>x</p>', width: 'desktop' }),
} as unknown as MockupSource;

/** Mounts a desktop-width version at `scale`; `say` posts a message as its frame's shell would. */
async function frameAt(scale: number) {
  const node = win.document.createElement('div');
  win.document.body.appendChild(node);
  const root = createRoot(node as unknown as Element);
  mounted = { root, node };
  const props = { source, set: 'login form', letter: 'A' as const, changedAt: 1, scale, title: 'Mockup login form A' };
  await act(async () => root.render(createElement(MockupFrame, props)));
  const [frame] = node.querySelectorAll('iframe');
  const contentWindow = { postMessage: () => {} };
  Object.assign(frame, { contentWindow });
  const say = (data: unknown) =>
    act(async () => {
      win.dispatchEvent(Object.assign(new FakeEvent('message'), { source: contentWindow, data }));
    });
  const box = frame.parentNode as FakeNode;
  return { node, frame, box, say };
}

describe('MockupFrame', () => {
  it('leaves a frame scaled below half size a pixel to draw in, so its shell can say how tall the page is', async () => {
    const { frame, box, say } = await frameAt(0.29);
    expect(frame.style.height).toBe('1px');
    expect([box.style.width, box.style.height]).toEqual(['371px', '1px']);
    await say({ type: 'ready' });
    await say({ type: 'shown', height: 800 });
    expect(frame.style.height).toBe('800px');
    expect(box.style.height).toBe('232px');
  });

  it("draws a page with no background on white, as the model's picture of it is, not on the pane's fill", async () => {
    const { frame } = await frameAt(1);
    expect(frame.style.getPropertyValue('background-color')).toBe('#fff');
  });

  it('says a page that never reports its height did not finish drawing, until it does', async () => {
    vi.useFakeTimers();
    const { node, frame, say } = await frameAt(0.5);
    await say({ type: 'ready' });
    await act(async () => vi.advanceTimersByTime(PICTURE_TAKER_TIMEOUT_MS - 1));
    expect(node.textContent).toBe('');
    await act(async () => vi.advanceTimersByTime(1));
    expect(node.textContent).toBe(
      'Mockup login form A did not finish drawing. A script in one of these mockups may never end: ask for it again.',
    );
    await say({ type: 'shown', height: 300 });
    expect(node.textContent).toBe('');
    expect(node.querySelectorAll('iframe')[0]).toBe(frame);
    expect(frame.style.height).toBe('300px');
  });

  it('says nothing about a page that drew in time', async () => {
    vi.useFakeTimers();
    const { node, say } = await frameAt(0.5);
    await say({ type: 'ready' });
    await say({ type: 'shown', height: 1 });
    await act(async () => vi.advanceTimersByTime(2 * PICTURE_TAKER_TIMEOUT_MS));
    expect(node.textContent).toBe('');
  });
});
