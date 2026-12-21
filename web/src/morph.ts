import { type Route, scrollKey } from './router';

/**
 * One page turning into the next as one movement rather than a cut: the browser's view transition keeps a picture of
 * the old page, the page changes underneath it, and the stylesheet (app.css, "Page morph") cross-fades the two while
 * a composer they share glides from where it was to where it is, so home and a conversation read as one place. Every
 * way to another page goes through here: a first message sent, a link, a menu command, Back and Forward. Without view
 * transitions (an older Safari) or under Reduce Motion the page simply changes.
 */

/** The parts of `document` a morph uses, so a test can hand in its own. */
export interface MorphDocument {
  documentElement: { dataset: Record<string, string | undefined> };
  startViewTransition?: (update: () => Promise<void>) => { ready: Promise<unknown>; finished: Promise<unknown> };
  defaultView?: { matchMedia?: (query: string) => { matches: boolean } } | null;
}

/**
 * What moves: `composer` glides the one both pages have while the rest cross-fades, `page` cross-fades the whole main
 * area. A composer only one of the pages has must fade with its page, so it is not named then.
 */
export type Morph = 'composer' | 'page';

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';

/**
 * The longest the old page is held for the new one's content. A conversation on this machine is there well within it;
 * past it the wait would feel like a click that did nothing, so the page turns and the content follows.
 */
export const HOLD_MS = 250;

/** Each document's newest transition: the one whose end clears the mark on the root. */
const newest = new WeakMap<MorphDocument, number>();

/**
 * Runs `update`, which must draw the new page before it returns (React's flushSync), inside a view transition. The
 * root carries `data-morph="<morph>"` until the transition ends, which is what gives the page and its composer their transition
 * names, so nothing is named outside one. The browser runs `update` a frame later, once it has its picture of the old
 * page, and shows that picture until `ready` (asked once the page is drawn) resolves; without a transition `update`
 * runs at once.
 *
 * Resolves once the page has changed, not once it has stopped moving: until then the old page is still what shows, so
 * whoever left it keeps it as it was (home holds its composer).
 */
export async function morphPage(
  morph: Morph,
  update: () => void,
  ready?: () => Promise<void>,
  doc: MorphDocument = document,
): Promise<void> {
  const reduced = doc.defaultView?.matchMedia?.(REDUCE_MOTION).matches ?? false;
  if (!doc.startViewTransition || reduced) {
    update();
    return;
  }
  const root = doc.documentElement.dataset;
  const turn = (newest.get(doc) ?? 0) + 1;
  newest.set(doc, turn);
  root.morph = morph;
  // A page change cuts short the one before it, which then ends while this one still needs the names.
  const done = () => {
    if (newest.get(doc) === turn) delete root.morph;
  };
  let changed = () => {};
  const change = new Promise<void>((resolve) => {
    changed = resolve;
  });
  const transition = doc.startViewTransition(async () => {
    try {
      update();
    } finally {
      changed();
    }
    await ready?.();
  });
  // Rejects when the browser skips the transition (a hidden tab, or another page change): the page has still changed.
  transition.ready.catch(() => {});
  transition.finished.then(done, done);
  await change;
}

/** The pages with a composer, which stays on screen from one to the other. */
const WITH_COMPOSER = new Set<Route['page']>(['home', 'conversation']);

/**
 * How going from one route to another moves, or undefined when it does not: a search typed into its page's address
 * stays on the page, and a move the browser has already drawn itself (Safari's swipe back) would play twice.
 */
export function pageTurn(from: Route, to: Route, move: { hasUAVisualTransition?: boolean } = {}): Morph | undefined {
  if (move.hasUAVisualTransition || scrollKey(from) === scrollKey(to)) return undefined;
  return WITH_COMPOSER.has(from.page) && WITH_COMPOSER.has(to.page) ? 'composer' : 'page';
}

/** Resolves once `here` is true, looked at now and each time `subscribe` tells of a change, or after `limitMs`. */
export function settled(
  here: () => boolean,
  subscribe: (fn: () => void) => () => void,
  limitMs = HOLD_MS,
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
