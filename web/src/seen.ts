import type { liveActivity } from './live';
import type { Conversations } from './store';

/** What watchSeen needs from the page; a test passes plain functions. */
export interface SeenPage {
  conversations: Pick<Conversations, 'get' | 'holdsAll' | 'subscribe'>;
  /** The marks in Recent: the engine may have marked the conversation this page shows. */
  live: Pick<ReturnType<typeof liveActivity>, 'view' | 'subscribe'>;
  /**
   * Whether the owner can see the page. A tab behind another, a locked phone, and an app window that is hidden or
   * minimised are not visible; one beside another window is, whichever has the keyboard.
   */
  visible: () => boolean;
  /**
   * Tells the engine that the owner has seen the conversation (sessions.seen), to the end of turn `turnId`: undefined
   * while the next one runs, and when none has ended since the page opened it.
   */
  say: (sessionId: string, turnId?: string) => void;
}

/** What was last said: the conversation, the turn that had ended last in it, and whether it was marked then. */
interface Said {
  id: string;
  turnId?: string;
  marked: boolean;
}

/**
 * Tells the engine when its owner has seen the conversation on screen, so that it is marked in no list: when it opens,
 * when a turn ends in it, and when the page comes back into view. Only a page that holds all of it says so: one that is
 * still behind, or could not open it or get it back, has not drawn the reply.
 */
export function watchSeen(o: SeenPage): {
  /** The conversation on screen, or undefined on any other page. */
  show(sessionId: string | undefined): void;
  /** Call it when the page comes into view or leaves it. */
  check(): void;
} {
  let shown: string | undefined;
  /** Undefined while the conversation is not in view, so that it is said again once it is. */
  let said: Said | undefined;

  const check = () => {
    if (shown === undefined || !o.visible() || !o.conversations.holdsAll(shown)) {
      said = undefined;
      return;
    }
    const before = said?.id === shown ? said : undefined;
    const ended = o.conversations.get(shown)?.ended?.turnId;
    // The next turn's start clears how the last one ended, which is nothing new to see.
    const turnId = ended ?? before?.turnId;
    const marked = o.live.view().get(shown) === 'unseen';
    said = { id: shown, turnId, marked };
    if (before && before.turnId === turnId && (before.marked || !marked)) return;
    o.say(shown, ended);
  };

  o.conversations.subscribe(check);
  o.live.subscribe(check);
  return {
    show(sessionId) {
      shown = sessionId;
      check();
    },
    check,
  };
}
