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

  constructor(
    private readonly view: FollowView,
    private readonly onBehind?: (behind: boolean) => void,
  ) {
    this.lastTop = view.scrollTop;
  }

  /** The content or the scroller changed size: keep the end in view while following. */
  resized(): void {
    if (this.following) this.toEnd();
    this.report();
  }

  /** The scroller moved. Back at the end follows again; an upward move while the reader holds it stops following. */
  scrolled(): void {
    const top = this.view.scrollTop;
    if (this.distance() <= AT_END_PX) this.following = true;
    else if (this.held && top < this.lastTop) this.following = false;
    this.lastTop = top;
    this.report();
  }

  /** The reader asked to go up (a wheel or a key): stop following, if there is anything above to go to. */
  readerUp(): void {
    if (this.view.scrollHeight <= this.view.clientHeight) return;
    this.following = false;
    this.report();
  }

  /** The page went to something the reader asked for: the end is followed only if that is where it still is. */
  jumped(): void {
    this.following = this.distance() <= AT_END_PX;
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
  el.dispatchEvent(new CustomEvent(READER_JUMP, { bubbles: true }));
}

/** What followEnd hands back: the jump-to-latest action and the way to stop. */
export interface FollowHandle {
  follow(): void;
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
    if (e.deltaY < 0 && !e.ctrlKey && !wheelStaysInPart(e.target)) follower.readerUp();
  };
  const onKey = (e: KeyboardEvent) => {
    const up = UP_KEYS.has(e.key) || (e.key === ' ' && e.shiftKey);
    const onPage = e.target === doc.body || scroller.contains(e.target as Node);
    if (up && onPage && !typedInField(e.target)) follower.readerUp();
  };
  const onTouch = () => follower.grab();
  // A press on the scroller itself, not on anything in it, is on its scrollbar.
  const onPress = (e: PointerEvent) => {
    if (e.target === scroller) follower.grab();
  };
  const onLetGo = () => follower.release();
  const onJump = () => follower.jumped();

  scroller.addEventListener('scroll', onScroll, { passive: true });
  scroller.addEventListener('wheel', onWheel, { passive: true });
  scroller.addEventListener('touchstart', onTouch, { passive: true });
  scroller.addEventListener('pointerdown', onPress);
  scroller.addEventListener(READER_JUMP, onJump);
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('touchend', onLetGo);
  doc.addEventListener('touchcancel', onLetGo);
  doc.addEventListener('pointerup', onLetGo);
  return {
    follow: () => follower.follow(),
    stop: () => {
      observer.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('touchstart', onTouch);
      scroller.removeEventListener('pointerdown', onPress);
      scroller.removeEventListener(READER_JUMP, onJump);
      doc.removeEventListener('keydown', onKey);
      doc.removeEventListener('touchend', onLetGo);
      doc.removeEventListener('touchcancel', onLetGo);
      doc.removeEventListener('pointerup', onLetGo);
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
