import type { Message } from 'ollama';
import { labelInChat } from '../autonomy/label';
import type { Config } from '../config';
import { isHosted } from '../llm/providers';
import { fastModel } from '../models/providerstart';
import { isUnloaded } from '../models/unloading';
import { hasSession } from '../store/db';
import { capturedUpto, type MemoryRecord, setCapturedUpto } from '../store/memory';
import { chatCarries } from '../util/llm';
import { within } from '../util/within';
import { summariseEpisode } from './episodes';
import { rememberFact, suggestMemories } from './index';
import { profileIsStale, rebuildProfile } from './profile';
import { looksSecret } from './secret';
import { syncMemory } from './sync';
import { CAPTURE_FACTS } from './worth';

/** How long after a turn ends capture waits, so a quick follow-up message cancels it instead of racing it. */
const CAPTURE_DELAY_MS = 20_000;

/**
 * How long the last captures may hold up quail's stopping (flushAllCaptures). Fly kills the server 30 seconds after it
 * asks it to stop, and Quit in the desktop app waits this long at most (ENGINE_SHUTDOWN_GUARD_MS allows for it).
 */
export const CAPTURE_EXIT_MS = 10_000;

export { looksSecret };

/** The parts of a session capture reads. */
export interface CaptureSource {
  /** Where the conversation is saved: its capture cursor, its episode and its facts are kept under this id. */
  id: string;
  /** The session a waiting capture belongs to (scheduleCapture, cancelCapture), where that has another id. */
  session?: string;
  mode: string;
  cwd: string;
  messages: readonly Message[];
  /** What the conversation has read (Episode.label). */
  label?: string;
  /** The session's model, which reads the conversation when the fast one would unload it (SessionJob.inUse). */
  model?: string;
  /**
   * Whether the conversation holds the owner's money records (Session.holdsMoney): nothing is captured from it, since
   * memories are sent to every conversation and synced. Read as it goes, for it can become so meanwhile.
   */
  readonly holdsMoney: boolean;
  /** Whether the owner deleted the conversation since: nothing more is read of it, or saved. */
  isDeleted?(): boolean;
}

/**
 * A session as a capture source that reads it when asked, not when made: a capture scheduled after a turn sees a cut,
 * a /clear or a /model made in the wait.
 */
export function liveSource(s: {
  id: string;
  /** Session.savedId: a second copy is saved under another id than its session's, and is another conversation. */
  savedId?: string;
  mode: string;
  cwd: string;
  model?: string;
  holdsMoney: boolean;
  conversation: { readonly view: { readonly messages: readonly Message[] } };
  labels: { readonly toSave: string };
}): CaptureSource {
  return {
    get id() {
      return s.savedId ?? s.id;
    },
    get session() {
      return s.id;
    },
    get mode() {
      return s.mode;
    },
    get cwd() {
      return s.cwd;
    },
    get messages() {
      return s.conversation.view.messages;
    },
    get label() {
      return s.labels.toSave;
    },
    get model() {
      return s.model;
    },
    get holdsMoney() {
      return s.holdsMoney;
    },
  };
}

/** A memory a capture created. */
export interface Captured extends MemoryRecord {
  /** The uid of the older memory this one replaced, when the fact updated a memory instead of adding one. */
  replaces?: string;
}

/**
 * Save the facts about the owner from what was said since the last capture. Reads from the session's cursor (from the
 * start when the conversation was compacted below it; duplicates are recognised), drops any fact that looks like a
 * secret, and saves the rest with `source: 'auto'` and the session id. The cursor moves even when nothing was saved,
 * so the same messages are never read twice. With `memory.capture` other than auto it does nothing, nor for a
 * conversation with money records.
 *
 * Most turns save nothing, by design. suggestMemories reads only the owner's own messages, and of those only what
 * passes the gate for the session's mode (src/memory/worth.ts): in chat a statement about themselves, which still
 * lets "I need a login page" through to the extraction prompt; in code, work and ask only a request to remember.
 *
 * Returns the memories it created: a fact that was already known adds nothing, and two facts that turn out to be one
 * memory count once.
 */
