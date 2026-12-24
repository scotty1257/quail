import { isReplayedTurn } from '../../src/interaction/blocks';

/**
 * The images this page sent with a message, so the transcript can show them under it at once, without reading them back.
 * They are remembered here, in the page's memory alone. The engine names a message's images as its turn starts and in a
 * replay (`images` on its block), and the page reads them from there for a message it remembers none for: one another
 * device sent, or its own after a reload.
 *
 * A message is tied to its images by the turn it started, never by its words alone: two messages may say the same
 * thing, and a queued one recalled to the composer never shows. A send the engine started at once is bound to the
 * `turnId` its `turn.submit` reply names, and takes the user message of that turn. Only a send the engine queued
 * behind a running turn, which has no turn yet, is matched by its words, to the first new message that says them. A
 * queued command's message is matched by the line it was typed as.
 *
 * Every Edit, Retry and Delete, /compact and a reconnect that finds the conversation rebuilt reset the transcript: the
 * engine replays what is left as new blocks. Over a reset the page heard in order (a `transcript.reset` frame), the
 * images of a message whose number is known are carried and given back to the replayed message with the same number
 * and the same words; the first message after the replay ends it, and what was not given back goes. A message the
 * revise sent again (an edit, a retry) keeps the images the engine resends with it, which the page knows when it sent
 * them itself (expectResend). Over a reset the page did not hear (an attach that finds frames missed, a restarted
 * server), number and words prove nothing: another device may have deleted a message and sent its words again. Every
 * image goes, and the messages show the ones the engine names.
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
  /** The connection dropped before its reply, which comes later from the engine that answered it (cutSent). */
  cut?: true;
}

/** A message's images carried over a reset, waiting for the replay to draw the message again. */
export interface Carried {
  /** The message's number, which the replay keeps for every message before the cut. */
  turn: number;
  /** Its words: a replayed message with the number and other words is another message (an edit made elsewhere). */
  text: string;
  images: string[];
}

/**
 * An edit or a retry this page asked for: the engine sends the message again with the images it was first sent with.
 * The engine resets the transcript, starts the message, then answers, all on this page's socket in that order. So the
 * message sent again is the first one the engine starts after the one reset heard since the request, and only once the
 * answer is ok: a reset another device made (a delete before the request lands) looks the same until then.
 */
export interface Resend {
  /** Which request this is, so the answer finds its own. */
  id: number;
  /** The words the message is sent again with. */
  text: string;
  images: string[];
  /** The reset the revise makes has been heard. A second one means something else changed the conversation. */
  reset: boolean;
  /** The engine answered ok after that reset: the first message it started since is the one sent again. */
  answered: boolean;
}

export interface SentState {
  /** Sent and not yet seen in the transcript, oldest first. */
  pending: Send[];
  /** The user messages already looked at, so a new send is never matched to an earlier message with the same words. */
  seen: ReadonlySet<string>;
  /** The images under each message, by the message block's id, oldest first. */
  byBlock: Record<string, string[]>;
  /** What each message in `byBlock` said and, once its turn has ended, its number: what a reset carries it by. */
  said: Record<string, { text: string; turn?: number }>;
  /** Images from before the last reset, for the messages the replay has not drawn again yet. */
  carried: Carried[];
  resend?: Resend;
}

export const EMPTY_SENT: SentState = { pending: [], seen: new Set(), byBlock: {}, said: {}, carried: [] };

/** A send whose message never shows (the conversation was rewritten) must not hold its images for ever. */
const MAX_PENDING = 16;
/** The most messages whose images are kept for a conversation; an older one's are read from the engine. */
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
  /** The slash command that started the turn, as it was typed. */
  line?: string;
  turnId?: string;
  /** The owner's message's number, once its turn has ended. */
  turn?: number;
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
  const byBlock = Object.fromEntries(kept.slice(drop));
  const said = Object.fromEntries(Object.entries(state.said).filter(([id]) => id in byBlock));
  return { ...state, pending, byBlock, said };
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

/** The connection dropped: what became of the sends still waiting for a reply is learned on a later one. */
export function cutSent(state: SentState): SentState {
  return { ...state, pending: state.pending.map((s) => (s.turnId === undefined ? { ...s, cut: true } : s)) };
}

/** Drops a send that failed: its images are back in the composer, and must not land on a later message. */
export function forgetSend(state: SentState, id: number): SentState {
  return { ...state, pending: state.pending.filter((s) => s.id !== id) };
}

/**
 * Drops the queued send the engine handed back (`queue.recall`: the newest queued message, or one the owner pressed to
 * edit or remove): it will not show, and its images are in the box again or gone with it. The newest queued send with
 * the same words and images is the one.
 */
