import { afterEach, describe, expect, it, vi } from 'vitest';
import { floatingDock, trackDockHeight } from '../web/src/viewport';

/*
 * The floating dock's height, as the conversation measures it for the transcript's scroll-margin (app.css): the
 * composer and any card docked on it float over the transcript's end, so an item Tab reaches under them counted as in
 * view and its focus ring was hidden there.
 */

/** A node in a parent chain, as floatingDock walks it. */
const node = (parentNode: object | null = null) => ({ parentNode }) as unknown as Node;

/** ResizeObserver as the page has it: the callback it was made with, and what it watches. */
class FakeObserver {
  static last: FakeObserver | undefined;
  watched: Element[] = [];
  disconnected = false;
  constructor(readonly fire: () => void) {
    FakeObserver.last = this;
  }
  observe(el: Element) {
    this.watched.push(el);
  }
  disconnect() {
    this.disconnected = true;
  }
}

/** An element whose style takes custom properties, as the CSSOM's does, counting the writes. */
const styled = () => {
  const props = new Map<string, string>();
  const el = {
    props,
    writes: 0,
    style: {
      setProperty: (k: string, v: string) => {
        el.writes++;
        props.set(k, v);
      },
      removeProperty: (k: string) => props.delete(k),
    },
  };
  return el;
};

afterEach(() => {
  vi.unstubAllGlobals();
  FakeObserver.last = undefined;
});

describe('the floating dock', () => {
  it("is the scroller's child that holds the dock, however deep the dock sits in it", () => {
    const scroller = node();
    const holder = node(scroller);
    const slot = node(holder);
    const dock = node(slot);
    expect(floatingDock(scroller, dock)).toBe(holder);
    expect(floatingDock(scroller, holder)).toBe(holder);
  });

  it('is none when the dock is not under the scroller', () => {
    expect(floatingDock(node(), node(node()))).toBeUndefined();
  });
});

describe("the dock's height for the transcript", () => {
  it('is written on the conversation at once, and again each time the dock changes size', () => {
    vi.stubGlobal('ResizeObserver', FakeObserver);
    const conversation = styled();
    let height = 112;
    const box = { getBoundingClientRect: () => ({ height }) } as unknown as Element;
    trackDockHeight(conversation as unknown as HTMLElement, box);
    expect(conversation.props.get('--quail-dock-height')).toBe('112px');
    expect(FakeObserver.last?.watched).toEqual([box]);
    // A card docks on the composer: the floating part is taller, and so is the room an item keeps under it.
    height = 356;
    FakeObserver.last?.fire();
    expect(conversation.props.get('--quail-dock-height')).toBe('356px');
  });

  it('is written in whole pixels, and only when they change, since each write restyles the whole transcript', () => {
    // The dock resizes on every frame of a card's fold and every new line in the box; the property is inherited
    // by every item in the transcript.
    vi.stubGlobal('ResizeObserver', FakeObserver);
    const conversation = styled();
    let height = 355.6;
    const box = { getBoundingClientRect: () => ({ height }) } as unknown as Element;
    trackDockHeight(conversation as unknown as HTMLElement, box);
    expect(conversation.props.get('--quail-dock-height')).toBe('356px');
    for (const frame of [355.8, 356.2, 356.4]) {
      height = frame;
      FakeObserver.last?.fire();
    }
    expect(conversation.writes).toBe(1);
    height = 380.7;
    FakeObserver.last?.fire();
    expect(conversation.props.get('--quail-dock-height')).toBe('381px');
    expect(conversation.writes).toBe(2);
  });

  it('stops measuring and leaves no stale height behind when the dock goes', () => {
    vi.stubGlobal('ResizeObserver', FakeObserver);
    const conversation = styled();
    const box = { getBoundingClientRect: () => ({ height: 112 }) } as unknown as Element;
    const stop = trackDockHeight(conversation as unknown as HTMLElement, box);
    stop();
    expect(FakeObserver.last?.disconnected).toBe(true);
    expect(conversation.props.has('--quail-dock-height')).toBe(false);
  });

  it('does nothing where the browser has no ResizeObserver, and app.css then keeps no room', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const conversation = styled();
    const box = { getBoundingClientRect: () => ({ height: 112 }) } as unknown as Element;
    trackDockHeight(conversation as unknown as HTMLElement, box)();
    expect(conversation.props.size).toBe(0);
  });
});
