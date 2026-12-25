import { routeInput } from '../../src/interaction/input';
import type { Attachment } from './attachment';
import { failedText, filledText } from './draft';

/**
 * What each conversation's message box holds unsent, and home's, so opening another page and coming back finds it.
 *
 * It is kept in this page's memory, not in sessionStorage: a few attached images are larger than the browser's quota
 * for it, and on quail web a draft must not outlive a sign-out or be left on the machine's disk. It lasts as long as
 * the page (the app's window) does; a reload starts empty.
 */
export interface Unsent<Image = Attachment> {
  text: string;
  attached: Image[];
  /** How many images were let go to fit the cap (trim), until the box that shows this has said so. */
  dropped?: number;
  /**
   * The failed sends that came back to the head of the text, in the order they were typed (mergeFailed), and lines that
   * a command keeps apart (apart).
   */
  returned?: Returned[];
}

/**
 * A failed send back in a box: its place among the sends, where its words end in the box's text (where the ones above
 * it end, when it has none left) and how many of its images are still there. Its place is Infinity when a send that
 * fails later goes above it.
 */
export interface Returned {
  place: number;
  end: number;
  images: number;
}

/** What the box says in place of images let go to fit the cap, or undefined when none were. */
export function droppedLine(unsent: Pick<Unsent, 'dropped'> | undefined): string | undefined {
  const n = unsent?.dropped ?? 0;
  if (n === 0) return undefined;
  const why = 'let go, because unsent images were taking up too much room.';
  if (n === 1) return `An image you had attached here was ${why} Attach it again.`;
  return `${n} images you had attached here were ${why} Attach them again.`;
}

/**
 * Words and images that reach a box later than the owner's typing: a send that failed, a queued message taken back,
 * an image that took a while to read. They go ahead of what the box holds, or after it.
 */
export interface Late<Image = Attachment> extends Unsent<Image> {
  after?: boolean;
  /** With `after`: it is a line of its own, not more of what the box holds, so a command there does not take it along. */
  own?: boolean;
  /** A failed send's place among the sends: it goes between the ones typed before it and after it that failed too. */
  place?: number;
  /** Pictures picked for an edit that ended first: the box holds an Enter that comes too soon for them to be seen. */
  fromEdit?: boolean;
}

/**
 * What a box holds once something late has joined it: neither side loses anything. The images may be the box's own or,
 * for a draft set aside, their data alone.
 */
export function mergeLate<Image>(box: Unsent<Image>, late: Late<Image>): Unsent<Image> {
  const gone = (box.dropped ?? 0) + (late.dropped ?? 0);
  const dropped = gone ? { dropped: gone } : {};
  if (late.place !== undefined) return { ...mergeFailed(box, late, late.place), ...dropped };
  if (late.after) {
    const text = late.text ? filledText(box.text, { text: late.text, append: true }) : box.text;
    const returned = late.own ? apart(box, late, text) : box.returned;
    return { text, attached: [...box.attached, ...late.attached], ...dropped, ...(returned ? { returned } : {}) };
  }
  return {
    text: late.text ? failedText(late.text, box.text) : box.text,
    attached: [...late.attached, ...box.attached],
    ...dropped,
  };
}

/** What failedText puts between a failed send and what follows it. */
const GAP = '\n\n';

/**
 * A box once a failed send is back in it: at its head, in its place among the failed sends already there. A dropped
 * connection fails every message on its way, and not always in the order they were typed.
 */
function mergeFailed<Image>(box: Unsent<Image>, failed: Unsent<Image>, place: number): Unsent<Image> {
  const there = box.returned ?? [];
  const before = there.filter((r) => r.place < place);
  const at = before.at(-1)?.end ?? 0;
  const text = failed.text ? putIn(box.text, at, failed.text) : box.text;
  const end = failed.text ? (at && at + GAP.length) + failed.text.length : at;
  const grown = text.length - box.text.length;
  const after = there.slice(before.length).map((r) => ({ ...r, end: Math.max(end, r.end + grown) }));
  return {
    text,
    attached: box.attached.toSpliced(imagesIn(before), 0, ...failed.attached),
    returned: [...before, { place, end, images: failed.attached.length }, ...after],
  };
}

