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

/** A transition that has not ended: `change` draws its page if the browser has not yet, `skip` ends it now. */
interface Running {
  change: () => void;
  skip: () => void;
}

/** Each document's newest transition: the one whose end clears the mark on the root. */
const newest = new WeakMap<MorphDocument, Running>();

/**
 * Runs `update`, which must draw the new page before it returns (React's flushSync), inside a view transition. The
 * root carries `data-morph="<morph>"` until the transition ends, which is what gives the page and its composer their
 * transition names, so nothing is named outside one. The browser runs `update` a frame later, once it has its picture
 * of the old page, and shows that picture until the page's `content` (looked for once the page is drawn) is here, or
 * for HOLD_MS. Without a transition `update` runs at once, and so it does for a conversation in memory opened from
 * another: there is nothing to wait for, and even a short fade is felt when flicking through them.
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
  // A page the browser has not drawn yet is drawn now, or it would come after this one and stay. It is not dropped,
  // since drawing a conversation is what sends the first message home handed it.
  newest.get(doc)?.change();
  const reduced = doc.defaultView?.matchMedia?.(REDUCE_MOTION).matches ?? false;
  if (!doc.startViewTransition || reduced || (morph === 'conversation' && content?.here())) {
    endRunning(doc);
    update();
    return;
  }
  const root = doc.documentElement.dataset;
  root.morph = morph;
  let changed = () => {};
  const changing = new Promise<void>((resolve) => {
    changed = resolve;
  });
  let drawn = false;
  const change = () => {
    if (drawn) return;
    drawn = true;
    try {
      update();
    } finally {
      changed();
    }
  };
  const transition = doc.startViewTransition(async () => {
    change();
    if (content) await settled(content.here, content.subscribe, HOLD_MS[morph]);
  });
  const running: Running = { change, skip: () => transition.skipTransition() };
  newest.set(doc, running);
  // A page change cuts short the one before it, which then ends while this one still needs the names.
  const done = () => {
    if (newest.get(doc) !== running) return;
    newest.delete(doc);
    delete root.morph;
  };
  // Rejects when the browser skips the transition (a hidden tab, or another page change): the page has still changed.
  transition.ready.catch(() => {});
  transition.finished.then(done, done);
  await changing;
}

/**
 * Ends the transition still running, for a page that changes without one: the browser would go on showing its pictures
 * over the new page.
 */
function endRunning(doc: MorphDocument): void {
  const running = newest.get(doc);
  if (!running) return;
  newest.delete(doc);
  delete doc.documentElement.dataset.morph;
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