export async function captureFromSession(c: Config, s: CaptureSource): Promise<Captured[]> {
  if (c.memory.capture !== 'auto' || s.holdsMoney) return [];
  const total = s.messages.length;
  const fresh = unread(s);
  if (!fresh.some((m) => m.role === 'user')) {
    setCapturedUpto(s.id, total);
    return [];
  }
  try {
    return await readFresh(c, s, fresh, total);
  } finally {
    // After the facts, for which alone there may be time when quail is stopping. Replaced as the conversation grows
    // (src/memory/episodes.ts); a failure costs only the episode.
    if (!s.isDeleted?.()) await summariseEpisode(c, s).catch(() => undefined);
  }
}

/** The messages no capture has read: from the cursor on, or all of them when the conversation was compacted below it. */
function unread(s: CaptureSource): readonly Message[] {
  const from = capturedUpto(s.id);
  return s.messages.slice(from > s.messages.length ? 0 : from);
}

/** Saves the facts in `fresh`, the messages up to `total` that no capture has read, and moves the cursor past them. */
async function readFresh(c: Config, s: CaptureSource, fresh: readonly Message[], total: number): Promise<Captured[]> {
  // The id is looked up once: after a /clear meanwhile the session's own is another conversation's.
  const reading: Reading = { id: s.id, upto: total };
  inFlight.set(reading.id, reading);
  try {
    const saved = await captureFacts(c, s, fresh);
    // At once, not after the summary: a process that ends in between would leave the messages to be read again, and
    // a fact the owner forgets meanwhile would come back. A cut made meanwhile (trimCapture) lowered `upto`: what
    // comes after the cut is new and still to be read.
    if (!s.isDeleted?.()) setCapturedUpto(reading.id, reading.upto);
    return saved;
  } finally {
    inFlight.delete(reading.id);
  }
}

/**
 * A capture that is reading: which conversation its cursor belongs to, which /clear can move (reassignCapture), and
 * where the cursor will land, which a cut made meanwhile can only lower.
 */
interface Reading {
  id: string;
  upto: number;
}
const inFlight = new Map<string, Reading>();

async function captureFacts(c: Config, s: CaptureSource, fresh: readonly Message[]): Promise<Captured[]> {
  const job = () => ({ inUse: s.model, carries: chatCarries(c, labelInChat(s.label)), holdsMoney: s.holdsMoney });
  const facts = await suggestMemories(c, fresh, { mode: s.mode, limit: CAPTURE_FACTS, ...job() });
  const saved: Captured[] = [];
  for (const fact of facts) {
    if (s.isDeleted?.() || s.holdsMoney) break;
    if (looksSecret(fact)) continue;
    const from = { source: 'auto', sessionId: s.id, ...job() } as const;
    const { record, outcome, replaced } = await rememberFact(c, fact, from);
    if (outcome === 'duplicate') continue;
    // A fact that rewords one saved a moment ago takes its place in the list: one memory, reported once.
    const earlier = saved.findIndex((r) => r.uid === replaced?.uid);
    const replaces = earlier >= 0 ? saved[earlier].replaces : replaced?.uid;
    if (earlier >= 0) saved.splice(earlier, 1);
    saved.push(replaces ? { ...record, replaces } : record);
  }
  return saved;
}

/** The session a waiting capture is kept under. */
const sessionOf = (s: CaptureSource) => s.session ?? s.id;

/**
 * `s` tied to the conversation it has now. A /clear gives the same session object a new id and an empty conversation;
 * a capture scheduled before it must still read what was said before it, and save it under the old id, so once the id
 * changes this serves the conversation as last seen while the id still matched.
 */
