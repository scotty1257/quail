import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { dbPath, epochPath } from '../paths';
import { writePrivateFile } from '../privatefs';
import { dropStateRow, putStateRow, stateRows, withdraw } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { tildify } from '../util/format';
import { askAgain } from './askagain';
import type { EffectRow } from './effect';
import { KINDS, specOf } from './kinds';
import { NUMBERS } from './numbers';

/**
 * Whether the database is still the one quail knew. getDb() starts an empty one in the place of a damaged one, and the
 * owner may put an older copy back: in both, what was sent since is missing, and that must not read as "nothing was
 * sent". So the same mark is in the database and in a file beside the settings, and the file also says what went out so
 * far.
 *
 * All of it happens in a write transaction, the file too, so that two quails can't write it at once. The file is there
 * before the transaction ends: a crash in between looks like another database, which stops quail, and never hides one.
 */

const NOTE = z.object({
  epoch: z.string().min(1),
  /** The highest effect that went out. It still tells when an older copy has sent as many of its own since. */
  sent: z.int().min(0),
  /** How many went out. The highest alone doesn't tell: one held for tomorrow goes out after ones with higher numbers. */
  times: z.int().min(0),
});
type Note = z.infer<typeof NOTE>;

/** A database in memory is a new one each time quail starts, so there is nothing to compare. */
const isInMemory = () => !dbPath() || dbPath() === ':memory:';

const CHECK_IT = 'Check that file and its folder.';

