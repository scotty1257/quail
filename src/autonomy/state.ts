import { z } from 'zod';
import { readConfig } from '../config';
import { configPath } from '../paths';
import { dropStateRow, putStateRow, savedState, stateRows } from '../store/assistant';

/** Whether quail may do anything by itself now. It is kept in rows, so every quail on this Mac knows the same. */
export interface AssistantState {
  /** Resumed, and switched on. */
  running: boolean;
  /** `until`: when it goes on by itself. */
  paused?: { since: number; until?: number };
  /** When the database was found to be another one than before. Until the owner presses Resume. */
  replaced?: number;
}

const SWITCHED_ON = z.object({ assistant: z.object({ on: z.literal(true) }) });

/** `assistant.on` as the file has it now, since another quail may have changed it. A file that can't be read: off. */
function isSwitchedOn(): boolean {
  try {
    return SWITCHED_ON.safeParse(readConfig(configPath())).success;
  } catch {
    return false;
  }
}

/** Whether the assistant runs. No `running` row means that it doesn't, whatever the settings say. */
export function readState(): AssistantState {
  const saved = savedState();
  return saved.running ? { running: isSwitchedOn() } : saved;
}

/** How often onState looks, so a pause in one quail stops the others within a second. */
const LOOK_MS = 1000;

/** A database that can't be read gives no leave to go on. */
function stateOrStopped(): AssistantState {
  try {
    return readState();
  } catch {
    return { running: false };
  }
}

/** Calls `fn` when the state changes, whichever process changed it. Gives back what ends that. */
export function onState(fn: (s: AssistantState) => void): () => void {
  let last = JSON.stringify(stateOrStopped());
  const timer = setInterval(() => {
    const state = stateOrStopped();
    const now = JSON.stringify(state);
    if (now === last) return;
    last = now;
    fn(state);
  }, LOOK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

const RECORDINGS = ['screen', 'demonstration', 'call', 'live'] as const;
type Recording = (typeof RECORDINGS)[number];

/** A note that wasn't renewed for this long is void: what recorded was killed before it could take it back. */
const RECORDING_VOID_MS = 90_000;

const recordingRow = (what: Recording) => `recording:${what}`;

/** Says that something records, for every surface to show. Whatever records says it again every 30 seconds. */
export function noteRecording(what: Recording, on: boolean): void {
  if (on) putStateRow(recordingRow(what), '1', Date.now());
  else dropStateRow(recordingRow(what));
}

/** What records now, in this process or another. */
export function recordingNow(): Recording[] {
  const rows = stateRows(RECORDINGS.map(recordingRow));
  const now = Date.now();
  // Either way, so a note from before the clock was set back doesn't stay for hours.
  const isFresh = (noted: number) => Math.abs(now - noted) < RECORDING_VOID_MS;
  return RECORDINGS.filter((what) => isFresh(rows.get(recordingRow(what))?.changed ?? 0));
}
