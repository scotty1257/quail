import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { alive } from '../util/alive';

/**
 * The owner's last unload of the model (src/models/unload.ts), in a file every quail on this Mac reads: one of them may
 * unload while another starts a request, and the model that is on its way out would drop it. So an unload says that it
 * begins and then looks who uses the model, and a use is noted and then looks here (src/models/inuse.ts). Whichever
 * comes second sees the other.
 *
 * What stays after it says two things: that the model is out because the owner wanted it so, which holds until
 * something uses a model again, and when that was, so the load that follows is not a riddle (src/agent/reloadcause.ts).
 */

/** The longest an unload may hold up requests. One that is older is from a quail that hangs. */
const GOING_LIMIT_MS = 60_000;
/** How often a request that waits looks again. */
const LOOK_MS = 50;

/** `going`: the unload is under way. `out`: the model is unloaded. `back`: something has used a model since. */
interface Note {
  state: 'going' | 'out' | 'back';
  /** When it began, and once it is over when that was. */
  at: number;
  /** The process that unloads. */
  pid: number;
}

const notePath = () => join(dataDir(), 'models-in-use', 'unload.json');

function readNote(): Note | undefined {
  try {
    const note = JSON.parse(readFileSync(notePath(), 'utf8')) as Partial<Note> | null;
    const isNote = typeof note?.at === 'number' && Number.isInteger(note.pid) && typeof note.state === 'string';
    return isNote ? (note as Note) : undefined;
  } catch {
    return undefined;
  }
}

const write = (state: Note['state'], at: number) =>
  writePrivateFile(notePath(), JSON.stringify({ state, at, pid: process.pid } satisfies Note));

/** Says that this process begins to unload. Returns what ends that: whether it unloaded something. */
export function beginUnload(): (unloaded: boolean) => void {
  const before = readNote();
  const at = Date.now();
  write('going', at);
  return (unloaded) => {
    if (unloaded) return write('out', Date.now());
    const now = readNote();
    // Another quail that began in the same instant has written since, and what it says of its own unload stands.
    if (now && (now.state !== 'going' || now.pid !== process.pid || now.at !== at)) return;
    // Its word that it began is not put back: when it is done already, nobody would take that away again.
    if (before && before.state !== 'going') writePrivateFile(notePath(), JSON.stringify(before));
    else rmSync(notePath(), { force: true });
  };
}

/** Whether a quail on this Mac is unloading now. */
export function unloadUnderWay(): boolean {
  const note = readNote();
  return note?.state === 'going' && Math.abs(Date.now() - note.at) < GOING_LIMIT_MS && alive(note.pid);
}

/** Resolves once no unload is under way, or when `signal` aborts. What asks a model comes after it. */
export async function pastUnload(signal?: AbortSignal): Promise<void> {
  while (unloadUnderWay() && !signal?.aborted) await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
}

/** Whether the owner unloaded the model and nothing has used one since: what can wait doesn't load it again. */
export const isUnloaded = (): boolean => readNote()?.state === 'out';

/** Something uses a model again. Never throws, as a turn doesn't depend on it. */
export function noteLoadedAgain(): void {
  const note = readNote();
  if (note?.state !== 'out') return;
  try {
    write('back', note.at);
  } catch {}
}

/** When the owner last unloaded the model (ms since the epoch), or undefined when they never did. */
export function unloadedAt(): number | undefined {
  const note = readNote();
  return note && note.state !== 'going' ? note.at : undefined;
}
