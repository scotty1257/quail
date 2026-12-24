/**
 * Escape stops a running turn, as it does in the terminal, when nothing nearer the owner has a use for the key. Kept
 * out of React so a test can drive it.
 */

/**
 * Anything over the page, or in it, that has an Escape of its own when the key is pressed inside it. A part of the
 * page with one that is none of these roles says so with `data-keeps-escape`, as the Find bar does.
 */
const OWN_ESCAPE = 'dialog, [role="dialog"], [role="menu"], [data-keeps-escape], .terminal-pane';

/** The Stop button while its tooltip, which names this key, shows. */
const STOP_POINTED_AT = '.astryx-chat-send-button:is(:hover, :focus)';

/** Something open over the page other than a tooltip. */
const OPEN_LAYER = 'dialog[open], [popover]:popover-open:not([role="tooltip"])';

/** A message whose Copy button a click lit, which Escape puts out (Transcript.tsx). */
const MARKED_MESSAGE = '[data-message][data-marked]';

/** What of an element the rules read; every part is optional, as a key's target may be the document. */
type KeyTarget = {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
} | null;

/** What the page has going that Escape is for. */
export interface PageUses {
  /** Quail is reading an answer aloud, in Talk or outside it: the key makes it quiet. */
  speaking: boolean;
  /** A message is being edited and not on its way yet: the key leaves the edit. */
  editing: boolean;
  /** A command asks something: the key cancels it. */
  prompt: boolean;
  /** Mockups are being compared over the conversation. */
  comparing: boolean;
}

/** Whether the page itself has a use for Escape, so it does not stop the turn. */
export function pageTakesEscape(uses: PageUses): boolean {
  return uses.speaking || uses.editing || uses.prompt || uses.comparing;
}

/** Whether the key was pressed in a field other than the message box, or in something that takes Escape itself. */
function pressedElsewhere(target: KeyTarget): boolean {
  if (target?.closest?.('.composer-text') != null) return false;
  if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '')) return true;
  return typeof target?.closest === 'function' && target.closest(OWN_ESCAPE) != null;
}

/** Whether a menu, a popover or a dialog is open over the page; a tooltip is none of them. */
export function layerOpen(doc: Pick<Document, 'querySelector'>): boolean {
  try {
    return doc.querySelector(OPEN_LAYER) != null;
  } catch {
    // A browser that can't read :popover-open has no popovers.
    return false;
  }
}

/** Whether Stop's own tooltip is all an Escape would close: the tooltip that names the key must not swallow it. */
function onlyStopsTooltip(doc: Pick<Document, 'querySelector'>): boolean {
  try {
    return doc.querySelector(STOP_POINTED_AT) != null && !layerOpen(doc) && doc.querySelector(MARKED_MESSAGE) == null;
  } catch {
    return false;
  }
}

/** Whether the key belongs to an input method composing a word; some say so by the key code 229 alone. */
function composing(key: KeyboardEvent): boolean {
  return key.isComposing || key.keyCode === 229;
}

/**
 * Calls `stop` for an Escape that nothing else claims. `claimed` says whether the page has a use for it (a menu in the
 * composer, a recording, speech, an edit, a waiting approval). It is asked on the key's way down, before any of those
 * hears it: asked after, the menu that Escape has just closed would look like no menu. On the way up, a key that
 * something claimed with preventDefault (Astryx's layers, the Delete question) is left alone.
 *
 * One claim is overridden: Stop's own tooltip's. Astryx closes a tooltip from a listener on the document, after
 * everything on the page has heard the key, so a claim already made at the body is someone else's and stands.
 * Returns what stops the watching.
 */
export function watchEscape(o: {
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  doc: Pick<Document, 'querySelector'> & { body: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> };
  claimed: () => boolean;
  stop: () => void;
}): () => void {
  let free = false;
  let overTooltip = false;
  const onDown = (e: Event) => {
    const key = e as KeyboardEvent;
    if (key.key !== 'Escape') return;
    free = !composing(key) && !key.repeat && !pressedElsewhere(key.target as KeyTarget) && !o.claimed();
    overTooltip = free && onlyStopsTooltip(o.doc);
  };
  const onBody = (e: Event) => {
    if (e.defaultPrevented) overTooltip = false;
  };
  const onUp = (e: Event) => {
    if ((e as KeyboardEvent).key !== 'Escape' || !free) return;
    free = false;
    if (e.defaultPrevented && !overTooltip) return;
    e.preventDefault();
    o.stop();
  };
  const capture = { capture: true };
  o.target.addEventListener('keydown', onDown, capture);
  o.doc.body.addEventListener('keydown', onBody);
  o.target.addEventListener('keydown', onUp);
  return () => {
    o.target.removeEventListener('keydown', onDown, capture);
    o.doc.body.removeEventListener('keydown', onBody);
    o.target.removeEventListener('keydown', onUp);
  };
}