function pinned(s: CaptureSource): PinnedSource {
  const session = sessionOf(s);
  let cleared = false;
  let { id, messages, label, holdsMoney } = s;
  let wasSaved = false;
  const look = () => {
    if (!cleared && sessionOf(s) === session) ({ id, messages, label, holdsMoney } = s);
  };
  return {
    get id() {
      look();
      return id;
    },
    get mode() {
      return s.mode;
    },
    get cwd() {
      return s.cwd;
    },
    get messages() {
      look();
      return messages;
    },
    get label() {
      look();
      return label;
    },
    get model() {
      return s.model;
    },
    get holdsMoney() {
      look();
      return holdsMoney;
    },
    rekey(to) {
      // Read now, while the session still holds the conversation. A second copy is saved under its own id and stays there.
      look();
      cleared = true;
      if (id === session) id = to;
    },
    // Looked up each time, as `quail sessions rm` in a terminal deletes it from another process. One that was never
    // saved is not deleted. When it can't be looked up nothing is read: the cursor stays, so a later capture can.
    isDeleted() {
      look();
      try {
        const isSaved = hasSession(id);
        wasSaved ||= isSaved;
        return wasSaved && !isSaved;
      } catch {
        return true;
      }
    },
  };
}

/** A CaptureSource tied to the conversation it had (see pinned), which can be handed another id (reassignCapture). */
interface PinnedSource extends CaptureSource {
  rekey(to: string): void;
  isDeleted(): boolean;
}

interface Pending {
  /** What it is kept under in `pending`: its session's id, or after /clear the cleared conversation's. */
  key: string;
  timer: ReturnType<typeof setTimeout>;
  run: () => Promise<void>;
  source: PinnedSource;
}
const pending = new Map<string, Pending>();
/** Scheduled captures that are reading or saving now. */
const running = new Set<Promise<void>>();

/**
 * Capture from a session CAPTURE_DELAY_MS after a turn ends. A new turn cancels it (cancelCapture), so capture never
 * runs while a turn does; scheduling again restarts the wait. `onSaved` hears what was saved (only when something
 * was) so the front end can show captureNotice. Failures are dropped: capture is a background nicety.
 *
 * After the owner unloaded the model it waits until something has loaded one again: they want the memory for something
 * else. When quail stops before that, the messages are read when their conversation goes on, as the cursor hasn't moved.
 * One whose conversation is deleted in the wait reads nothing, whoever deleted it.
 */
export function scheduleCapture(c: Config, s: CaptureSource, onSaved: (saved: Captured[]) => void): void {
  const key = sessionOf(s);
  cancelCapture(key);
  if (c.memory.capture !== 'auto') return;
  const source = pinned(s);
  source.isDeleted(); // it is saved by now, which a deletion in the wait is told by
  const captured = async () => {
    try {
      const saved = await captureFromSession(c, source);
      if (saved.length) onSaved(saved);
      await afterCapture(c, source.model);
    } catch {}
  };
  const wouldLoad = () => isUnloaded() && !isHosted(fastModel(c, source.model));
  const run = async () => {
    if (source.isDeleted()) {
      pending.delete(waiting.key);
      return;
    }
    if (wouldLoad()) {
      waiting.timer = later();
      return;
    }
    pending.delete(waiting.key);
    const work = captured().finally(() => running.delete(work));
    running.add(work);
    return work;
  };
  const later = () => {
    const timer = setTimeout(run, CAPTURE_DELAY_MS);
    timer.unref?.();
    return timer;
  };
  const waiting: Pending = { key, timer: later(), run, source };
  pending.set(key, waiting);
}

/**
 * What follows a capture. A Mac that syncs sends what it saved to the cloud and takes the cloud's profile, which is
 * built there from every device's memories; otherwise the profile is rebuilt here once enough has changed. `inUse` is
 * the model of the session that was captured.
 */
export async function afterCapture(c: Config, inUse?: string): Promise<void> {
  if (c.memory.remote) {
    await syncMemory(c);
    return;
  }
  if (profileIsStale()) await rebuildProfile(c, inUse);
}

/**
 * Keep a session's cursor inside a conversation that was cut back to `count` messages (/retry, /edit, /delete,
 * /rewind). Left past the cut, capture would skip whatever is said next until the conversation outgrew the old
 * cursor. Best-effort, as capture is.
 */
export function trimCapture(sessionId: string, count: number): void {
  // A capture that is reading now writes its cursor when it is done: it must not write the old one back.
  const reading = inFlight.get(sessionId);
  if (reading) reading.upto = Math.min(reading.upto, count);
  try {
    if (capturedUpto(sessionId) > count) setCapturedUpto(sessionId, count);
  } catch {}
}