/** The ends of the lines in a box whose text is now `text`, with `late` after what it held; as they were without a command. */
function apart<Image>(box: Unsent<Image>, late: Unsent<Image>, text: string): Returned[] | undefined {
  const there = box.returned ?? [];
  const start = text.length - late.text.length;
  const held = {
    place: Number.POSITIVE_INFINITY,
    end: box.text.trimEnd().length,
    images: box.attached.length - imagesIn(there),
  };
  const added = (late.returned ?? []).map((r) => ({ ...r, place: held.place, end: start + r.end }));
  const returned = [...there, ...(start > 0 || held.images > 0 ? [held] : []), ...added];
  return linesOf(text, returned).some(goesAlone) ? returned : box.returned;
}

const imagesIn = (returned: readonly Returned[]): number => returned.reduce((n, r) => n + r.images, 0);

/** Whether a line can't share a message with others: it runs a command, or is refused as a shell line. */
const goesAlone = (line: string): boolean => ['slash', 'shell'].includes(routeInput(line).kind);

/** The box's text cut where the lines in it end. What follows the last of them is a line too. */
function linesOf(text: string, returned: readonly Returned[]): string[] {
  const ends = [...returned.map((r) => r.end), text.length];
  return ends.map((end, i) => text.slice(ends[i - 1] ?? 0, end));
}

/**
 * What one Enter sends of a box, and what stays in it. Messages that came back to it go as one, with what the owner
 * wrote since. A command goes alone: it would take what follows as its words, and below a message it would reach the
 * model as text. `keepsImages`: what goes takes no images.
 */
export function nextSend<Image>(box: Unsent<Image>, keepsImages = false): { send: Unsent<Image>; left: Unsent<Image> } {
  const { text, attached, returned = [] } = box;
  const lines = linesOf(text, returned);
  const first = lines.findIndex((line) => line.trim() !== '');
  const next = lines.findIndex(
    (line, i) => i > first && line.trim() !== '' && (goesAlone(lines[first]) || goesAlone(line)),
  );
  const count = next < 0 ? returned.length : next;
  const end = next < 0 ? text.length : returned[next - 1].end;
  const images = next < 0 ? attached.length : imagesIn(returned.slice(0, count));
  const rest = text.slice(end).trimStart();
  const cut = text.length - rest.length;
  const after = returned.slice(count).map((r) => ({ ...r, end: Math.max(0, r.end - cut) }));
  if (keepsImages && after.length) after[0].images += images;
  return {
    send: {
      text: text.slice(0, end),
      attached: keepsImages ? [] : attached.slice(0, images),
      returned: returned.slice(0, count),
    },
    left: {
      text: rest,
      attached: keepsImages ? attached : attached.slice(images),
      ...(after.length ? { returned: after } : {}),
    },
  };
}

/** `box` with `words` at `at`, a blank line on each side that has any. */
function putIn(box: string, at: number, words: string): string {
  const above = at > 0 ? box.slice(0, at) + GAP : '';
  const below = box.slice(at);
  if (below.trim() === '') return above + words;
  return above + words + (below.startsWith(GAP) ? below : GAP + below.replace(/^\n/, ''));
}

/**
 * The failed sends in a box whose words the owner changed from `was` to `now`. Each goes on to where its words end now,
 * so what the owner changed in one, or added to it, stays in its place among them. A blank line ends it: what is
 * written after that is new.
 */
export function returnedIn(now: string, was: string, returned: readonly Returned[]): Returned[] {
  const change = changeOf(was, now);
  let wasAbove = 0;
  let above = 0;
  return returned.map((r) => {
    const hadWords = r.end > wasAbove;
    wasAbove = r.end;
    if (hadWords) above = Math.max(above, endOfWords(r.end, was, now, change));
    return { ...r, end: above };
  });
}

/** Where words that ended at `end` in `was` end in `now`. */
function endOfWords(end: number, was: string, now: string, { from, to, added }: Change): number {
  if (end < from) return end;
  const moved = end >= to ? end + from + added - to : from + added;
  const words = was.slice(0, end).trimEnd().length;
  if (from >= words && from === to) {
    const gap = now.indexOf(GAP, words);
    return gap < 0 ? moved : Math.min(gap, moved);
  }
  // The owner joined them to what follows: the paragraph is theirs together.
  if (moved > 0 && moved < now.length && now[moved] !== '\n' && now[moved - 1] !== '\n') {
    const gap = now.indexOf(GAP, moved);
    return gap < 0 ? now.length : gap;
  }
  return moved;
}

