import { type Route, scrollKey } from './router';

/**
 * One page turning into the next as one movement rather than a cut: the browser's view transition keeps a picture of
 * the old page, the page changes underneath it, and the stylesheet (app.css, "Page morph") cross-fades the two while
 * a composer they share glides from where it was to where it is, so home and a conversation read as one place. Every
 * way to another page goes through here: a first message sent, a link, a menu command, Back and Forward. From one
 * conversation to another it is quicker, since the owner may be flicking through several: one in memory is there at
 * once, and one on its way cross-fades briefly. Without view transitions (an older Safari) or under Reduce Motion the
 * page simply changes.
 */

/** The parts of `document` a morph uses, so a test can hand in its own. */
export interface MorphDocument {
  documentElement: { dataset: Record<string, string | undefined> };
  startViewTransition?: (update: () => Promise<void>) => {
    ready: Promise<unknown>;
    finished: Promise<unknown>;
    skipTransition: () => void;
  };
  defaultView?: { matchMedia?: (query: string) => { matches: boolean } } | null;
}

/**
 * What moves: `composer` glides the one both pages have while the rest cross-fades, `page` cross-fades the whole main
 * area. A composer only one of the pages has must fade with its page, so it is not named then. `conversation`, from one
 * to another, cross-fades the main area quickly, with the composer in its place in both pictures.
 */
export type Morph = 'composer' | 'page' | 'conversation';

/** What a new page needs before it is worth showing: whether it is here, and how to hear that it may have come. */
export interface PageContent {
  here: () => boolean;
  subscribe: (fn: () => void) => () => void;
}

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';

/**
 * The longest the old page is held for the new one's content, in milliseconds. A conversation on this machine is there
 * well within it; past it the wait would feel like a click that did nothing, so the page turns and the content follows.
 * Between conversations that feeling comes sooner. Measured on the author's Mac, a conversation's last frame came about
 * 40 ms after it was asked for, and 60 to 130 ms with the Mac busy, so 100 ms let an empty page flash.
 */
export const HOLD_MS: Record<Morph, number> = { composer: 250, page: 250, conversation: 150 };

/**
 * The longest one picture of the old page stays up while presses on further conversations overtake each other, in
 * milliseconds from the first. Past it the newest shows as it is, empty if its content has still not come, since a
 * window that never changes under steady pressing looks stuck.
 */
export const STEADY_HOLD_MS = 300;

/**
 * One view transition's pages: usually one, and more when presses overtake each other while the old page is still held.
 * Those are drawn behind the same picture. A transition of their own would end the hold, and the conversation they
 * overtook would show, empty, as the page they fade from.
 */
class Turn {
  private undrawn: { update: () => void; drawn: () => void }[] = [];
  /** The newest page's content, which is what the hold waits for. */
  private content?: PageContent;
  /** The browser has its picture of the old page, so a page can be drawn at once. */
  private pictured = false;
  private released = false;
  /** Tells the hold that `content` is another page's now. */
  private overtaken = () => {};
  skip = () => {};

  constructor(private readonly morph: Morph) {}

  /** Whether a page that moves as `morph` can still be drawn behind this turn's picture. */
  takes(morph: Morph): boolean {
    return morph === 'conversation' && this.morph === 'conversation' && !this.released;
  }

  /** Adds a page, which shows in place of those before it. Resolves once it is drawn. */
  add(update: () => void, content?: PageContent): Promise<void> {
    const drawing = new Promise<void>((drawn) => this.undrawn.push({ update, drawn }));
    this.content = content;
    this.overtaken();
    if (this.pictured) this.draw();
    return drawing;
  }

  /** Draws the pages not drawn yet, oldest first. None is dropped: drawing one sends the message home handed it. */
  draw(): void {
    for (let page = this.undrawn.shift(); page; page = this.undrawn.shift()) {
      try {
        page.update();
      } finally {
        page.drawn();
      }
    }
  }

  /** The browser's call once it has its picture: draws the page and resolves when the picture may go. */
  async run(): Promise<void> {
    this.pictured = true;
    this.draw();
    await this.hold();
    this.released = true;
  }

