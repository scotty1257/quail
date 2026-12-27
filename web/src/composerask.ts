/**
 * What the desktop app's global shortcuts ask of the message box: take the keyboard (Control+Option+Space), or start
 * or stop dictation as the mic button does (Control+Option+D). The command reaches the page (DesktopCommand) before
 * the box may exist: a new window still connecting, a conversation still loading, or a page with no box on its way
 * home. So an ask with no box to hear it is kept for the next one that mounts, for a few seconds.
 *
 * The menu's Stop asks too: the page sends the engine its interrupt, but only the box knows of a message that still
 * waits for its pictures. That ask is never kept, since a box that isn't there has no such message.
 *
 * And the action search (⌘P) asks for the command that was picked, because the message box's controller is what sends
 * one. That is never kept either: the next box may be another conversation's, and the command must not run there. Nor
 * are the words of an answer to quote (quote.ts), which were for this conversation's message.
 */

/** What a shortcut or the menu asks of the message box. */
export type MenuAsk = 'focus' | 'dictate' | 'stopSending';

/** Anything the message box is asked: also the command picked in the action search, which it sends, and a quote. */
export type ComposerAsk = MenuAsk | { run: string } | { quote: string };

/** The asks that wait for a box when there is none. */
const KEPT = new Set<ComposerAsk>(['focus', 'dictate']);

/**
 * How long an ask waits for a box. A new window's page loads and connects in well under this; an ask older than it
 * was for a moment that has passed, and starting the mic then would surprise.
 */
export const ASK_KEPT_MS = 10_000;

/**
 * What the box does for an ask: focus itself, focus and toggle dictation, or focus and wait for voice. Dictation
 * waits while the engine hasn't said it offers voice (its ready frame comes after the page listens); while home holds
 * the box to open a conversation the mic is off, so the ask only focuses. Stop and a command to run leave the keyboard
 * where it is, and a quote takes it only once the box has taken the words.
 */
export function composerAskStep(
  ask: ComposerAsk,
  o: { voice: boolean; held: boolean },
): 'focus' | 'dictate' | 'wait' | 'stopSending' | { run: string } | { quote: string } {
  if (ask === 'stopSending' || typeof ask === 'object') return ask;
  if (ask === 'focus' || o.held) return 'focus';
  return o.voice ? 'dictate' : 'wait';
}

/**
 * Asks on their way to the page's message box. One box listens at a time (a page has one composer); the listener
 * returns false for an ask it could not finish yet, which is kept for its next listen.
 */
export class ComposerAsks {
  private kept: { ask: ComposerAsk; at: number } | undefined;
  private listener: ((ask: ComposerAsk) => boolean) | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** Hands the ask to the listening box, or keeps it for the next one if it may wait. Returns whether a box took it. */
  ask(ask: ComposerAsk): boolean {
    if (this.listener?.(ask)) {
      this.kept = undefined;
      return true;
    }
    if (KEPT.has(ask)) this.kept = { ask, at: this.now() };
    return false;
  }

  /** Listens for asks, taking a fresh kept one at once; the returned function stops listening. */
  listen(fn: (ask: ComposerAsk) => boolean): () => void {
    this.listener = fn;
    const kept = this.kept;
    this.kept = undefined;
    if (kept && this.now() - kept.at <= ASK_KEPT_MS && !fn(kept.ask)) this.kept = kept;
    return () => {
      if (this.listener === fn) this.listener = undefined;
    };
  }
}

/** The page's asks: main.tsx hands the shortcuts' commands here, the action search its own, and the Composer listens. */
export const composerAsks = new ComposerAsks();