/** What the owner did to a text: the part from `from` to `to` gave way to `added` characters. */
interface Change {
  from: number;
  to: number;
  added: number;
}

function changeOf(was: string, now: string): Change {
  const least = Math.min(was.length, now.length);
  let from = 0;
  while (from < least && was[from] === now[from]) from += 1;
  let same = 0;
  while (same < least - from && was.at(-1 - same) === now.at(-1 - same)) same += 1;
  let to = was.length - same;
  const added = now.length - same - from;
  // "one two two" without a "two" reads the same whichever one went: take the first, with the space before it.
  while (added === 0 && from > 0 && was[from - 1] === was[to - 1]) {
    from -= 1;
    to -= 1;
  }
  return { from, to, added };
}

/** The failed sends in a box once the owner removed its image at `index`: the one it came with has one fewer. */
export function withoutImage(returned: Returned[] | undefined, index: number): Returned[] | undefined {
  let end = 0;
  return returned?.map((r) => {
    const start = end;
    end += r.images;
    return start <= index && index < end ? { ...r, images: r.images - 1 } : r;
  });
}

/** A box on the page now, as the store reaches it. */
export interface LiveBox {
  add(late: Late): void;
  /** `refused`: it says that a file picked for this box was not attached. */
  error(message: string, refused?: boolean): void;
  /** Whether an Enter there waits for pictures with the draft; one in an edit does not count. */
  waits?(): boolean;
}

/** Where a composer keeps what is unsent; no conversation is home. */
export interface UnsentStore {
  get(sessionId?: string): Unsent | undefined;
  /** Keeps `unsent`, or drops what was kept when it holds nothing. Only the box on the page may: it replaces. */
  keep(sessionId: string | undefined, unsent: Unsent): void;
  /** The pictures still being read for this conversation's box, in this composer or one before it. */
  arriving(sessionId?: string): Set<Promise<boolean>>;
  /** Whether this conversation's box is on the page with an Enter that waits for the draft's pictures. */
  waits(sessionId?: string): boolean;
  /** The box for this conversation is on the page, until the returned function is called. */
  live(sessionId: string | undefined, box: LiveBox): () => void;
  /**
   * Something late for a box whose composer has gone: joins the box now on the page, or what is kept for the next. What
   * was for a conversation that is gone too joins New's (moveHome).
   */
  arrive(sessionId: string | undefined, late: Late): void;
  /** Whether what a conversation had unsent moved to New's box (moveHome). */
  moved(sessionId: string | undefined): boolean;
  /**
   * Something failed for a composer that has gone. Its conversation's box says `message` when it is on the page;
   * another conversation's box says `elsewhere`, which names what failed; with no box on the page, `message` waits
   * for the conversation to be opened again. `refused` goes with it to that conversation's box (LiveBox.error), which
   * says it in any case when it is opened: the message there is short of a file.
   */
  fail(sessionId: string | undefined, message: string, elsewhere: string, refused?: boolean): void;
}

/** The words of an edit that was not sent, and the message they were for: its number and its words then. */
export interface KeptEdit {
  turn: number;
  original: string;
  text: string;
}

/** The most the drafts' images take together, as sent.ts caps a conversation's sent images: 8 MiB. */
export const MAX_UNSENT_CHARS = 8 * 1024 * 1024;

const HOME = '';
/** Least recently changed first. */
const kept = new Map<string, Unsent>();
const live = new Map<string, LiveBox>();
const coming = new Map<string, Set<Promise<boolean>>>();
/** The edits that were not sent, by conversation, oldest first. Kept beside the draft, which they are no part of. */
const edits = new Map<string, readonly KeptEdit[]>();
const failures = new Map<string, { message: string; refused?: boolean }>();
/** What went to New's box from a conversation that is gone: enough for its page to say so (leftLine). */
export interface Moved {
  /** Whether any words or images are there. */
  any: boolean;
  /** How many images were let go before they could be. */
  dropped: number;
  /** How many images the messages queued there had: the page knows only their words, so these stay behind. */
  waiting: number;
  /** Whether the page knew what was queued there, so the reply to a delete (moveDeleted) has nothing to add. */
  queueKnown: boolean;
  /** Whether the messages queued there are lost: the page never knew them, and asked for them too late. */
  queueGone?: boolean;
}