/** The text of the file, or undefined when there is none. One that is there and can't be opened throws. */
function noteText(): string | undefined {
  try {
    return readFileSync(epochPath(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(
      `Quail can't read ${tildify(epochPath())}, so it can't tell whether its records are complete. ${CHECK_IT}`,
      { cause: e },
    );
  }
}

/** What the file says. 'damaged' when nobody can tell what it said, which is no "none". */
function readNote(): Note | 'damaged' | undefined {
  const text = noteText();
  if (text === undefined) return undefined;
  try {
    return NOTE.parse(JSON.parse(text));
  } catch {
    return 'damaged';
  }
}

/**
 * Puts another file in its place, which is on the disk itself first. An empty one after a power cut would read as
 * 'damaged', which ends every standing yes.
 */
function writeNote(note: Note): void {
  try {
    writePrivateFile(epochPath(), `${JSON.stringify(note)}\n`, { flush: true });
  } catch (e) {
    throw new Error(
      `Quail can't write ${tildify(epochPath())}, which tells whether its records are complete. ${CHECK_IT}`,
      { cause: e },
    );
  }
}

const savedEpoch = (): string | undefined => stateRows(['epoch']).get('epoch')?.value;

/**
 * Whether an effect is out for good once it is done: somebody else gets it, or quail can't take back what is of its
 * kind. A message to a chat whose members nobody could read names no recipient, and is out all the same.
 */
export const goesOut = ({ kind, recipients }: Pick<EffectRow, 'kind' | 'recipients'>): boolean =>
  recipients.length > 0 || specOf(kind)?.tier !== 'undo';

const STAYS_HERE = JSON.stringify(Object.keys(KINDS).filter((kind) => !goesOut({ kind, recipients: [] })));

const WENT_OUT = `SELECT coalesce(max(id), 0) AS sent, count(*) AS times FROM effects
WHERE state IN ('sending', 'done', 'failed', 'unknown', 'undone')
  AND (recipients <> '[]' OR kind NOT IN (SELECT value FROM json_each(?)))`;

/**
 * What went out by the rows here (goesOut), or may have. Such a row never goes back and is never deleted, so there is
 * less of it than in the file only in an older copy. A row that merely has a high number says nothing: the first one
 * written in the older copy gets the number of one that is missing.
 */
function wentOut(): Omit<Note, 'epoch'> {
  const row = getDb().prepare(WENT_OUT).get(STAYS_HERE);
  return { sent: Number(row?.sent), times: Number(row?.times) };
}

/** Whether something went out that the database knows nothing of. */
function lacksSome(note: Note): boolean {
  const { sent, times } = wentOut();
  return sent < note.sent || times < note.times;
}

const YES_BEFORE = "Quail's records were replaced just after you said yes. Say it again if you still want it.";
export const DONE_OR_NOT = "Quail's records were replaced, so nobody can tell whether this was done.";

/** What was held in the older copy, and whether the owner said yes to it in the last minutes. */
const HELD_BEFORE = `SELECT id, decided_by = 'owner' AND decided > :lately AS isFresh FROM effects WHERE state = 'held'`;

/**
 * Stops quail until the owner presses Resume, ends every standing yes, and has each source take its bearings again, so
 * that it reports nothing old. What was held may have been done since the copy was made, so it isn't done now. A yes of
 * the last minutes can also be to the records there are now, so that one is asked for again.
 *
 * Each start finds the same out again until the owner presses Resume. What they decide in between is about the records
 * there are now, so it stands. `mark` is what the file says: Resume writes a new one, so a copy from such a time that is
 * put back after it holds the row `replaced` with another mark, and is found out anew.
 */
function noteReplaced(mark: string, now: number): void {
  const db = getDb();
  dropStateRow('running');
  dropStateRow('paused');
  if (stateRows(['replaced']).get('replaced')?.value === mark) return;
  putStateRow('replaced', mark, now);
  db.prepare('UPDATE grants SET ended = ?, ended_why = ? WHERE ended IS NULL').run(
    now,
    "Quail's records were replaced.",
  );
  db.exec('UPDATE sources SET cursor = NULL');
  for (const { id, isFresh } of db.prepare(HELD_BEFORE).all({ lately: now - NUMBERS.yesLateMs }))
    if (isFresh) askAgain(Number(id), YES_BEFORE, now);
    else withdraw(Number(id), DONE_OR_NOT, now);
}

/**
 * Compares the mark in the database with the one beside the settings, and stops quail when the database was replaced
 * (`replaced`), each time until the owner presses Resume. It throws when it can't tell: then nothing may be done.
 */
export function checkEpoch(): 'same' | 'new' | 'replaced' {
  if (isInMemory()) return 'new';
  return inTransaction(() => {
    const [note, saved, now] = [readNote(), savedEpoch(), Date.now()];
    if (note === undefined) {
      const epoch = saved ?? randomUUID();
      if (saved === undefined) putStateRow('epoch', epoch, now);
      writeNote({ epoch, ...wentOut() });
      return saved === undefined ? 'new' : 'same';
    }
    if (note !== 'damaged' && note.epoch === saved && !lacksSome(note)) return 'same';
    noteReplaced(note === 'damaged' ? note : note.epoch, now);
    return 'replaced';
  });
}

/** The file that was compared last, which stands for one database (dbName in src/paths.ts). */
let comparedWith: string | undefined;

/** checkEpoch() for a process that isn't the keeper: once, before its first worldNow() or runEffect(). */
export function checkEpochOnce(): void {
  const file = epochPath();
  if (comparedWith === file) return;
  checkEpoch();
  comparedWith = file;
}

/**
 * Writes down that an effect goes out (goesOut): after its claim, before the act. What the file says never goes down.
 * One that belongs to other records stays as it is, since it is what tells that they were lost.
 */
export function noteSent(id: number): void {
  if (isInMemory()) return;
  inTransaction(() => {
    const [note, epoch] = [readNote(), savedEpoch()];
    if (epoch === undefined || note === 'damaged' || (note && note.epoch !== epoch)) return;
    const here = wentOut();
    const sent = Math.max(id, here.sent, note?.sent ?? 0);
    const times = Math.max(here.times, note?.times ?? 0);
    if (sent !== note?.sent || times !== note.times) writeNote({ epoch, sent, times });
  });
}

/**
 * A new mark in both: from now on quail goes by the records it has. Only the owner's Resume calls it, in the
 * transaction that writes that quail runs.
 */
export function startEpoch(now = Date.now()): void {
  if (isInMemory()) return;
  inTransaction(() => {
    const epoch = randomUUID();
    putStateRow('epoch', epoch, now);
    writeNote({ epoch, ...wentOut() });
  });
}