export function recallSend(state: SentState, text: string, images: string[]): SentState {
  const same = (s: Send) => !s.turnId && s.text === text && s.images.join('\n') === images.join('\n');
  const index = state.pending.findLastIndex(same);
  return index < 0 ? state : { ...state, pending: state.pending.toSpliced(index, 1) };
}

/**
 * An edit or a retry of message `turn` is about to be asked for: the engine will send it again, with `text` (a
 * retry's own words when none is given) and the images it was first sent with. When this page knows those images
 * (it sent them), the message sent again shows them; otherwise it shows the ones the engine names.
 */
export function expectResend(state: SentState, ask: { id: number; turn: number; text?: string }): SentState {
  const id = Object.keys(state.byBlock).findLast((block) => state.said[block]?.turn === ask.turn);
  if (id === undefined) return state;
  const text = (ask.text ?? state.said[id].text).trim();
  return { ...state, resend: { id: ask.id, text, images: state.byBlock[id], reset: false, answered: false } };
}

/** The engine refused the edit or retry: nothing is sent again, so its images wait for no message. */
export function forgetResend(state: SentState, id: number): SentState {
  return state.resend?.id === id ? { ...state, resend: undefined } : state;
}

/**
 * The engine answered the edit or retry ok. Its reset came before its answer, so one must have been heard since the
 * request; without it the page cannot tell which message is the one sent again, and its images go.
 */
export function answerResend(state: SentState, id: number): SentState {
  const { resend } = state;
  if (resend?.id !== id) return state;
  if (!resend.reset) return { ...state, resend: undefined };
  return { ...state, resend: { ...resend, answered: true } };
}

/**
 * How the page learned that the transcript was rebuilt: a `transcript.reset` frame it heard in order on its socket
 * (`heard`), or an attach reply that says the frames it missed are gone (`missed`: the socket was away, or the server
 * restarted and reopened the conversation).
 */
export type ResetCause = 'heard' | 'missed';

/**
 * The transcript was rebuilt from the saved conversation: the blocks and what was looked at go.
 * Over a reset the page heard, the images of each message whose number is known are carried, for the replay to give
 * back (settleSent); images carried over an earlier reset and not given back yet go. Over a reset that followed
 * frames the page missed, nothing is carried: a replayed message with an old number and words may be another
 * device's, sent after it deleted this page's (and an edit or retry this page asked for goes too). A send still
 * waiting for its reply stays, since the reply binds it to its own turn. One the connection dropped under goes over
 * missed frames: its reply names a turn of the engine that took it, and a reopened one counts its turns from t1 again,
 * so another message would take its images. A queued one goes, and its message shows
 * the images the engine names: the page matches it by its words, and every message in the rebuilt transcript is new to
 * it, so an earlier message with the same words would take its images. An edit or retry this page asked for waits for one reset
 * heard before its answer (Resend); a second means something else changed the conversation, and its images go.
 */
export function resetSent(state: SentState, cause: ResetCause = 'heard'): SentState {
  const carried = Object.entries(state.byBlock).flatMap(([id, images]): Carried[] => {
    const said = state.said[id];
    return cause === 'missed' || said?.turn === undefined ? [] : [{ turn: said.turn, text: said.text, images }];
  });
  const resend =
    cause === 'heard' && state.resend && !state.resend.reset ? { ...state.resend, reset: true } : undefined;
  return {
    pending: state.pending.filter((s) => s.turnId === undefined && !s.queued && !(s.cut && cause === 'missed')),
    seen: new Set(),
    byBlock: {},
    said: {},
    carried,
    ...(resend ? { resend } : {}),
  };
}

/** The said entries with the numbers the blocks now show for messages whose turn has ended since they were bound. */
function numberedSaid(said: SentState['said'], blocks: readonly SentBlock[]): SentState['said'] {
  let next = said;
  for (const block of blocks) {
    const known = said[block.id];
    if (!known || known.turn !== undefined || block.turn === undefined) continue;
    if (next === said) next = { ...said };
    next[block.id] = { ...known, turn: block.turn };
  }
  return next;
}

/**
 * Looks at the transcript's blocks: a user message not seen before takes the send bound to its turn, or else the
 * oldest queued send with its words (a command's message, with its line). While a send waits for its reply, a message no send claims is looked at again
 * on the next call, since it may be that send's. Returns the same state when nothing changed, so a render can call
 * it every time.
 *
 * After a reset, a message the engine replayed takes the images carried for its number when its words are the same;
 * it is looked at again until its number arrives with its turn's end. The first message the engine starts after the
 * replay ends it: what is still carried goes, and an edit or retry this page asked for gives that message its images
 * when its words are the ones sent again. Until the engine answers the edit or retry, that message and the ones after
 * it wait: the reset may have been another device's, and the request refused.
 */
