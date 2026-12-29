/**
 * Keeping the end of a conversation in view while output arrives, in place of Astryx's ChatLayout follower.
 *
 * Astryx follows with a spring that closes about a twentieth of the gap each frame, so output that grows in bursts (a
 * list, a code block, a tool row) sat 150–350px under the composer for over a second. Worse, it judged "the reader
 * scrolled up" from position alone: when a row folded and the next output landed before the scroll event was read,
 * the browser's pull up onto the shorter end looked like the reader, and it stopped following for good. Measured on
 * a long streamed turn: 11,873px behind at its end.
 *
 * This follower moves to the end in the ResizeObserver callback, after layout and before paint, so nothing is drawn
 * behind. Only the reader stops it: a wheel or key up, or an upward scroll while a finger or the scrollbar holds the
 * transcript, or a jump they asked for (showToReader). A move the browser makes on its own is never taken for the reader. Reaching the end follows again.
 */

/** The scroller as the follower reads and moves it. */
export interface FollowView {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/** How far from the end, in px, still counts as at it: a scroll position can stop a fraction short. */
const AT_END_PX = 1;

/** How near the end, in px, a reader coming down to it is taken to have reached it: output that lands between their
 * wheel and its scroll event leaves them a line or two short, where nothing on the page says they are behind. */
const NEAR_END_PX = 50;

/** How long, in ms, a wheel or key up may take to move the page. One that moved nothing by then went elsewhere (a code
 * block that scrolls on its own), and the reader is still at the end. */
const LEAVING_MS = 300;

/** How far up from the end, in px, the reader is before the jump-to-latest button shows: Astryx's own threshold. */
const BEHIND_PX = 100;

/** The follow state of one transcript. Pure: the page wires it to events in followEnd, and a test drives it. */
export class EndFollower {
  /** Whether the end is kept in view as the content grows. */
  following = true;
  /** Whether the reader is well up from the end, so the jump-to-latest button shows. */
  behind = false;
  private held = false;
  private lastTop: number;
  /** Whether the end was in view when the follower last looked, before whatever has grown since. */
  private atEnd = true;
  /** When the reader last asked to go up. */
  private leftAt = 0;
  /** Whether the end has been out of view since they did. */
  private hasLeft = true;
  /** The reader's last move was down, toward the end. */
  private returning = false;

  constructor(
    private readonly view: FollowView,
    private readonly onBehind?: (behind: boolean) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.lastTop = view.scrollTop;
  }

  /**
   * The content or the scroller changed size: keep the end in view while following. A reader who asked to go up and
   * never left the end is following still, or a queued message's strip would cover the lines they are reading.
   */
  resized(): void {
    if (this.atEnd && this.now() - this.leftAt > LEAVING_MS) this.following = true;
    if (this.following) this.toEnd();
    else this.atEnd = this.distance() <= AT_END_PX;
    this.report();
  }

  /** The scroller moved. Back at the end follows again; an upward move while the reader holds it stops following. */
  scrolled(): void {
    const top = this.view.scrollTop;
    const comingBack = top > this.lastTop && (this.returning || this.held) && this.distance() <= NEAR_END_PX;
    this.atEnd = this.distance() <= AT_END_PX;
    if (!this.atEnd) this.hasLeft = true;
    // A key scrolls smoothly, and the first frame of it going up is still within a pixel of the end.
    const isLeaving = !this.hasLeft && this.now() - this.leftAt <= LEAVING_MS;
    if ((this.atEnd && !isLeaving) || comingBack) this.following = true;
    else if (this.held && top < this.lastTop) this.following = false;
    this.lastTop = top;
    this.report();
  }

  /** The reader asked to go up (a wheel or a key): stop following, if there is anything above to go to. */
  readerUp(): void {
    this.returning = false;
    if (this.view.scrollHeight <= this.view.clientHeight) return;
    this.following = false;
    this.leftAt = this.now();
    this.hasLeft = this.distance() > AT_END_PX;
    this.report();
  }

  /** The reader is going down: close to the end is far enough to follow it again. */
  readerDown(): void {
    this.returning = true;
  }

