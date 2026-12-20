import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIDEBAR_SELECTOR, sidebarGlassWidth, watchSidebarGlass } from '../web/src/glass';

/** An element whose box is `rect`. */
const box = (rect: Partial<DOMRect>) =>
  ({ getBoundingClientRect: () => ({ left: 0, width: 0, height: 0, ...rect }) as DOMRect }) as Element;

describe('sidebarGlassWidth', () => {
  it("is the column's width, rounded, when it stands at the window's left", () => {
    expect(sidebarGlassWidth(box({ width: 240.4, height: 700 }))).toBe(240);
  });

  it('is null with no column, an empty one (the phone bar) or one away from the left edge', () => {
    expect(sidebarGlassWidth(null)).toBeNull();
    expect(sidebarGlassWidth(box({ width: 0, height: 700 }))).toBeNull();
    expect(sidebarGlassWidth(box({ width: 240, height: 0 }))).toBeNull();
    expect(sidebarGlassWidth(box({ left: 12, width: 240, height: 700 }))).toBeNull();
  });
});

describe('watchSidebarGlass', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Stub observers that record what they watch and let the test fire them. */
  function observers() {
    const resized: Array<() => void> = [];
    const mutated: Array<() => void> = [];
    const observed = new Set<Element>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(fn: () => void) {
          resized.push(fn);
        }
        observe(el: Element) {
          observed.add(el);
        }
        unobserve(el: Element) {
          observed.delete(el);
        }
        disconnect() {
          observed.clear();
        }
      },
    );
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(fn: () => void) {
          mutated.push(fn);
        }
        observe() {}
        disconnect() {
          mutated.length = 0;
        }
      },
    );
    return {
      resize: () => {
        for (const fn of resized) fn();
      },
      mutate: () => {
        for (const fn of [...mutated]) fn();
      },
      observed,
    };
  }

  it('sends the width at once, again when it changes, and null once the column is gone', () => {
    const fire = observers();
    let rect = { width: 240, height: 700 };
    let column: Element | null = { getBoundingClientRect: () => ({ left: 0, ...rect }) } as unknown as Element;
    const doc = { body: {} as HTMLElement, querySelector: (s: string) => (s === SIDEBAR_SELECTOR ? column : null) };
    const send = vi.fn();
    const stop = watchSidebarGlass(doc as unknown as Document, send);
    expect(send.mock.calls).toEqual([[240]]);
    expect(fire.observed.has(column as Element)).toBe(true);
    rect = { width: 300, height: 700 };
    fire.resize();
    // A change elsewhere in the page that leaves the column as it was sends nothing.
    fire.mutate();
    expect(send.mock.calls).toEqual([[240], [300]]);
    column = null;
    fire.mutate();
    expect(send.mock.calls).toEqual([[240], [300], [null]]);
    stop();
    expect(fire.observed.size).toBe(0);
  });
});
