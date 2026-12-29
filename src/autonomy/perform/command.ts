import { z } from 'zod';
import {
  folderSaid,
  MOST_PROPOSED_SEC,
  type ProposedEnd,
  proposedFolder,
  runProposed,
  timeoutSeconds,
} from '../../tools/shell';
import { type EffectRow, NotDone, type Performer, type Receipt } from '../effect';
import { waitSaid } from '../said';
import { argsOf } from './quail';

/**
 * Runs a command the owner said yes to (command.run). It is what the card shows, to the letter, and it runs in the
 * sandbox all the same. Nothing tells afterwards what a command has done, so one that was stopped is never looked up or
 * run again: the owner looks.
 */

const RUN = z.object({ command: z.string().min(1), timeout_sec: z.int().min(1).max(MOST_PROPOSED_SEC) });

/** What it takes beside the command itself: to start it, and to stop one that doesn't listen (KILL_GRACE_MS). */
const TO_STOP_MS = 10_000;

/** How long the row may take. Asked while the row is claimed, so it never throws: act() refuses one it can't read. */
function takes({ args }: EffectRow): { ms: number } {
  const { data } = RUN.safeParse(args);
  return { ms: (data?.timeout_sec ?? timeoutSeconds(undefined)) * 1000 + TO_STOP_MS };
}

/** Why nobody can tell what a command did that didn't come to its own end. Undefined for one that did. */
function cutShort({ stoppedFor, signal }: ProposedEnd, seconds: number): string | undefined {
  if (stoppedFor === 'timeout') return `It wasn't done after ${waitSaid(seconds * 1000)}, so quail stopped it.`;
  if (stoppedFor === 'abort') return 'Quail was stopped while it ran.';
  return signal === null ? undefined : `Something stopped it halfway (${signal}).`;
}

/**
 * What the owner reads of how it ended. Nothing the command printed is in it: a model is told a receipt with the label
 * of its row, which knows nothing of what a program says.
 */
function endSaid({ code, isBlocked, leftover }: ProposedEnd, folder: string): string {
  const said = [
    `Ran it in ${folderSaid(folder)}.`,
    code === 0 ? 'It ended without an error.' : `It ended with an error (exit code ${code}).`,
    isBlocked && 'The sandbox stopped part of it.',
    leftover && 'Quail stopped what it had left running.',
  ];
  return said.filter(Boolean).join(' ');
}

async function act(e: EffectRow, { signal }: { signal: AbortSignal }): Promise<Receipt> {
  const { command, timeout_sec: seconds } = argsOf(RUN, e);
  // The yes was to the words on the card. The tool makes both from one text, and this row may be another quail's.
  if (e.shown.body !== command) throw new NotDone("What was to run isn't what the card shows.");
  const folder = proposedFolder(e.scope);
  if (folder === undefined) throw new NotDone("Quail can't read where it was to run.");
  const ended = await runProposed(command, { folder, seconds, signal });
  if ('problem' in ended) throw new NotDone(ended.problem);
  const why = cutShort(ended, seconds);
  if (why) throw new Error(why);
  return { text: endSaid(ended, folder) };
}

/** The kind that runs a command. */
export const COMMANDS = {
  'command.run': { takes, act, look: async () => 'unsure' },
} as const satisfies Record<string, Performer>;
