/**
 * The images this page sent with a message, so the transcript can show them under it. The engine's transcript carries
 * a message's words and not its images, so they are remembered here, in the page's memory alone: a reload, or
 * another tab, shows the message without them.
 */

/** A message sent with images that the transcript has not shown yet. */
export interface Send {
  text: string;
  images: string[];
}

export interface SentState {
  /** Sent and not yet seen in the transcript, oldest first. */
  pending: Send[];
  /** The user messages already looked at, so a new send is never matched to an earlier message with the same words. */
  seen: ReadonlySet<string>;
  /** The images under each message, by the message block's id. */
  byBlock: Record<string, string[]>;
}

export const EMPTY_SENT: SentState = { pending: [], seen: new Set(), byBlock: {} };

/** A send whose message never shows (the conversation was rewritten) must not hold its images for ever. */
const MAX_PENDING = 16;

/** Notes a message about to be sent. The `send` returned is what `forgetSend` takes if the send fails. */
export function rememberSend(state: SentState, send: Send): { state: SentState; send: Send } {
  return { state: { ...state, pending: [...state.pending, send].slice(-MAX_PENDING) }, send };
}

/** Drops a send that failed: its images are back in the composer, and must not land on a later message. */
export function forgetSend(state: SentState, send: Send): SentState {
  return { ...state, pending: state.pending.filter((s) => s !== send) };
}

/**
 * Looks at the transcript's blocks: each user message not seen before takes the oldest pending send with its words.
 * Returns the same state when nothing changed, so a render can call it every time.
 */
export function settleSent(
  state: SentState,
  blocks: readonly { id: string; kind: string; text?: string }[],
): SentState {
  const fresh = blocks.filter((b) => b.kind === 'user' && !state.seen.has(b.id));
  if (!fresh.length) return state;
  let pending = state.pending;
  const byBlock = { ...state.byBlock };
  for (const block of fresh) {
    const send = pending.find((s) => s.text === block.text);
    if (!send) continue;
    byBlock[block.id] = send.images;
    pending = pending.filter((s) => s !== send);
  }
  return { pending, seen: new Set([...state.seen, ...fresh.map((b) => b.id)]), byBlock };
}

const sessions = new Map<string, SentState>();
/** One Map per state, so a render that changed nothing hands the transcript the same one. */
const maps = new WeakMap<SentState, ReadonlyMap<string, string[]>>();

/**
 * Remembers the images of a message this page is sending to a conversation. Call it before the request, so the
 * images are known when the message shows; the function returned forgets them again if the request fails.
 */
export function rememberSent(sessionId: string, text: string, images: string[]): () => void {
  const { state, send } = rememberSend(sessions.get(sessionId) ?? EMPTY_SENT, { text, images });
  sessions.set(sessionId, state);
  return () => sessions.set(sessionId, forgetSend(sessions.get(sessionId) ?? EMPTY_SENT, send));
}

/** The images to draw under each user message of a conversation, by block id. */
export function sentImages(
  sessionId: string,
  blocks: readonly { id: string; kind: string; text?: string }[],
): ReadonlyMap<string, string[]> {
  const before = sessions.get(sessionId) ?? EMPTY_SENT;
  const state = settleSent(before, blocks);
  if (state !== before) sessions.set(sessionId, state);
  let map = maps.get(state);
  if (!map) {
    map = new Map(Object.entries(state.byBlock));
    maps.set(state, map);
  }
  return map;
}
