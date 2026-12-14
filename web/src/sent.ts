/**
 * The images this page sent with a message, so the transcript can show them under it. The engine's transcript carries
 * a message's words and not its images, so they are remembered here, in the page's memory alone: a reload, or
 * another tab, shows the message without them.
 *
 * A message is tied to its images by the turn it started, never by its words alone: two messages may say the same
 * thing, and a queued one recalled to the composer never shows. A send the engine started at once is bound to the
 * `turnId` its `turn.submit` reply names, and takes the user message of that turn. Only a send the engine queued
 * behind a running turn, which has no turn yet, is matched by its words, to the first new message that says them.
 */

/** A message sent with images that the transcript has not shown yet. */
export interface Send {
  /** Which send this is, so a reply that comes back later finds it. */
  id: number;
  text: string;
  images: string[];
  /** The turn the engine started for it, from the `turn.submit` reply. Unset until the reply comes. */
  turnId?: string;
  /** The engine queued it behind the running turn: it is matched by its words when it runs. */
  queued?: boolean;
}

export interface SentState {
  /** Sent and not yet seen in the transcript, oldest first. */
  pending: Send[];
  /** The user messages already looked at, so a new send is never matched to an earlier message with the same words. */
  seen: ReadonlySet<string>;
  /** The images under each message, by the message block's id, oldest first. */
  byBlock: Record<string, string[]>;
}

export const EMPTY_SENT: SentState = { pending: [], seen: new Set(), byBlock: {} };

/** A send whose message never shows (the conversation was rewritten) must not hold its images for ever. */
const MAX_PENDING = 16;
/** The most messages whose images are kept for a conversation; older ones show without them. */
export const MAX_KEPT_MESSAGES = 24;
/**
 * The most base64 a conversation keeps, pending sends included: 8 MiB, eight messages with a full frame of images.
 * Past it the oldest messages lose their images first.
 */
export const MAX_KEPT_CHARS = 8 * 1024 * 1024;

/** A block of the transcript, as much of it as matching needs. */
export interface SentBlock {
  id: string;
  kind: string;
  text?: string;
  turnId?: string;
}

const sizeOf = (images: string[]) => images.reduce((sum, image) => sum + image.length, 0);

/** The state within its limits: the oldest messages' images go first, then the oldest pending sends. */
export function trimSent(state: SentState): SentState {
  const kept = Object.entries(state.byBlock);
  let pending = state.pending.slice(-MAX_PENDING);
  let total = sizeOf(kept.flatMap(([, images]) => images)) + sizeOf(pending.flatMap((s) => s.images));
  let drop = Math.max(0, kept.length - MAX_KEPT_MESSAGES);
  for (const [, images] of kept.slice(0, drop)) total -= sizeOf(images);
  while (total > MAX_KEPT_CHARS && drop < kept.length) total -= sizeOf(kept[drop++][1]);
  while (total > MAX_KEPT_CHARS && pending.length) {
    total -= sizeOf(pending[0].images);
    pending = pending.slice(1);
  }
  if (!drop && pending.length === state.pending.length) return state;
  return { ...state, pending, byBlock: Object.fromEntries(kept.slice(drop)) };
}

/** Notes a message about to be sent, before the request, so its images are known when the message shows. */
export function rememberSend(state: SentState, send: Send): SentState {
  return trimSent({ ...state, pending: [...state.pending, send] });
}

/**
 * What the engine answered a send with: `turnId` for a message it started at once, `queued` for one waiting behind
 * the running turn. A reply with neither is taken for queued, so its images still find their message by its words.
 */
export function answerSend(state: SentState, id: number, reply: Record<string, unknown>): SentState {
  const bound: Partial<Send> = typeof reply.turnId === 'string' ? { turnId: reply.turnId } : { queued: true };
  return { ...state, pending: state.pending.map((s) => (s.id === id ? { ...s, ...bound } : s)) };
}

/** Drops a send that failed: its images are back in the composer, and must not land on a later message. */
export function forgetSend(state: SentState, id: number): SentState {
  return { ...state, pending: state.pending.filter((s) => s.id !== id) };
}

