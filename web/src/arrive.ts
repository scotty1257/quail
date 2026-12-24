/**
 * What arrives in a conversation while the page watches it live, and how it moves into place: an answer's words fade
 * in as they stream, and a new message, step or card rises or drops in. Nothing that arrives as part of a replay or a
 * rebuild moves, and nothing that was there when the page started watching: the page only watches once the
 * conversation has caught up with its replay (Conversations.caughtUp).
 */

/** One growth of a streaming answer: its rendered text from offset `at` on arrived at time `t` (ms, Date.now()). */
export interface Cut {
  at: number;
  t: number;
}

/** How long a word takes to fade in once it arrives: Covey's 200ms per word. The stylesheet's --quail-arrive. */
export const ARRIVE_MS = 200;

/**
 * How long a block that arrived live keeps its moving class. Longer than the longest move (a 280ms rise), so the class
 * never goes while the move runs, and short enough that a row drawn again later (an activity line opened, a change of
 * mode) does not move a second time.
 */
export const ARRIVAL_HOLD_MS = 1000;

/** The cuts younger than ARRIVE_MS, whose text is still fading in. */
export function recentCuts(cuts: readonly Cut[], now: number): Cut[] {
  return cuts.filter((c) => now - c.t < ARRIVE_MS);
}

/**
 * The pieces of one text leaf that starts at rendered offset `start`, split where its age changes. A piece after a
 * cut carries the age of the newest recent cut at or before it: text only grows at the end, so that cut is when the
 * piece arrived. A re-parse can draw less than before (`**b` becoming a bold `b`), leaving an older cut past a newer
 * one, which is why the newest wins rather than the nearest. The pieces joined are always `text`.
 *
 * A cut is a length in UTF-16 units, so it can fall inside what the reader sees as one character: between the halves
 * of an astral emoji after a re-parse, or inside a family, a flag or a skin tone the model streamed in two deltas.
 * Each such cut moves back to the start of its character, so every piece is whole characters and the grown character
 * fades in whole.
 */
export function splitAtCuts(
  text: string,
  start: number,
  cuts: readonly Cut[],
  now: number,
): { text: string; age?: number }[] {
  const end = start + text.length;
  const recent = recentCuts(cuts, now).map((c) =>
    c.at > start && c.at < end ? { ...c, at: characterStart(text, start, c.at) } : c,
  );
  const inside = recent.map((c) => c.at).filter((at) => at > start && at < end);
  const bounds = [...new Set([start, ...inside, end])].sort((a, b) => a - b);
  const pieces: { text: string; age?: number }[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const piece = text.slice(bounds[i] - start, bounds[i + 1] - start);
    const age = ageAt(recent, bounds[i], now);
    const last = pieces.at(-1);
    if (last && last.age === age) last.text += piece;
    else pieces.push(age === undefined ? { text: piece } : { text: piece, age });
  }
  return pieces.length ? pieces : [{ text }];
}

/** Grapheme clusters: what the reader sees as one character. Made once for the page, not for each leaf drawn. */
const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Rendered offset `at`, inside the leaf `text` that starts at `start`, moved back to the start of its character. */
function characterStart(text: string, start: number, at: number): number {
  const character = characters.segment(text).containing(at - start);
  return character ? start + character.index : at;
}

/** The age of the text at `offset`: since the newest cut at or before it, or none when no recent cut is. */
function ageAt(recent: readonly Cut[], offset: number, now: number): number | undefined {
  const times = recent.filter((c) => c.at <= offset).map((c) => c.t);
  return times.length ? now - Math.max(...times) : undefined;
}

/** What a streaming answer's cuts were drawn from at the last render. See nextCuts. */
export interface CutState {
  /** The live watch the cuts belong to (see Arrivals.watch); undefined when the page is not watching. */
  watch?: string;
  text: string;
  cuts: Cut[];
}