  private async hold(): Promise<void> {
    const until = performance.now() + STEADY_HOLD_MS;
    for (let waitingFor = this.content; waitingFor; ) {
      const overtaken = new Promise<void>((resolve) => {
        this.overtaken = resolve;
      });
      const limit = Math.min(HOLD_MS[this.morph], Math.max(0, until - performance.now()));
      await Promise.race([settled(waitingFor.here, waitingFor.subscribe, limit), overtaken]);
      if (this.content === waitingFor) return;
      waitingFor = this.content;
    }
  }
}

/** Each document's newest transition until it ends: the one whose end clears the mark on the root. */
const newest = new WeakMap<MorphDocument, Turn>();

/**
 * Runs `update`, which must draw the new page before it returns (React's flushSync), inside a view transition. The
 * root carries `data-morph="<morph>"` until the transition ends, which is what gives the page and its composer their
 * transition names, so nothing is named outside one. The browser runs `update` a frame later, once it has its picture
 * of the old page, and shows that picture until the page's `content` (looked for once the page is drawn) is here, or
 * for HOLD_MS. Without a transition `update` runs at once, and so it does for a conversation in memory opened from
 * another: there is nothing to wait for, and even a short fade is felt when flicking through them. One opened while
 * the old page is still held for another is drawn behind the same picture (Turn).
 *
 * Resolves once the page has changed, not once it has stopped moving: until then the old page is still what shows, so
 * whoever left it keeps it as it was (home holds its composer).
 */
export async function morphPage(
  morph: Morph,
  update: () => void,
  content?: PageContent,
  doc: MorphDocument = document,
): Promise<void> {
  const reduced = doc.defaultView?.matchMedia?.(REDUCE_MOTION).matches ?? false;
  if (!doc.startViewTransition || reduced || (morph === 'conversation' && content?.here())) {
    endMorph(doc);
    update();
    return;
  }
  const running = newest.get(doc);
  if (running?.takes(morph)) return running.add(update, content);
  // A page the browser has not drawn yet is drawn now, or it would come after this one and stay.
  running?.draw();
  const root = doc.documentElement.dataset;
  root.morph = morph;
  const turn = new Turn(morph);
  const drawing = turn.add(update, content);
  const transition = doc.startViewTransition(() => turn.run());
  turn.skip = () => transition.skipTransition();
  newest.set(doc, turn);
  // A page change cuts short the one before it, which then ends while this one still needs the names.
  const done = () => {
    if (newest.get(doc) !== turn) return;
    newest.delete(doc);
    delete root.morph;
  };
  // Rejects when the browser skips the transition (a hidden tab, or another page change): the page has still changed.
  transition.ready.catch(() => {});
  transition.finished.then(done, done);
  await drawing;
}

/**
 * Ends the page change still running, for a page that comes without one (a conversation in memory, or Safari's swipe
 * back, which the browser has drawn itself). The browser would go on showing its pictures over the new page, and a
 * page it has not drawn yet would come after the new one and stay, so that is drawn first.
 */
export function endMorph(doc: MorphDocument = document): void {
  const running = newest.get(doc);
  if (!running) return;
  newest.delete(doc);
  delete doc.documentElement.dataset.morph;
  running.draw();
  running.skip();
}

/** The pages with a composer, which stays on screen from one to the other. */
const WITH_COMPOSER = new Set<Route['page']>(['home', 'conversation']);

/**
 * How going from one route to another moves, or undefined when it does not: a search typed into its page's address
 * stays on the page, and a move the browser has already drawn itself (Safari's swipe back) would play twice.
 */
export function pageTurn(from: Route, to: Route, move: { hasUAVisualTransition?: boolean } = {}): Morph | undefined {
  if (move.hasUAVisualTransition || scrollKey(from) === scrollKey(to)) return undefined;
  if (from.page === 'conversation' && to.page === 'conversation') return 'conversation';
  return WITH_COMPOSER.has(from.page) && WITH_COMPOSER.has(to.page) ? 'composer' : 'page';
}

/** Resolves once `here` is true, looked at now and each time `subscribe` tells of a change, or after `limitMs`. */
export function settled(
  here: () => boolean,
  subscribe: (fn: () => void) => () => void,
  limitMs: number,
): Promise<void> {
  if (here()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(limit);
      stop();
      resolve();
    };
    const limit = setTimeout(finish, limitMs);
    const stop = subscribe(() => {
      if (here()) finish();
    });
  });
}
