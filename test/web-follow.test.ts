import { afterEach, describe, expect, it, vi } from 'vitest';
import { EndFollower, focusAfterJump, followEnd, showToReader } from '../web/src/follow';

/** A transcript's scroller as the follower sees it: a column of content in a window, clamped as a browser clamps. */
class View {
  scrollHeight = 2000;
  clientHeight = 1000;
  private top = 0;
  get scrollTop(): number {
    return this.top;
  }
  set scrollTop(value: number) {
    this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight));
  }
  /** How far the end is below what shows. */
  get behindBy(): number {
    return this.scrollHeight - this.top - this.clientHeight;
  }
  /** The content changes height; a shorter column pulls the position up onto its new end, as a browser does. */
  setHeight(height: number): void {
    this.scrollHeight = height;
    this.scrollTop = this.top;
  }
}

describe('following the end of a conversation', () => {
  it('keeps the end in view the moment the content grows, not a spring behind it', () => {
    const view = new View();
    const follower = new EndFollower(view);
    follower.resized();
    expect(view.behindBy).toBe(0);
    view.setHeight(2400);
    follower.resized();
    expect(view.behindBy).toBe(0);
  });

  it('keeps following when the content shrinks and grows again before the scroll event comes', () => {
    // A row folds and the next output lands in the same moment: the browser pulls the position up onto the shorter
    // end, and by the time the scroll event is read the content is taller again. That is not the reader scrolling up.
    const view = new View();
    const follower = new EndFollower(view);
    follower.resized();
    view.setHeight(1900);
    follower.resized();
    view.setHeight(2100);
    follower.scrolled();
    expect(follower.following).toBe(true);
    follower.resized();
    expect(view.behindBy).toBe(0);
  });

  it('stops following when the reader scrolls up, and leaves them where they are as output arrives', () => {
    const view = new View();
    const follower = new EndFollower(view);
    follower.resized();
    follower.readerUp();
    view.scrollTop -= 300;
    follower.scrolled();
    expect(follower.following).toBe(false);
    const top = view.scrollTop;
    view.setHeight(2600);
    follower.resized();
    expect(view.scrollTop).toBe(top);
  });

  it('stops following when the reader drags the transcript or its scrollbar up', () => {
    const view = new View();
    const follower = new EndFollower(view);
    follower.resized();
    follower.grab();
    view.scrollTop -= 50;
    follower.scrolled();
    follower.release();
    expect(follower.following).toBe(false);
  });

  it('keeps following through a drag that only moves down to the end', () => {
    const view = new View();
    const follower = new EndFollower(view);
    follower.resized();
    follower.grab();
    view.scrollTop += 50;
    follower.scrolled();
    follower.release();
    expect(follower.following).toBe(true);
  });

  it('follows again once the reader is back at the end', () => {
    const view = new View();
    const follower = new EndFollower(view);
    follower.resized();
    follower.readerUp();
    view.scrollTop -= 300;
    follower.scrolled();
    view.setHeight(2500);
    follower.resized();
    view.scrollTop = view.scrollHeight;
    follower.scrolled();
    expect(follower.following).toBe(true);
    view.setHeight(2800);
    follower.resized();
    expect(view.behindBy).toBe(0);
  });

  it('does not stop following for a scroll up when there is nothing above to scroll to', () => {
    const view = new View();
    view.setHeight(600);
    const follower = new EndFollower(view);
    follower.readerUp();
    expect(follower.following).toBe(true);
    view.setHeight(1500);
    follower.resized();
    expect(view.behindBy).toBe(0);
  });

  it('says the reader is behind only once they are well up from the end, and jumps back on follow', () => {
    const view = new View();
    const changes: boolean[] = [];
    const follower = new EndFollower(view, (behind) => changes.push(behind));
    follower.resized();
    follower.readerUp();
    view.scrollTop -= 40;
    follower.scrolled();
    expect(follower.behind).toBe(false);
    view.scrollTop -= 200;
    follower.scrolled();
    expect(follower.behind).toBe(true);
    follower.follow();
    expect(view.behindBy).toBe(0);
    expect(follower.following).toBe(true);
    expect(follower.behind).toBe(false);
    expect(changes).toEqual([true, false]);
  });
});

