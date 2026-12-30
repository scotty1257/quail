import type { BackgroundRun, LeftOut, RunEnd } from '../autonomy/background';
import { type Label, QUAIL_SAID, savable } from '../autonomy/label';
import { parseJob } from '../store/assistant';
import { getDb } from '../store/db';
import type { Use } from './budget';

/** The row of `runs` that stands for one try, and what else the database says of it. */

const BEGIN = `INSERT INTO runs (id, job, purpose, ref, model, label, started)
VALUES (:id, :job, :purpose, :ref, :model, :label, :now)`;

const labelText = (label: Label) => JSON.stringify(savable(label));

/** Throws for an id that was used before: each try has its own, or its card would show what an earlier one said. */
export function noteBegun({ id, job, purpose, ref }: BackgroundRun, model: string, now = Date.now()): void {
  getDb()
    .prepare(BEGIN)
    .run({ id, job: job ?? null, purpose, ref, model, label: labelText(QUAIL_SAID), now });
}

/** What it was given to read. Kept as it starts: one that is killed never comes to its end. */
export function noteGiven(id: string, label: Label, leftOut: readonly LeftOut[]): void {
  getDb()
    .prepare('UPDATE runs SET label = ?, left_out = ? WHERE id = ?')
    .run(labelText(label), JSON.stringify(leftOut), id);
}

/** Which conversation it is, once that is saved, so the page can open it while it goes on. */
export function noteSession(id: string, uid: string): void {
  getDb().prepare('UPDATE runs SET session = ? WHERE id = ?').run(uid, id);
}

/** A run whose end somebody else wrote stays as they said: the keeper ends those of a job that it cut off. */
const END = `UPDATE runs SET state = :state, label = :label, said = :said, problem = :problem, ended = :now
WHERE id = :id AND state = 'running'`;

export function noteEnded(id: string, end: RunEnd, now = Date.now()): void {
  const { state, said, problem } = end;
  getDb()
    .prepare(END)
    .run({ id, state, said: said || null, problem: problem ?? null, label: labelText(end.label), now });
}

/** One that broke without coming to an end. Its label stays: what it was given to read is still in what it says. */
export function noteBroken(id: string, problem: string, now = Date.now()): void {
  getDb()
    .prepare("UPDATE runs SET state = 'failed', problem = ?, ended = ? WHERE id = ? AND state = 'running'")
    .run(problem, now, id);
}

/** The highest inbox id there is: where a wait that is made from now on starts to look. */
export const inboxNow = (): number => Number(getDb().prepare('SELECT coalesce(max(id), 0) AS id FROM inbox').get()?.id);

export const effectsOf = (run: string): number[] =>
  getDb()
    .prepare('SELECT id FROM effects WHERE run = ? ORDER BY id')
    .all(run)
    .map(({ id }) => Number(id));

/** What the money of a run is for. Somebody waits for it when the owner pressed for it, or its job says who does. */
export function moneyFor({ job, asked }: BackgroundRun): Use {
  if (asked) return 'answer';
  const row = job === undefined ? undefined : parseJob(getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(job));
  return row?.who ? 'answer' : 'look';
}