/**
 * The cuts of a streaming answer for this render. When the text has grown since the last render, the text drawn after
 * the last commit (`drawn`, its rendered length) ends where the new text starts, so a cut goes there, timestamped
 * `at`. A new watch starts with no cuts and takes the text already there as old: a reload, a catch-up mid-answer or a
 * switch of conversation fades nothing that was there. The one exception is an answer first drawn under a watch that
 * itself arrived live (`fresh`): its first words are new, so it starts with a cut at 0. Cuts older than ARRIVE_MS are
 * dropped as it goes, so a long answer keeps a handful however many deltas it has.
 */
export function nextCuts(
  prev: CutState | undefined,
  now: { watch?: string; text: string; drawn: number | undefined; fresh?: boolean },
  at: number,
): CutState {
  if (now.watch === undefined) return { text: now.text, cuts: [] };
  if (!prev) return { watch: now.watch, text: now.text, cuts: now.fresh ? [{ at: 0, t: at }] : [] };
  if (prev.watch !== now.watch) return { watch: now.watch, text: now.text, cuts: [] };
  const grew = now.text !== prev.text && now.drawn !== undefined;
  const cuts = recentCuts(grew ? [...prev.cuts, { at: now.drawn ?? 0, t: at }] : prev.cuts, at);
  if (!grew && cuts.length === prev.cuts.length) return prev;
  return { watch: now.watch, text: now.text, cuts };
}

/** What the page has seen of a conversation's blocks, kept between renders. See nextArrivals. */
export interface Arrivals {
  session: string;
  caughtUp: boolean;
  /** Counts the live watches: it goes up whenever the page starts watching, so cuts can start over with it. */
  watch: number;
  /** Every block id the page has drawn or folded in this conversation. */
  known: ReadonlySet<string>;
  /** The blocks that arrived while the page watched live, by the time they arrived, for ARRIVAL_HOLD_MS. */
  arrived: ReadonlyMap<string, number>;
  /** The newest message of the owner's. */
  message?: string;
}

/**
 * The next Arrivals, given the last one and the blocks the page shows now. A block arrives live only when it is new
 * between two looks at the same conversation while it is caught up. Opening or switching to a conversation, or a
 * look while it is not caught up (a replay, a rebuild), adds the blocks to `known` with no arrival, so on the switch
 * to caught up everything already present counts as the first render.
 *
 * `message` is the owner's newest one. A command being prepared stands there until the message it wrote takes its
 * place (shownBlocks): that one moved into place as the command, so it does not arrive again.
 */
export function nextArrivals(
  prev: Arrivals | undefined,
  now: { session: string; caughtUp: boolean; ids: readonly string[]; message?: string },
  at: number,
): Arrivals {
  const same = prev?.session === now.session;
  const known = same ? prev.known : new Set<string>();
  const fresh = now.ids.filter((id) => !known.has(id));
  const kept = same ? [...prev.arrived].filter(([, t]) => at - t < ARRIVAL_HOLD_MS) : [];
  const unchanged =
    same &&
    fresh.length === 0 &&
    kept.length === prev.arrived.size &&
    prev.caughtUp === now.caughtUp &&
    prev.message === now.message;
  if (unchanged) return prev;
  const watching = same && prev.caughtUp && now.caughtUp;
  const arrived = new Map(kept);
  const replaced = same && prev.message !== undefined && !now.ids.includes(prev.message);
  const arriving = replaced ? fresh.filter((id) => id !== now.message) : fresh;
  if (watching) for (const id of arriving) arrived.set(id, at);
  const startsWatching = now.caughtUp && !watching;
  return {
    session: now.session,
    caughtUp: now.caughtUp,
    watch: (prev?.watch ?? 0) + (startsWatching ? 1 : 0),
    known: fresh.length ? new Set([...known, ...fresh]) : known,
    arrived,
    message: now.message,
  };
}

/** Whether the page has drawn once (see pageDrawn). */
let drawn = false;

/** Marks the page drawn. Root calls it once its first render is committed. */
export function pageDrawn(): void {
  drawn = true;
}

/**
 * Whether the page had already drawn once: what is shown from then on came after page load and may move into place.
 * A notice shown with the page (the connection's first "Connecting…") is part of page load, and stays still.
 */
export const afterPageLoad = (): boolean => drawn;
