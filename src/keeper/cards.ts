import { join } from '../autonomy/label';
import type { Doorbell, Posted } from '../doorbell/types';
import { parseEffect, parseJob, parseQuestion } from '../store/assistant';
import { getDb } from '../store/db';
import { becauseOf, jobRow } from './earlier';

/** What the owner's phone shows: step 9 of a pass (12.3 and 12.6 of the assistant's core spec). */

/**
 * The server refuses a longer list, and then the phone would show none of it. It takes 200 KB: the rest is for what the
 * doorbell adds to each card.
 */
const MOST_CARDS = 30;
const MOST_BYTES = 190_000;

const all = (sql: string) => getDb().prepare(sql).all();

/**
 * The cards that wait and what is about to go out by itself, that first: only a Stop can end it. What the owner said yes
 * to needs none.
 */
const OPEN_ACTS = `SELECT * FROM effects
WHERE state = 'waiting' OR (state = 'held' AND decided_by = 'grant')
ORDER BY state = 'waiting', CASE state WHEN 'held' THEN due END, id`;

function postedActs(): Posted[] {
  return all(OPEN_ACTS)
    .flatMap((row) => parseEffect(row) ?? [])
    .map(({ digest, state, shown, why, due, expires, job, control, content }) => ({
      ...{ name: digest, what: state === 'held' ? 'held' : 'waiting', shown, until: expires },
      because: becauseOf(jobRow(job), join(control, content)),
      ...(why && { why }),
      ...(state === 'held' && due !== null && { due }),
    }));
}

/** The job whose run asked something. */
export const jobOfRun = (run: string | undefined) =>
  parseJob(
    getDb()
      .prepare('SELECT jobs.* FROM runs JOIN jobs ON jobs.id = runs.job WHERE runs.id = ?')
      .get(run ?? null),
  );

function postedQuestions(): Posted[] {
  return all("SELECT * FROM questions WHERE state = 'open' ORDER BY id")
    .flatMap((row) => parseQuestion(row) ?? [])
    .map(({ id, text, choices, until, run, label }) => ({
      ...{ name: `question:${id}`, what: 'question', shown: { title: text, rows: [] }, until },
      because: becauseOf(jobOfRun(run), label),
      ...(choices.length && { choices }),
    }));
}

/** As many of them as the server takes, the first ones first. One that is too long leaves its place to the next. */
function thatFit(cards: readonly Posted[]): Posted[] {
  let bytes = 0;
  const fits = (card: Posted) => {
    const size = Buffer.byteLength(JSON.stringify(card)) + 1;
    if (bytes + size > MOST_BYTES) return false;
    bytes += size;
    return true;
  };
  return cards.filter(fits).slice(0, MOST_CARDS);
}

/** What waits for the owner now. One that can't be read is left out: nobody can say yes to it. */
const cardsNow = (): Posted[] => thatFit([...postedActs(), ...postedQuestions()]);

/** What the owner's phone was told. */
export class Phone {
  /** The list it has. */
  private posted?: string;
  /** When each held act goes out that it shows, by digest. Only of those it was told of in time to stop them. */
  private stoppable = new Map<string, number>();

  constructor(private readonly parts: { now(): number; readonly doorbell?: Doorbell }) {}

  /** Gives it the whole list, when that changed. */
  tell(): void {
    const { doorbell } = this.parts;
    if (!doorbell) return;
    const cards = cardsNow();
    const list = JSON.stringify(cards);
    if (list === this.posted) return;
    doorbell.post(cards);
    this.posted = list;
    const now = this.parts.now();
    this.stoppable = new Map(
      cards.flatMap(({ name, due }) =>
        due !== undefined && (due > now || this.stoppable.get(name) === due) ? [[name, due]] : [],
      ),
    );
  }

  /** Whether the owner could have stopped this act on it: a hold on a locked Mac runs out only then. */
  couldStop({ digest, due }: { digest: string; due: number | null }): boolean {
    return this.parts.doorbell?.reaches === true && due !== null && this.stoppable.get(digest) === due;
  }
}
