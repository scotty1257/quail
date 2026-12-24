import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeEvent, type FakeNode, installFakeWindow } from './fake-dom';

/*
 * A code paste in a running page: React's client renderer on a fake document. The browser scrolls the box to the caret
 * for its own paste, but not for one the page puts in, so the page does it. The fake lays the copy of the code behind
 * the box (ComposerMirror) out in lines of 20 px, in a box that shows eight of them.
 */

const LINE = 20;
const PADDING = 8;
const HEIGHT = 8 * LINE;

const win = installFakeWindow();
let createRoot: typeof import('react-dom/client').createRoot;
let Composer: typeof import('../web/src/views/Composer').Composer;
let forgetUnsent: typeof import('../web/src/unsent').forgetUnsent;
let mounted: { root: Root; container: FakeNode } | undefined;

beforeAll(async () => {
  ({ createRoot } = await import('react-dom/client'));
  ({ Composer } = await import('../web/src/views/Composer'));
  ({ forgetUnsent } = await import('../web/src/unsent'));
});
afterEach(async () => {
  await act(async () => mounted?.root.unmount());
  mounted?.container.parentNode?.removeChild(mounted.container);
  forgetUnsent();
  vi.stubGlobal('quailDesktop', undefined);
});
afterAll(() => vi.unstubAllGlobals());

/** The text nodes under `node`, in order. */
const textNodes = (node: FakeNode): FakeNode[] =>
  node.nodeType === 3 ? [node] : node.childNodes.flatMap((child) => textNodes(child));

/** The composer holding `value` with the caret at `caret`, and what it takes to paste into it. */
async function composer(value: string, caret: number) {
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  mounted = { root, container };
  const connection = { request: async () => ({}) } as never;
  await act(async () => root.render(createElement(Composer, { connection, sessionId: 's1', onError: () => {} })));
  const box = container.querySelector('textarea') as FakeNode & {
    value: string;
    selectionStart: number;
    selectionEnd: number;
    scrollTop: number;
  };
  const copy = () => container.querySelector('.composer-mirror') as (FakeNode & { scrollTop: number }) | null;
  const put = (text: string, at: number) => {
    Object.assign(box, { value: text, selectionStart: at, selectionEnd: at });
    box.dispatchEvent(new FakeEvent('input'));
  };
  Object.assign(box, {
    scrollTop: 0,
    clientHeight: HEIGHT,
    setSelectionRange: (start: number, end: number) => Object.assign(box, { selectionStart: start, selectionEnd: end }),
  });
  Object.assign(win.document, {
    execCommand: (_command: string, _ui: boolean, html: string) => {
      const text = html.replace(/&lt;/g, '<').replace(/&amp;/g, '&');
      const before = box.value.slice(0, box.selectionStart);
      put(before + text + box.value.slice(box.selectionEnd), before.length + text.length);
      return true;
    },
    createRange: () => {
      const span = { start: 0, end: 0 };
      const offsetOf = (node: FakeNode, offset: number) => {
        const nodes = textNodes(copy() as FakeNode);
        const before = nodes.slice(0, nodes.indexOf(node)).map((n) => n.textContent);
        return before.join('').length + offset;
      };
      return {
        setStart: (node: FakeNode, offset: number) => Object.assign(span, { start: offsetOf(node, offset) }),
        setEnd: (node: FakeNode, offset: number) => Object.assign(span, { end: offsetOf(node, offset) }),
        getBoundingClientRect() {
          const before = (copy()?.textContent ?? '').slice(0, span.start);
          // As Chromium has it: an empty range just after a line break has no place.
          if (span.start === span.end && before.endsWith('\n')) return { top: 0, bottom: 0 };
          const top = PADDING + (before.split('\n').length - 1) * LINE - (copy()?.scrollTop ?? 0);
          return { top, bottom: top + LINE };
        },
      };
    },
  });
  await act(async () => put(value, caret));
  return {
    box,
    copy,
    /** Pastes `text`, after which the page has a frame to draw in. */
    async paste(text: string, types = ['text/plain']) {
      const event = new FakeEvent('paste');
      Object.assign(event, { clipboardData: { files: [], types, getData: () => text } });
      await act(async () => {
        box.dispatchEvent(event);
        await new Promise((r) => setTimeout(r, 10));
      });
    },
  };
}

/** Where the line `line` (from 0) is drawn in the box now: whole within it when top ≥ 0 and bottom ≤ HEIGHT. */
const drawn = (line: number, scrollTop: number) => ({
  top: PADDING + line * LINE - scrollTop,
  bottom: PADDING + (line + 1) * LINE - scrollTop,
});

const CODE = Array.from({ length: 60 }, (_, i) => `  const value${i} = compute(${i});`).join('\n');

describe('a long code paste', () => {
  it.each([
    ['at the end', 'look: ', 6],
    ['before more lines', `look: ${'\nmore'.repeat(40)}`, 6],
    ['in the middle of a line', 'look: and tell me', 6],
  ])('%s brings the caret into view, and the copy of the code with it', async (_, value, caret) => {
    const p = await composer(value, caret);
    await p.paste(CODE);
    const before = p.box.value.slice(0, p.box.selectionStart);
    expect(before).toContain('value59');
    const line = drawn(before.split('\n').length - 1, p.box.scrollTop);
    expect(line.top).toBeGreaterThanOrEqual(0);
    expect(line.bottom).toBeLessThanOrEqual(HEIGHT);
    expect(p.copy()?.scrollTop).toBe(p.box.scrollTop);
  });

  it('does so for text the app looked at first, too', async () => {
    vi.stubGlobal('quailDesktop', { clipboardImages: async () => [] });
    const p = await composer('', 0);
    await p.paste(CODE, ['Files']);
    // The app's look and the frame after it take as long as they take on a busy Mac.
    await vi.waitFor(() => expect(p.box.scrollTop).toBeGreaterThan(50 * LINE));
    expect(p.box.value).toContain('value59');
  });

  it('does so for prose the app looked at first, which has no copy behind it', async () => {
    vi.stubGlobal('quailDesktop', { clipboardImages: async () => [] });
    const p = await composer('', 0);
    Object.assign(p.box, { scrollHeight: 900 });
    await p.paste('Some words.\n'.repeat(45), ['Files']);
    await vi.waitFor(() => expect(p.box.scrollTop).toBe(900));
    expect(p.copy()).toBeNull();
  });

  it('leaves the box where it is when the caret shows already', async () => {
    const p = await composer('', 0);
    await p.paste('if (a) {\n  b();\n}');
    expect(p.box.value).toBe('```\nif (a) {\n  b();\n}\n```');
    expect(p.box.scrollTop).toBe(0);
  });
});