  /** The page went to something the reader asked for: the end is followed only if that is where it still is. */
  jumped(): void {
    this.atEnd = this.distance() <= AT_END_PX;
    this.following = this.atEnd;
    this.report();
  }

  /** A finger or the scrollbar took hold of the transcript: a move up from here on is the reader's. */
  grab(): void {
    this.held = true;
  }

  /** The hold ended. */
  release(): void {
    this.held = false;
  }

  /** Go to the end and follow it again: the jump-to-latest button. */
  follow(): void {
    this.following = true;
    this.toEnd();
    this.report();
  }

  private toEnd(): void {
    this.view.scrollTop = this.view.scrollHeight - this.view.clientHeight;
    this.lastTop = this.view.scrollTop;
    this.atEnd = true;
  }

  private distance(): number {
    return this.view.scrollHeight - this.view.scrollTop - this.view.clientHeight;
  }

  private report(): void {
    const behind = !this.following && this.distance() > BEHIND_PX;
    if (behind === this.behind) return;
    this.behind = behind;
    this.onBehind?.(behind);
  }
}

/** Keys that scroll a page up. */
const UP_KEYS = new Set(['PageUp', 'ArrowUp', 'Home']);

/** Keys that scroll a page down. */
const DOWN_KEYS = new Set(['PageDown', 'ArrowDown', 'End']);

/** How wide, in px, the scrollbar's strip at the scroller's right edge is taken to be. */
const SCROLLBAR_PX = 16;

function isOnScrollbar(scroller: HTMLElement, { clientX, clientY }: PointerEvent): boolean {
  const { right, top, bottom } = scroller.getBoundingClientRect();
  return clientX >= right - SCROLLBAR_PX && clientX <= right && clientY >= top && clientY <= bottom;
}

/** Whether a key went to a field (the composer, a search box) rather than to the page. */
function typedInField(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  return el?.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el?.tagName ?? '');
}

/** A box in the scroller as a wheel finds it on the way up from its target. */
interface WheelBox {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly parentElement: WheelBox | null;
}

/**
 * Marks a part of the scroller that scrolls on its own and keeps its scroll (overscroll-behavior: contain): the
 * approval dock, which sits over the transcript's end on the composer.
 */
const OWN_SCROLL = '[data-own-scroll]';

/**
 * Whether a wheel at `target` is taken inside a part marked OWN_SCROLL, so the transcript does not move: the part has
 * more than it shows (it then keeps the wheel, at its top too), or a box in it on the way up from the target (a
 * preview) is scrolled down and takes the wheel first. A part that fits, with nothing in it scrolled, has nothing to
 * scroll: the wheel goes on to the transcript, and is the reader's.
 */
function wheelStaysInPart(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => WheelBox | null } | null;
  const part = typeof el?.closest === 'function' ? el.closest(OWN_SCROLL) : null;
  if (!part) return false;
  if (part.scrollHeight > part.clientHeight) return true;
  for (let box = target as WheelBox | null; box && box !== part; box = box.parentElement) {
    if (box.scrollTop > 0) return true;
  }
  return false;
}

/**
 * A part of the transcript that has scrolled to something the reader asked for (a map's row, from its pin) sends this
 * at once, before the follower hears of any growth that came with it and pulls the page back to the end.
 */
const READER_JUMP = 'quail-reader-jump';

/** Scrolls `el` into view as the reader's own move: unless the page is still at its end, it stops following it. */
export function showToReader(el: Element): void {
  el.scrollIntoView({ block: 'nearest' });
  readerJumped(el);
}

/**
 * Says that what `el` holds, or is in, was just scrolled for the reader (Find) or grew where they pressed (a code
 * block's Wrap): the end is followed only from there.
 */
export function readerJumped(el: Element): void {
  el.dispatchEvent(new CustomEvent(READER_JUMP, { bubbles: true }));
}

/** What followEnd hands back: the jump-to-latest action and the way to stop. */
export interface FollowHandle {
  follow(): void;
  /**
   * Keeps `el` in sight as the reader's own choice, moving the page no further than that takes. When it shows at the
   * end too, a page that was following the end goes on following it.
   */
  show(el: Element): void;
  stop(): void;
}

