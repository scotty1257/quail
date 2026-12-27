import type { liveActivity } from './live';
import type { Conversations } from './store';

/** What watchSeen needs from the page; a test passes plain functions. */
export interface SeenPage {
  conversations: Pick<Conversations, 'get' | 'holdsAll' | 'stopped' | 'subscribe'>;
  /** The marks in Recent: the engine may have marked the conversation this page shows. */
  live: Pick<ReturnType<typeof liveActivity>, 'view' | 'subscribe'>;
  /**
   * Whether the owner can see the page. A tab behind another, a locked phone, and an app window that is hidden or
   * minimised are not visible; one beside another window is, whichever has the keyboard.
   */
  visible: () => boolean;
  /** Tells the engine that the owner has seen the conversation (sessions.seen). */
  say: (sessionId: string) => void;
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
 * still behind has not drawn the reply. One that can't be opened says so too, as the page then says why, and nothing
 * else would ever take its mark away.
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

  const inView = (id: string) =>
    o.visible() && (o.conversations.holdsAll(id) || o.conversations.stopped(id) !== undefined);

  const check = () => {
    if (shown === undefined || !inView(shown)) {
      said = undefined;
      return;
    }
    const before = said?.id === shown ? said : undefined;
    // The next turn's start clears how the last one ended, which is nothing new to see.
    const turnId = o.conversations.get(shown)?.ended?.turnId ?? before?.turnId;
    const marked = o.live.view().get(shown) === 'unseen';
    said = { id: shown, turnId, marked };
    if (before && before.turnId === turnId && (before.marked || !marked)) return;
    o.say(shown);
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
