import { readEffect } from '../store/assistant';
import { getDb } from '../store/db';
import { shownNudges } from '../store/nudges';
import type { Json } from './digest';
import type { EffectShown } from './effect';
import { specOf } from './kinds';
import { askTool } from './savedcall';
import { readState } from './state';

/**
 * Small looks at the rows of the assistant, for the places in a terminal that have no page: its status line, the end of a
 * tool's row, and a card that is being changed. Nothing here changes anything; that is the desk's (desk.ts).
 */

/** What the status line says of the assistant. */
export interface Glance {
  /** How much waits for the owner: cards, questions, and what quail can't tell about. */
  waiting: number;
  /** When the next one goes out by itself. */
  next?: number;
  /** How many things quail said that the owner has not answered. Absent for none. */
  told?: number;
}

const WAITING = `SELECT
  (SELECT count(*) FROM effects WHERE state = 'waiting' AND expires > :now)
  + (SELECT count(*) FROM effects WHERE state = 'unknown')
  + (SELECT count(*) FROM questions WHERE state = 'open' AND until > :now) AS n`;

/** While quail is paused, only what the owner said yes to themselves goes out. */
const NEXT = `SELECT min(due) AS due FROM effects
  WHERE state = 'held' AND due > :now AND (:running OR decided_by IS NOT 'grant')`;

/** What the list of it shows, but for a mail from before setup, which is no news. */
const toldNow = (): number => shownNudges().filter(({ key }) => !key.startsWith('old|')).length;

function glanceNow(now: number): Glance | undefined {
  const waiting = Number(getDb().prepare(WAITING).get({ now })?.n);
  const running = readState().running ? 1 : 0;
  const due = getDb().prepare(NEXT).get({ now, running })?.due;
  const next = typeof due === 'number' ? due : undefined;
  const told = toldNow();
  return waiting || told || next !== undefined ? { waiting, next, ...(told && { told }) } : undefined;
}

/** Changes when any quail writes in the database, this one too. */
function versionNow(): string {
  const own = getDb().prepare('SELECT total_changes() AS n').get()?.n;
  return `${own} ${getDb().prepare('PRAGMA data_version').get()?.data_version}`;
}

/** How long a glance is kept while nobody writes: a card runs out, and a time to go out passes, without a word. */
const KEPT_MS = 30_000;

/**
 * Something to ask again and again for a glance, which reads the rows only when they may have changed. Undefined when
 * nothing waits, and when the database can't be read: a status line is no place for an error.
 */
export function glancing(): () => Glance | undefined {
  let kept: { version: string; at: number; glance?: Glance } | undefined;
  return () => {
    try {
      const [version, at] = [versionNow(), Date.now()];
      if (kept?.version !== version || Math.abs(at - kept.at) >= KEPT_MS) kept = { version, at, glance: glanceNow(at) };
      return kept.glance;
    } catch {
      return undefined;
    }
  };
}

/**
 * Whether the row with this id is the one a transcript kept the id for: it has the key kept beside it. A database put back
 * from an older copy gives an id to another row, whose Undo would take back something else. False without a key, and
 * when the row can't be read.
 */
export function isKeptRow(effect: number, key: string | undefined): boolean {
  if (!key) return false;
  try {
    return readEffect(effect)?.key === key;
  } catch {
    return false;
  }
}

/**
 * How what a tool did in a chat is taken back, for the end of its row: "undo: /assistant back 41". Only for the row it
 * did, by its key (isKeptRow).
 */
export function takeBackHint(effect: number | undefined, key: string | undefined): string | undefined {
  if (effect === undefined) return undefined;
  try {
    const row = readEffect(effect);
    if (!key || !row || row.key !== key) return undefined;
    if (row.state === 'held') return `stop: /assistant back ${effect}`;
    return row.state === 'done' && specOf(row.kind)?.tier === 'undo' ? `undo: /assistant back ${effect}` : undefined;
  } catch {
    return undefined;
  }
}

/** The rows that have begun and have no end yet: a quail is at them, or was stopped halfway and nobody has looked since. */
export const beingDone = (): number[] =>
  getDb()
    .prepare("SELECT id FROM effects WHERE state = 'sending' ORDER BY id")
    .all()
    .map(({ id }) => Number(id));

/** The row that took the place of this one: the owner's own version of a card, or the same asked again. */
export function rowAfter(id: number): number | undefined {
  const next = getDb().prepare('SELECT id FROM effects WHERE after = ? ORDER BY id DESC LIMIT 1').get(id);
  return next && Number(next.id);
}

/**
 * What a card would show with these changes, as its tool makes it, for the owner to read before they say yes. The desk
 * makes it again from the same changes when they do (Answer.edit), so nothing is taken from here. `problem`: why it can't
 * be changed so.
 */
export function shownWith(id: number, edit: { readonly [name: string]: Json }): EffectShown | { problem: string } {
  const row = readEffect(id);
  if (!row) return { problem: "Quail can't find that any more." };
  const call = askTool(row, { ...row.args, ...edit });
  return 'problem' in call ? { problem: call.problem } : call.draft.shown;
}
