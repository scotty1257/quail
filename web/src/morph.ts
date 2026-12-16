/**
 * Home turning into the conversation it started, as one movement rather than a cut: the browser's view transition
 * keeps a picture of home, the page changes underneath it, and the stylesheet (app.css, "Page morph") glides the
 * composer from the middle of home to its dock while home fades out and the conversation fades in. Without view
 * transitions (an older Safari) or under Reduce Motion the page simply changes, as it did before.
 */

/** The parts of `document` a morph uses, so a test can hand in its own. */
export interface MorphDocument {
  documentElement: { dataset: Record<string, string | undefined> };
  startViewTransition?: (update: () => void) => { finished: Promise<unknown> };
  defaultView?: { matchMedia?: (query: string) => { matches: boolean } } | null;
}

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';

/**
 * Runs `update`, which must draw the new page before it returns (React's flushSync), inside a view transition named
 * `name`: the root carries `data-morph="<name>"` until the transition ends, which is what gives the composer its
 * transition name, so no other page's composer is ever caught up in one. The browser runs `update` a frame later,
 * once it has its picture of the old page; without a transition it runs at once.
 */
export function morphPage(name: string, update: () => void, doc: MorphDocument = document): void {
  const reduced = doc.defaultView?.matchMedia?.(REDUCE_MOTION).matches ?? false;
  if (!doc.startViewTransition || reduced) {
    update();
    return;
  }
  const root = doc.documentElement.dataset;
  root.morph = name;
  const done = () => {
    if (root.morph === name) delete root.morph;
  };
  try {
    doc.startViewTransition(update).finished.then(done, done);
  } catch {
    // A transition that could not start (one already running in some engines) leaves the plain change.
    done();
    update();
  }
}