/**
 * /clear kept the session's id, and the conversation it had was saved under `archivedId` (archiveSession): the capture
 * waiting for it now belongs to that conversation, so it reads and saves under the new id and leaves the cleared
 * session's id to the conversation that follows. Call it before the conversation is cleared. Not waited for, as the
 * terminal's /clear (a new id) does not wait. Of a capture already running when /clear comes only the cursor is moved,
 * so that conversation is not read again and the new one is read from its start; it may still write an episode under
 * the live id, which the new conversation's own replaces.
 */
export function reassignCapture(sessionId: string, archivedId: string): void {
  const reading = inFlight.get(sessionId);
  if (reading) {
    inFlight.delete(sessionId);
    reading.id = archivedId;
    inFlight.set(archivedId, reading);
  }
  trimCapture(sessionId, 0);
  const waiting = pending.get(sessionId);
  if (!waiting) return;
  pending.delete(sessionId);
  waiting.source.rekey(archivedId);
  waiting.key = archivedId;
  pending.set(archivedId, waiting);
}

/** Cancel a session's scheduled capture: a new turn started, or the conversation is being deleted. */
export function cancelCapture(sessionId: string): void {
  const p = pending.get(sessionId);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(sessionId);
}

/** Run a session's scheduled capture now (quail is closing), and wait for it. */
export async function flushCapture(sessionId: string): Promise<void> {
  const p = pending.get(sessionId);
  if (!p) return;
  clearTimeout(p.timer);
  await p.run();
}

/**
 * Runs every session's scheduled capture now and waits for them, and for any already running: the process is about to
 * end. It waits for CAPTURE_EXIT_MS at most, or with 'as long as it takes' until they are done, where the owner can
 * leave at once all the same (ctrl+c in the terminal). What a capture did not get to is read when its conversation goes
 * on, since its cursor has not moved.
 */
export async function flushAllCaptures(wait: 'briefly' | 'as long as it takes' = 'briefly'): Promise<void> {
  for (const id of [...pending.keys()]) void flushCapture(id);
  const all = Promise.all(running);
  await (wait === 'briefly' ? within(CAPTURE_EXIT_MS, all) : all);
}

/** Whether a capture of any session waits or is reading, which flushAllCaptures would wait for. */
export function capturesUnfinished(): boolean {
  return pending.size > 0 || running.size > 0;
}

/**
 * Schedules a capture for a conversation that is left for a copy of it (/fork), when the owner said something there that
 * none has read: the copy never reads what both have, and the original may not be opened again. One that waits already
 * reads it all.
 */
export function captureUnread(c: Config, s: CaptureSource, onSaved: (saved: Captured[]) => void): void {
  if (c.memory.capture !== 'auto' || captureScheduled(sessionOf(s))) return;
  try {
    if (unread(s).some((m) => m.role === 'user')) scheduleCapture(c, s, onSaved);
  } catch {}
}

/** Whether a capture is waiting for this session. */
export function captureScheduled(sessionId: string): boolean {
  return pending.has(sessionId);
}

const things = (n: number) => (n === 1 ? '1 thing' : `${n} things`);

/**
 * The notice after a capture, from the memories it created. One that replaced an older memory is reported as an
 * update, not as something new. Display only: it never enters the conversation.
 */
export function captureNotice(saved: Pick<Captured, 'replaces'>[]): string {
  const updated = saved.filter((r) => r.replaces).length;
  const added = saved.length - updated;
  // One undo reverses one change, so a capture of several says how to take them all back.
  const undo =
    saved.length === 1
      ? '/memory undo takes it back.'
      : `/memory undo takes back the last one; run it ${saved.length} times to take them all back.`;
  if (!updated) return `Remembered ${things(added)} about you. ${undo}`;
  if (!added) return `Updated ${things(updated)} I remember about you. ${undo}`;
  return `Remembered ${things(added)} about you and updated ${updated}. ${undo}`;
}