/**
 * Follows the end of `scroller` (ChatLayout's root) as `content` (the transcript) and the dock it holds grow, and
 * calls `onBehind` when the reader moves well up from the end or comes back. Every child of the scroller is watched,
 * so the composer growing (a queued message, an approval) keeps the last line above it too. A wheel up stops the
 * following unless the approval dock takes it (wheelStaysInPart).
 */
export function followEnd(
  scroller: HTMLElement,
  content: HTMLElement,
  onBehind?: (behind: boolean) => void,
): FollowHandle {
  const follower = new EndFollower(scroller, onBehind);
  const doc = scroller.ownerDocument;
  const observer = new ResizeObserver(() => follower.resized());
  for (const el of [content, scroller, ...Array.from(scroller.children)]) observer.observe(el);

  const onScroll = () => follower.scrolled();
  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey || wheelStaysInPart(e.target)) return;
    if (e.deltaY < 0) follower.readerUp();
    else if (e.deltaY > 0) follower.readerDown();
  };
  // Tab scrolls to what it moves the focus to, right after the key's listeners. Up from here, that is the reader's move.
  const onTab = () => {
    const from = scroller.scrollTop;
    requestAnimationFrame(() => {
      if (scroller.scrollTop < from) follower.jumped();
    });
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Tab') return onTab();
    const up = UP_KEYS.has(e.key) || (e.key === ' ' && e.shiftKey);
    const onPage = e.target === doc.body || scroller.contains(e.target as Node);
    const down = DOWN_KEYS.has(e.key) || (e.key === ' ' && !e.shiftKey);
    if ((!up && !down) || !onPage || typedInField(e.target)) return;
    if (up) follower.readerUp();
    else follower.readerDown();
  };
  const onTouch = () => follower.grab();
  // A press on the scroller itself, not on anything in it, is on its scrollbar. So is one on its strip: right after a
  // conversation opens, Chromium says that such a press is on what the scroller stands in.
  const onPress = (e: PointerEvent) => {
    if (e.target === scroller || isOnScrollbar(scroller, e)) follower.grab();
  };
  const onLetGo = () => follower.release();
  // A scrollbar let go of sends no pointerup in Chromium: the next move with no button down says the hold is over.
  const onMove = (e: PointerEvent) => {
    if (e.buttons === 0) follower.release();
  };
  const onJump = () => follower.jumped();

  scroller.addEventListener('scroll', onScroll, { passive: true });
  scroller.addEventListener('wheel', onWheel, { passive: true });
  scroller.addEventListener('touchstart', onTouch, { passive: true });
  doc.addEventListener('pointerdown', onPress);
  scroller.addEventListener(READER_JUMP, onJump);
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('touchend', onLetGo);
  doc.addEventListener('touchcancel', onLetGo);
  doc.addEventListener('pointerup', onLetGo);
  doc.addEventListener('pointermove', onMove, { passive: true });
  return {
    follow: () => follower.follow(),
    show: (el) => {
      const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const showsAtEnd = top >= scroller.scrollHeight - scroller.clientHeight;
      if (follower.following && showsAtEnd) follower.follow();
      else showToReader(el);
    },
    stop: () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('touchstart', onTouch);
      doc.removeEventListener('pointerdown', onPress);
      scroller.removeEventListener(READER_JUMP, onJump);
      doc.removeEventListener('keydown', onKey);
      doc.removeEventListener('touchend', onLetGo);
      doc.removeEventListener('touchcancel', onLetGo);
      doc.removeEventListener('pointerup', onLetGo);
      doc.removeEventListener('pointermove', onMove);
    },
  };
}

/**
 * Whether a press on Jump to latest gives the message box the focus: a key's (Enter or Space, a click with no presses
 * counted) or a mouse's. The pill goes inert as the page reaches the end, which would drop the focus it holds to the
 * page; in the box it is where the reader goes next. A finger's or a pen's press (`pointerType`, from the press that
 * started the click) leaves the focus where it was, so a phone does not raise its keyboard over the lines it jumped to.
 */
export function focusAfterJump(press: { detail: number; pointerType: string }): boolean {
  return press.detail === 0 || (press.pointerType !== 'touch' && press.pointerType !== 'pen');
}
