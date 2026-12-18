import { afterEach, describe, expect, it, vi } from 'vitest';
import { EndFollower, followEnd } from '../web/src/follow';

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

  it('keeps the end in view as an approval docks and leaves, and a reader who scrolled up where they are', () => {
    // The dock is part of the scroller's content: a card docking makes it taller, and answered, the card leaves the
    // dock as its answered line joins the transcript, a little shorter.
    const view = new View();
    const changes: boolean[] = [];
    const follower = new EndFollower(view, (behind) => changes.push(behind));
    follower.resized();
    view.setHeight(2320);
    follower.resized();
    expect(view.behindBy).toBe(0);
    view.setHeight(2180);
    follower.resized();
    expect(view.behindBy).toBe(0);
    // Scrolled well up, a card docking moves nothing, and the jump to the latest stays on offer until it is used.
    follower.readerUp();
    view.scrollTop -= 400;
    follower.scrolled();
    const top = view.scrollTop;
    view.setHeight(2500);
    follower.resized();
    expect(view.scrollTop).toBe(top);
    view.setHeight(2360);
    follower.resized();
    expect(view.scrollTop).toBe(top);
    expect(changes).toEqual([true]);
    follower.follow();
    expect(view.behindBy).toBe(0);
    expect(changes).toEqual([true, false]);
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

  it('stops watching when stopped', () => {
    const p = page();
    p.handle.stop();
    expect(p.listeners.size).toBe(0);
    expect(p.docListeners.size).toBe(0);
  });
});