const NONE_MOVED: Moved = { any: false, dropped: 0, waiting: 0, queueKnown: false };
/** The conversations that are gone and whose drafts moved to New: what still comes back to one goes there too. */
const moved = new Map<string, Moved>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const fn of [...listeners]) fn();
}

/** Calls `fn` whenever a kept draft changes, until the returned function is called. */
export function subscribeUnsent(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/**
 * The sign-in ended: the requests it cut off fail a moment later and would bring their messages back. Nothing is
 * kept until a box is drawn again, which takes a new sign-in.
 */
let closed = false;

/** The base64 of a draft's images, and the bytes of the files that smaller copies among them were made from. */
const imagesSize = (u: Unsent) => u.attached.reduce((sum, a) => sum + a.data.length + (a.whole?.file.size ?? 0), 0);

/** Changes the drafts by `lighter`, the one changed longest ago first, until they fit the cap together. */
function lighten(lighter: (unsent: Unsent) => Unsent): void {
  let total = [...kept.values()].reduce((sum, u) => sum + imagesSize(u), 0);
  for (const [key, unsent] of [...kept]) {
    if (total <= MAX_UNSENT_CHARS) return;
    if (!unsent.attached.length) continue;
    const less = lighter(unsent);
    total -= imagesSize(unsent) - imagesSize(less);
    kept.set(key, less);
  }
}

/** A draft that lets its images go, and says how many. The failed sends in it keep their order, now without images. */
function withoutImages({ text, attached, dropped = 0, returned }: Unsent): Unsent {
  return {
    text,
    attached: [],
    dropped: dropped + attached.length,
    ...(returned ? { returned: returned.map((r) => ({ ...r, images: 0 })) } : {}),
  };
}

/**
 * Brings the drafts under the cap. The files that smaller copies were made from go first: the copies can still be
 * sent, they only can't be made larger again. Then the images go; the words stay, and how many images went.
 */
function trim(): void {
  lighten((u) => ({ ...u, attached: u.attached.map(({ whole: _, ...image }) => image) }));
  lighten(withoutImages);
}

/**
 * Gives New's box something of a conversation that is gone, and notes it for that conversation's page. Below what is
 * there, which was begun as a new conversation.
 */
function takeHome(sessionId: string, late: Late): void {
  const { any, dropped, ...before } = moved.get(sessionId) ?? NONE_MOVED;
  moved.set(sessionId, {
    ...before,
    any: any || late.text !== '' || late.attached.length > 0,
    dropped: dropped + (late.dropped ?? 0),
  });
  unsentStore.arrive(HOME, { ...late, place: undefined, after: true, own: true });
  changed();
}

/** The page's own store, which every composer it draws uses. */
export const unsentStore: UnsentStore = {
  get: (sessionId = HOME) => kept.get(sessionId),
  keep: (sessionId = HOME, unsent) => {
    if (closed) return;
    kept.delete(sessionId);
    if (unsent.text !== '' || unsent.attached.length > 0 || unsent.dropped) kept.set(sessionId, unsent);
    // Sent or cleared there: no page may go on saying that it is in New's box.
    else if (sessionId === HOME) for (const [id, was] of moved) if (was.any) moved.set(id, { ...was, any: false });
    trim();
    changed();
  },
  arriving: (sessionId = HOME) => {
    const there = coming.get(sessionId) ?? new Set();
    coming.set(sessionId, there);
    return there;
  },
  waits: (sessionId = HOME) => live.get(sessionId)?.waits?.() ?? false,
  live: (sessionId = HOME, box) => {
    closed = false;
    live.set(sessionId, box);
    const failure = failures.get(sessionId);
    failures.delete(sessionId);
    if (failure) box.error(failure.message, failure.refused);
    return () => {
      if (live.get(sessionId) === box) live.delete(sessionId);
    };
  },
  arrive: (sessionId = HOME, late) => {
    if (closed) return;
    if (moved.has(sessionId)) return takeHome(sessionId, late);
    const box = live.get(sessionId);
    if (box) box.add(late);
    else unsentStore.keep(sessionId, mergeLate(kept.get(sessionId) ?? { text: '', attached: [] }, late));
  },
  moved: (sessionId = HOME) => moved.has(sessionId),
  fail: (sessionId = HOME, message, elsewhere, refused) => {
    if (closed) return;
    const own = live.get(sessionId);
    const other = [...live.values()].at(-1);
    if (own) return own.error(message, refused);
    other?.error(elsewhere);
    const gone = moved.has(sessionId);
    if (other && (gone || !refused)) return;
    if (gone) return void failures.set(HOME, { message: elsewhere });
    // Files picked one after the other are refused one after the other: each is said, and beside a send that failed.
    const before = failures.get(sessionId);
    const said = before && (refused || before.refused) ? before.message : '';
    failures.set(sessionId, {
      message: said.includes(message) ? said : `${said} ${message}`.trim(),
      refused: refused || before?.refused,
    });
  },
};

const NO_EDITS: readonly KeptEdit[] = [];

/** The edits of a conversation that were not sent; the same list until one comes or goes. */
export const keptEdits = (sessionId: string): readonly KeptEdit[] => edits.get(sessionId) ?? NO_EDITS;

/** Keeps the words of an edit until the owner uses or discards them. Those of a conversation that is gone went home. */
export function keepEdit(sessionId: string, edit: KeptEdit): void {
  if (closed || moved.has(sessionId)) return;
  edits.set(sessionId, [...keptEdits(sessionId), edit]);
  changed();
}

/** The owner used or discarded an edit's words. */
export function dropEdit(sessionId: string, edit: KeptEdit): void {
  edits.set(
    sessionId,
    keptEdits(sessionId).filter((e) => e !== edit),
  );
  changed();
}

/**
 * What is unsent in a conversation that is gone: the messages queued there, then its draft, then the words of the
 * edits that were not sent and of the message being edited, which have nothing left to change. The images added during
 * the edit are kept with the draft.
 * Undefined when there is nothing.
 */
export function leftIn({
  draft,
  edits = [],
  edit,
  queue,
}: {
  draft?: Unsent;
  edits?: readonly KeptEdit[];
  edit?: string;
  queue: readonly string[];
}): Unsent | undefined {
  if (!draft && !edit && edits.length === 0 && queue.length === 0) return undefined;
  const words = (text: string): Unsent => ({ text, attached: [] });
  return [
    ...queue.map(words),
    ...(draft ? [draft] : []),
    ...edits.map((e) => words(e.text)),
    ...(edit ? [words(edit)] : []),
  ].reduce((left, line) => mergeLate(left, { ...line, after: true, own: true }), words(''));
}

/** What moved to New's box from a conversation that is gone, or undefined when it has not moved. */
export const movedFrom = (sessionId: string): Moved | undefined => moved.get(sessionId);

/** What the page of a conversation that is gone says of what `left` it for New, or undefined when nothing did. */
export function leftLine(left: Moved | undefined): string | undefined {
  if (!left) return undefined;
  const { any, dropped, waiting, queueGone } = left;
  const lines = [
    any && 'What you had not sent is in the message box on New.',
    dropped > 0 &&
      `${dropped === 1 ? 'An image you had not sent was' : `${dropped} images you had not sent were`} let go, because unsent images were taking up too much room.`,
    waiting > 0 &&
      (waiting === 1
        ? 'An image of a message that was waiting did not go along. Attach it again.'
        : `${waiting} images of messages that were waiting did not go along. Attach them again.`),
    queueGone &&
      'The messages that were waiting there are gone, because the connection was away for more than a minute.',
  ];
  return lines.filter(Boolean).join(' ') || undefined;
}

/**
 * Takes what is `left` in a conversation that is gone to New's box, once. The page does so as soon as it hears, so it
 * does not matter how the owner leaves. A message still on its way there follows once it fails (arrive). The images of
 * the messages queued there, `waitingImages`, can't come along; undefined says the page doesn't know what is queued.
 */
export function moveHome(sessionId: string, left: Unsent | undefined, waitingImages?: number): void {
  if (moved.has(sessionId)) return;
  moved.set(sessionId, { ...NONE_MOVED, waiting: waitingImages ?? 0, queueKnown: waitingImages !== undefined });
  // Out first: counted twice, its images would push out another draft's.
  kept.delete(sessionId);
  edits.delete(sessionId);
  coming.delete(sessionId);
  if (left && !closed) takeHome(sessionId, left);
}

/** Drops home's unsent `text`: it went with the conversation home opened. Anything typed there since stays. */
export function forgetHomeUnsent(text: string): void {
  if (kept.get(HOME)?.text === text) kept.delete(HOME);
}

/** The conversations this page is deleting: the question it asked said where their drafts go. */
const deletingHere = new Set<string>();

/** Notes that this page asks for the conversation to be deleted, until the returned function is called. */
export function deletesHere(sessionId: string): () => void {
  deletingHere.add(sessionId);
  return () => void deletingHere.delete(sessionId);
}

/** How many of these conversations hold an unsent draft or edit, for the question before they are deleted. */
export function draftsIn(sessionIds: readonly string[]): number {
  const holds = (u: Unsent | undefined) => u !== undefined && (u.text.trim() !== '' || u.attached.length > 0);
  return sessionIds.filter((id) => holds(kept.get(id)) || keptEdits(id).length > 0).length;
}

/** The messages queued in a conversation, as its state has them (ConversationState). */
export interface Queued {
  queue: readonly string[];
  queueImages?: readonly number[];
  /** There were some, and the engine no longer has them. */
  gone?: boolean;
}

/** The queue of a deleted conversation when the page heard of its delete too late to be given the messages. */
export const MESSAGES_GONE: Queued = { queue: [], gone: true };

/** How many images a conversation's queued messages have. */
export const imagesQueued = ({ queueImages = [] }: Queued): number => queueImages.reduce((sum, n) => sum + n, 0);

/**
 * A conversation was deleted: what was not sent there moves to New's box, and New says so, unless the question asked
 * here did. One whose box is on the page is left to its page, as only that knows of an edit.
 *
 * `queued` is undefined while this page doesn't know what was queued there, as it never opened the conversation. The
 * page that asked for the delete gets it in the reply, which follows the news that the conversation is gone, and calls
 * this again.
 */
export function moveDeleted(sessionId: string, queued?: Queued): void {
  if (live.has(sessionId)) return;
  const before = moved.get(sessionId);
  if (before && (before.queueKnown || !queued)) return;
  failures.delete(sessionId);
  const queue = queued?.queue ?? [];
  const waitingImages = queued && imagesQueued(queued);
  if (before) {
    moved.set(sessionId, { ...before, waiting: waitingImages ?? 0, queueKnown: true });
    takeHome(sessionId, leftIn({ queue }) ?? { text: '', attached: [] });
  } else moveHome(sessionId, leftIn({ draft: kept.get(sessionId), edits: keptEdits(sessionId), queue }), waitingImages);
  if (queued?.gone) moved.set(sessionId, { ...(moved.get(sessionId) ?? NONE_MOVED), queueGone: true });
  const left = moved.get(sessionId);
  const line = leftLine(left);
  // The question may not have known of the messages: the list it went by is not read again for each one queued.
  const known = deletingHere.has(sessionId) && queue.length === 0 && !left?.dropped && !left?.queueGone;
  if (!line || known) return;
  const said = `A conversation you had left something unsent in was deleted. ${line}`;
  unsentStore.fail(sessionId, said, said);
}

/** Drops every unsent message: the sign-in ended. */
export function forgetUnsent(): void {
  kept.clear();
  edits.clear();
  coming.clear();
  failures.clear();
  moved.clear();
  closed = true;
  changed();
}

/** Drops every unsent message whenever the sign-in ends, by the owner or by the server. Returns what stops it. */
export function forgetUnsentOnSignOut(connection: {
  onState: (fn: (state: string) => void) => () => void;
}): () => void {
  return connection.onState((state) => {
    if (state === 'signedOut') forgetUnsent();
  });
}
