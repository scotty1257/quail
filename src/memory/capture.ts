import type { Message } from 'ollama';
import type { Config } from '../config';
import { capturedUpto, type MemoryRecord, setCapturedUpto } from '../store/memory';
import { summariseEpisode } from './episodes';
import { saveMemory, suggestMemories } from './index';
import { profileIsStale, rebuildProfile } from './profile';
import { looksSecret } from './secret';
import { syncMemory } from './sync';

/** How long after a turn ends capture waits, so a quick follow-up message cancels it instead of racing it. */
const CAPTURE_DELAY_MS = 20_000;

export { looksSecret };

/** The parts of a session capture reads. */
export interface CaptureSource {
  id: string;
  mode: string;
  cwd: string;
  messages: Message[];
}

/**
 * Save the facts about the owner from what was said since the last capture. Reads from the session's cursor (from the
 * start when the conversation was compacted below it; duplicates are recognised), drops any fact that looks like a
 * secret, and saves the rest with `source: 'auto'` and the session id. The cursor moves even when nothing was saved,
 * so the same messages are never read twice. With `memory.capture` other than auto it does nothing.
 *
 * Most turns save nothing, by design: suggestMemories reads only the owner's own statements about themselves
 * (src/memory/worth.ts), so a question, a lookup or a task never reaches the model that picks facts.
 */
export async function captureFromSession(c: Config, s: CaptureSource): Promise<MemoryRecord[]> {
  if (c.memory.capture !== 'auto') return [];
  const total = s.messages.length;
  let from = capturedUpto(s.id);
  if (from > total) from = 0;
  const fresh = s.messages.slice(from);
  if (!fresh.some((m) => m.role === 'user')) {
    setCapturedUpto(s.id, total);
    return [];
  }
  // What the conversation is about, replaced as it grows (src/memory/episodes.ts); a failure costs only the episode.
  await summariseEpisode(c, s).catch(() => undefined);
  const facts = await suggestMemories(c, fresh);
  const saved: MemoryRecord[] = [];
  for (const fact of facts) {
    if (looksSecret(fact)) continue;
    saved.push(await saveMemory(c, fact, { source: 'auto', sessionId: s.id }));
  }
  setCapturedUpto(s.id, total);
  return saved;
}

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  run: () => Promise<void>;
}
const pending = new Map<string, Pending>();

/**
 * Capture from a session CAPTURE_DELAY_MS after a turn ends. A new turn cancels it (cancelCapture), so capture never
 * runs while a turn does; scheduling again restarts the wait. `onSaved` hears what was saved (only when something
 * was) so the front end can show captureNotice. Failures are dropped: capture is a background nicety.
 */
export function scheduleCapture(c: Config, s: CaptureSource, onSaved: (saved: MemoryRecord[]) => void): void {
  cancelCapture(s.id);
  if (c.memory.capture !== 'auto') return;
  const run = async () => {
    pending.delete(s.id);
    try {
      const saved = await captureFromSession(c, s);
      if (saved.length) onSaved(saved);
      await afterCapture(c);
    } catch {}
  };
  const timer = setTimeout(run, CAPTURE_DELAY_MS);
  timer.unref?.();
  pending.set(s.id, { timer, run });
}

/**
 * What follows a capture. A Mac that syncs sends what it saved to the cloud and takes the cloud's profile, which is
 * built there from every device's memories; otherwise the profile is rebuilt here once enough has changed.
 */
export async function afterCapture(c: Config): Promise<void> {
  if (c.memory.remote) {
    await syncMemory(c);
    return;
  }
  if (profileIsStale()) await rebuildProfile(c);
}

/** Cancel a session's scheduled capture: a new turn started. */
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

/** Whether a capture is waiting for this session. */
export function captureScheduled(sessionId: string): boolean {
  return pending.has(sessionId);
}

/** The notice after a capture. Display only: it never enters the conversation. */
export function captureNotice(n: number): string {
  return n === 1
    ? 'Remembered 1 thing about you. /memory undo takes it back.'
    : `Remembered ${n} things about you. /memory undo takes them back.`;
}