/**
 * Drops the queued send the engine handed back to the composer (`queue.recall`, the newest queued message): it will
 * not show, and its images are in the box again. The newest queued send with the same words and images is the one.
 */
export function recallSend(state: SentState, text: string, images: string[]): SentState {
  const same = (s: Send) => s.queued && s.text === text && s.images.join('\n') === images.join('\n');
  const index = state.pending.findLastIndex(same);
  return index < 0 ? state : { ...state, pending: state.pending.toSpliced(index, 1) };
}

/**
 * The transcript was rebuilt from the saved conversation (`transcript.reset`), which has no images: the messages and
 * what was looked at go. Only a send still waiting for its reply stays, since the reply binds it to its own turn. A
 * queued one goes, and its message shows without images: it is matched by its words, and every message in the
 * rebuilt transcript is new to the page, so an earlier message with the same words would take its images.
 */
export function resetSent(state: SentState): SentState {
  return { pending: state.pending.filter((s) => s.turnId === undefined && !s.queued), seen: new Set(), byBlock: {} };
}

/**
 * Looks at the transcript's blocks: a user message not seen before takes the send bound to its turn, or else the
 * oldest queued send with its words. While a send waits for its reply, a message no send claims is looked at again
 * on the next call, since it may be that send's. Returns the same state when nothing changed, so a render can call
 * it every time.
 */
export function settleSent(state: SentState, blocks: readonly SentBlock[]): SentState {
  const fresh = blocks.filter((b) => b.kind === 'user' && !state.seen.has(b.id));
  if (!fresh.length) return state;
  let pending = state.pending;
  const byBlock = { ...state.byBlock };
  const seen = new Set(state.seen);
  for (const block of fresh) {
    const send =
      pending.find((s) => s.turnId !== undefined && s.turnId === block.turnId) ??
      pending.find((s) => s.queued && s.text === block.text);
    if (send) {
      byBlock[block.id] = send.images;
      pending = pending.filter((s) => s !== send);
    } else if (pending.some((s) => s.turnId === undefined && !s.queued)) {
      continue;
    }
    seen.add(block.id);
  }
  if (seen.size === state.seen.size) return state;
  return trimSent({ pending, seen, byBlock });
}

const sessions = new Map<string, SentState>();
/** One Map per state, so a render that changed nothing hands the transcript the same one. */
const maps = new WeakMap<SentState, ReadonlyMap<string, string[]>>();
let sends = 0;

function update(sessionId: string, change: (state: SentState) => SentState): void {
  sessions.set(sessionId, change(sessions.get(sessionId) ?? EMPTY_SENT));
}

/** What the composer tells about a send it remembered: how the engine answered, or that it failed. */
export interface SentHandle {
  answered: (reply: Record<string, unknown>) => void;
  failed: () => void;
}

/**
 * Remembers the images of a message this page is sending to a conversation. Call it before the request, so the
 * images are known when the message shows, and tell the handle what the request came to.
 */
export function rememberSent(sessionId: string, text: string, images: string[]): SentHandle {
  sends += 1;
  const id = sends;
  update(sessionId, (state) => rememberSend(state, { id, text, images }));
  return {
    answered: (reply) => update(sessionId, (state) => answerSend(state, id, reply)),
    failed: () => update(sessionId, (state) => forgetSend(state, id)),
  };
}

/** A queued message came back to the composer: its images are no longer on their way to a message. */
export function recalledSent(sessionId: string, text: string, images: string[]): void {
  update(sessionId, (state) => recallSend(state, text, images));
}

/** A conversation's transcript was rebuilt: the images remembered under its messages go. */
export function resetSentImages(sessionId: string): void {
  if (sessions.has(sessionId)) update(sessionId, resetSent);
}

/** A conversation closed: everything remembered for it goes. */
export function forgetSentImages(sessionId: string): void {
  sessions.delete(sessionId);
}

/** The images to draw under each user message of a conversation, by block id. */
export function sentImages(sessionId: string, blocks: readonly SentBlock[]): ReadonlyMap<string, string[]> {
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