describe('a reader who is at the end after all', () => {
  /** A follower on its own clock, already at the end. */
  function atEnd() {
    const clock = { now: 1000 };
    const view = new View();
    const follower = new EndFollower(view, undefined, () => clock.now);
    follower.resized();
    return { clock, view, follower };
  }

  it('is followed when a wheel up moved nothing, so a queued message does not cover the last lines', () => {
    const { clock, view, follower } = atEnd();
    follower.readerUp();
    // Its scroll may still be on the way: the page does not fight it.
    view.setHeight(2050);
    follower.resized();
    expect(view.behindBy).toBe(50);
    const other = atEnd();
    other.follower.readerUp();
    other.clock.now += 1000;
    other.view.setHeight(2057);
    other.follower.resized();
    expect(other.view.behindBy).toBe(0);
    expect(clock.now).toBe(1000);
  });

  it('is followed when they come back down to a line short of it, as output lands under their wheel', () => {
    const { view, follower } = atEnd();
    follower.readerUp();
    view.scrollTop -= 200;
    follower.scrolled();
    follower.readerDown();
    view.scrollTop += 160;
    follower.scrolled();
    view.setHeight(2057);
    follower.resized();
    expect(view.behindBy).toBe(0);
  });

  it('is not followed as a key takes them up, though the first frame of it moves the page by less than a pixel', () => {
    const { clock, view, follower } = atEnd();
    follower.readerUp();
    for (const step of [0.6, 14.4, 25]) {
      clock.now += 16;
      view.scrollTop -= step;
      follower.scrolled();
    }
    clock.now += 1000;
    view.setHeight(2057);
    follower.resized();
    expect(view.behindBy).toBe(97);
  });

  it('is not followed as a key takes them up, though rows above grew under the first frame of it', () => {
    const { clock, view, follower } = atEnd();
    follower.readerUp();
    view.setHeight(2300);
    view.scrollTop += 299.4;
    follower.resized();
    follower.scrolled();
    clock.now += 1000;
    view.scrollTop -= 40;
    follower.scrolled();
    view.setHeight(2400);
    follower.resized();
    expect(view.behindBy).toBeCloseTo(140.6);
  });

  it('is left alone a line up from it when they went no further down', () => {
    const { clock, view, follower } = atEnd();
    follower.readerUp();
    view.scrollTop -= 40;
    follower.scrolled();
    clock.now += 1000;
    view.setHeight(2057);
    follower.resized();
    expect(view.behindBy).toBe(97);
  });
});