export function settleSent(state: SentState, blocks: readonly SentBlock[]): SentState {
  const said = numberedSaid(state.said, blocks);
  const fresh = blocks.filter((b) => b.kind === 'user' && !state.seen.has(b.id));
  if (!fresh.length) return said === state.said ? state : { ...state, said };
  let { pending, carried, resend } = state;
  const byBlock = { ...state.byBlock };
  const nextSaid = { ...said };
  const seen = new Set(state.seen);
  const bind = (block: SentBlock, images: string[]) => {
    byBlock[block.id] = images;
    nextSaid[block.id] = { text: block.text ?? '', ...(block.turn === undefined ? {} : { turn: block.turn }) };
  };
  for (const block of fresh) {
    if (block.turnId !== undefined && isReplayedTurn(block.turnId)) {
      if (carried.length && block.turn === undefined) continue;
      const back = carried.find((c) => c.turn === block.turn && c.text === block.text);
      if (back) {
        bind(block, back.images);
        carried = carried.filter((c) => c !== back);
      }
      seen.add(block.id);
      continue;
    }
    // A message the engine started: any replay is over, and an edit or retry was sent again as this message or not
    // at all.
    carried = [];
    if (resend?.reset && !resend.answered) continue;
    const again = resend?.reset && resend.text === block.text ? resend : undefined;
    if (resend?.reset) resend = undefined;
    const bound = pending.find((s) => s.turnId !== undefined && s.turnId === block.turnId);
    const typed = block.line ?? block.text;
    const queued = bound || again ? undefined : pending.find((s) => s.queued && s.text === typed);
    const images = (bound ?? again ?? queued)?.images;
    if (bound || queued) pending = pending.filter((s) => s !== (bound ?? queued));
    if (images) bind(block, images);
    else if (pending.some((s) => s.turnId === undefined && !s.queued)) continue;
    seen.add(block.id);
  }
  const changed = seen.size !== state.seen.size || carried !== state.carried || resend !== state.resend;
  if (!changed) return said === state.said ? state : { ...state, said };
  return trimSent({ pending, seen, byBlock, said: nextSaid, carried, ...(resend ? { resend } : {}) });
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

/** A queued message came back to the composer or was removed: its images are no longer on their way to a message. */
export function recalledSent(sessionId: string, text: string, images: string[]): void {
  update(sessionId, (state) => recallSend(state, text, images));
}

/** What the page tells about an edit or retry it asked for: how the engine answered. */
export interface ResendHandle {
  /** The engine answered ok. Call it as the answer arrives, before the next frame, so the order is the socket's. */
  answered: () => void;
  refused: () => void;
}

/**
 * This page is about to ask for an edit or a retry of message `turn` (`text` is an edit's new words): the message the
 * engine sends again shows the images it was first sent with, when this page sent them. Tell the handle how the
 * engine answered: the images wait for an ok, and a refusal lets them go.
 */
export function resendingSent(sessionId: string, turn: number, text?: string): ResendHandle {
  sends += 1;
  const id = sends;
  update(sessionId, (state) => expectResend(state, { id, turn, ...(text === undefined ? {} : { text }) }));
  return {
    answered: () => update(sessionId, (state) => answerResend(state, id)),
    refused: () => update(sessionId, (state) => forgetResend(state, id)),
  };
}

/**
 * A conversation's transcript was rebuilt: after a reset the page heard, the images under its messages wait for the
 * replay to draw the messages again; after one that followed missed frames they go (resetSent).
 */
export function resetSentImages(sessionId: string, cause: ResetCause): void {
  if (sessions.has(sessionId)) update(sessionId, (state) => resetSent(state, cause));
}

/** The connection dropped, under every conversation (cutSent). */
export function cutSentImages(): void {
  for (const sessionId of sessions.keys()) update(sessionId, cutSent);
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

/**
 * The images under each message as the page shows the conversation (`shown`, see shownBlocks): a command that is still
 * being prepared shows its own too. No turn has it yet, so its send is known by its line.
 */
export function imagesShown(
  sessionId: string,
  blocks: readonly SentBlock[],
  shown: readonly SentBlock[],
): ReadonlyMap<string, string[]> {
  const images = sentImages(sessionId, blocks);
  const command = shown.length > blocks.length ? shown.at(-1) : undefined;
  if (!command) return images;
  const send = sessions.get(sessionId)?.pending.find((s) => s.turnId === undefined && s.text === command.text);
  return send ? new Map([...images, [command.id, send.images]]) : images;
}