describe('followEnd on the page', () => {
  /** The scroller's listeners and the observer's callback, so the test can play the browser. */
  function page() {
    const listeners = new Map<string, (e: unknown) => void>();
    const docListeners = new Map<string, (e: unknown) => void>();
    let observed: (() => void) | undefined;
    const watched: unknown[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observed = callback;
        }
        observe(el: unknown) {
          watched.push(el);
        }
        disconnect() {
          observed = undefined;
        }
      },
    );
    const view = new View();
    const child = {};
    const scroller = Object.assign(view, {
      children: [child],
      contains: (node: unknown) => node === scroller || node === child,
      ownerDocument: {
        body: {},
        addEventListener: (type: string, fn: (e: unknown) => void) => docListeners.set(type, fn),
        removeEventListener: (type: string) => docListeners.delete(type),
      },
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    });
    const content = {};
    const behind: boolean[] = [];
    const handle = followEnd(scroller as unknown as HTMLElement, content as HTMLElement, (b) => behind.push(b));
    return { view, listeners, docListeners, resize: () => observed?.(), watched, content, child, handle, behind };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('watches the content, the scroller and what the scroller holds, and keeps the end in view as they grow', () => {
    const p = page();
    expect(p.watched).toEqual(expect.arrayContaining([p.content, p.view, p.child]));
    p.view.setHeight(3000);
    p.resize();
    expect(p.view.behindBy).toBe(0);
  });

  it('stops following on a wheel up or an up key, and not on a key typed in the composer', () => {
    const p = page();
    p.resize();
    p.docListeners.get('keydown')?.({ key: 'PageUp', target: { isContentEditable: false, tagName: 'TEXTAREA' } });
    p.view.setHeight(2500);
    p.resize();
    expect(p.view.behindBy).toBe(0);
    p.listeners.get('wheel')?.({ deltaY: -30 });
    p.view.scrollTop -= 300;
    p.listeners.get('scroll')?.({});
    p.view.setHeight(3000);
    p.resize();
    expect(p.view.behindBy).toBe(800);
    expect(p.behind).toEqual([true]);
    p.handle.follow();
    expect(p.view.behindBy).toBe(0);
    expect(p.behind).toEqual([true, false]);
  });

  it('stays where the focus went when Tab moves it up out of view, and follows on when it moved nothing', () => {
    const p = page();
    p.resize();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
    /** Tab in the message box: the browser scrolls to what gets the focus once the key's listeners are done. */
    const tab = (by: number) => {
      p.docListeners.get('keydown')?.({ key: 'Tab', shiftKey: true, target: { tagName: 'TEXTAREA' } });
      p.view.scrollTop -= by;
      p.listeners.get('scroll')?.({});
      for (const frame of frames.splice(0)) frame(0);
    };
    tab(0);
    p.view.setHeight(2500);
    p.resize();
    expect(p.view.behindBy).toBe(0);
    tab(300);
    p.view.setHeight(3000);
    p.resize();
    expect(p.view.behindBy).toBe(800);
  });

  it('stays at a row a map pin opened, though the list grew, and follows on when the end is still in view', () => {
    const p = page();
    p.resize();
    // The part of a row the page uses: it scrolls the transcript, and its event reaches the scroller.
    const row = (by: number) =>
      ({
        scrollIntoView: () => {
          p.view.scrollTop -= by;
        },
        dispatchEvent: (e: Event) => p.listeners.get(e.type)?.(e),
      }) as unknown as Element;
    showToReader(row(0));
    p.view.setHeight(2200);
    p.resize();
    expect(p.view.behindBy).toBe(0);
    p.view.setHeight(2600);
    showToReader(row(100));
    p.resize();
    expect(p.view.behindBy).toBe(500);
  });

  it('knows a press on the scrollbar that Chromium says is on what the scroller stands in, and not one on the text', () => {
    const drag = (clientX: number) => {
      const p = page();
      Object.assign(p.view, { getBoundingClientRect: () => ({ right: 800, top: 0, bottom: 600 }) });
      p.resize();
      p.docListeners.get('pointerdown')?.({ target: {}, clientX, clientY: 300 });
      p.view.scrollTop -= 80;
      p.listeners.get('scroll')?.({});
      p.view.setHeight(2100);
      p.resize();
      return p.view.behindBy;
    };
    expect(drag(795)).toBe(180);
    expect(drag(500)).toBe(0);
  });

  it('lets go of a scrollbar whose release was never heard, once the pointer moves with no button down', () => {
    const p = page();
    p.resize();
    p.docListeners.get('pointerdown')?.({ target: p.view });
    p.docListeners.get('pointermove')?.({ buttons: 0 });
    p.view.scrollTop -= 80;
    p.listeners.get('scroll')?.({});
    p.view.setHeight(2100);
    p.resize();
    expect(p.view.behindBy).toBe(0);
  });

  it('keeps an older message in sight when its edit opens, and goes on following when it shows at the end', () => {
    const message = (top: number) => {
      const scrolled = vi.fn();
      const el = {
        getBoundingClientRect: () => ({ top: top - p.view.scrollTop }),
        scrollIntoView: scrolled,
        dispatchEvent: (e: Event) => p.listeners.get(e.type)?.(e),
      };
      return { el: el as unknown as Element, scrolled };
    };
    const p = page();
    Object.assign(p.view, { getBoundingClientRect: () => ({ top: 0 }) });
    p.resize();
    // The last message, with the editing bar making the dock taller.
    p.view.setHeight(2057);
    p.handle.show(message(1800).el);
    expect(p.view.behindBy).toBe(0);
    // An older one, reached without a wheel (Tab): the page stays there as the dock grows.
    p.view.scrollTop = 100;
    const older = message(300);
    p.handle.show(older.el);
    expect(older.scrolled).toHaveBeenCalled();
    p.view.setHeight(2200);
    p.resize();
    expect(p.view.scrollTop).toBe(100);
  });

  it('keeps following through a wheel up that the approval dock takes, and stops for one it passes on', () => {
    // The dock scrolls on its own and keeps its scroll (overscroll-behavior: contain): a wheel there moves the dock,
    // not the transcript, when the dock has more than it shows, or when a box in it is scrolled down and takes the
    // wheel first. A dock that fits, with nothing scrolled in it, lets the wheel through to the transcript.
    interface Box {
      scrollTop: number;
      scrollHeight: number;
      clientHeight: number;
      parentElement: Box | null;
      ownScroll?: boolean;
      closest(selector: string): Box | null;
    }
    const box = (parentElement: Box | null, over: Partial<Box> = {}): Box => {
      const b: Box = {
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 100,
        parentElement,
        ...over,
        closest: (selector) => {
          for (let n: Box | null = b; n; n = n.parentElement)
            if (selector === '[data-own-scroll]' && n.ownScroll) return n;
          return null;
        },
      };
      return b;
    };
    const p = page();
    p.resize();
    const grows = () => {
      p.view.setHeight(p.view.scrollHeight + 200);
      p.resize();
    };
    const dock = box(null, { ownScroll: true, scrollHeight: 600, clientHeight: 300 });
    const card = box(dock);
    p.listeners.get('wheel')?.({ deltaY: -30, target: box(card) });
    grows();
    expect(p.view.behindBy).toBe(0);
    // The dock fits now, but the card's preview is scrolled down: the wheel scrolls the preview.
    dock.scrollHeight = 300;
    const preview = box(card, { scrollTop: 40, scrollHeight: 400 });
    p.listeners.get('wheel')?.({ deltaY: -30, target: box(preview) });
    grows();
    expect(p.view.behindBy).toBe(0);
    // With nothing in the dock to scroll, the wheel scrolls the transcript, and that is the reader leaving the end.
    preview.scrollTop = 0;
    p.listeners.get('wheel')?.({ deltaY: -30, target: box(preview) });
    p.view.scrollTop -= 300;
    p.listeners.get('scroll')?.({});
    grows();
    expect(p.view.behindBy).toBe(500);
  });

  it('stops watching when stopped', () => {
    const p = page();
    p.handle.stop();
    expect(p.listeners.size).toBe(0);
    expect(p.docListeners.size).toBe(0);
  });
});

describe('the jump to the latest line, pressed', () => {
  it('gives the message box the focus after a key, which leaves the pill inert behind it', () => {
    // A keyboard's Enter or Space is a click with no presses counted, whatever pressed the pill before.
    expect(focusAfterJump({ detail: 0, pointerType: '' })).toBe(true);
    expect(focusAfterJump({ detail: 0, pointerType: 'touch' })).toBe(true);
  });

  it('gives it the focus after a click too, so the focus is not left on the pill as it goes inert', () => {
    expect(focusAfterJump({ detail: 1, pointerType: 'mouse' })).toBe(true);
    expect(focusAfterJump({ detail: 2, pointerType: 'mouse' })).toBe(true);
  });

  it('leaves the focus alone after a tap or a pen, so a phone keeps its keyboard down', () => {
    expect(focusAfterJump({ detail: 1, pointerType: 'touch' })).toBe(false);
    expect(focusAfterJump({ detail: 1, pointerType: 'pen' })).toBe(false);
  });
});
