import { NUMBERS } from '../autonomy/numbers';
import { asSentence } from '../autonomy/run';
import type { Config } from '../config';
import { addToInbox, CUT_OFF, DUE_JOB, type JobRow, NEXT_JOB, parseJob, UNREADABLE } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { aboutJob, beforeOf, causeOf, jobRow, wokeOf } from './earlier';
import { worksElsewhere } from './settings';
import { saidBy, type Troubles } from './troubles';
import type { Job, KeeperParts, Runner } from './types';

/** The jobs of the features: step 8 of a pass (12.3 of the assistant's core spec), and when one is cut off (10.2). */

/** How long a job that failed waits, by how often it has. After the last of these it is given up. */
const AGAIN_MS = [60_000, 5 * 60_000, 30 * 60_000];

/**
 * Jobs that say they were changed in the future: the clock was set back since. One that was to come at once or after a
 * failure does so as soon as ever, or it would rest until the old time comes again. What was set for a time stays so.
 */
const CLOCK_SET_BACK = `UPDATE jobs SET changed = :now,
  due = CASE WHEN due <= changed + ${Math.max(...AGAIN_MS)} THEN :now + max(due - changed, 0) ELSE due END
WHERE state IN ('waiting', 'failed') AND changed > :now + ${NUMBERS.lateMs}`;

const END_JOB = `UPDATE jobs SET state = :state, said = :said, due = coalesce(:due, due), changed = :now
WHERE id = :id AND state = 'running' AND tries = :tries`;

const forget = (job: number) => getDb().prepare('DELETE FROM finds WHERE job = ?').run(job);

/** Marks the run of a try that was cut off, which can't write its own end any more. */
const stopRunsOf = (job: number, now: number) =>
  getDb()
    .prepare("UPDATE runs SET state = 'stopped', ended = :now WHERE state = 'running' AND job = :job")
    .run({ job, now });

/** Null for what isn't text. Made into text it could be the name of another thing. */
const textOf = (column: unknown): string | null => (typeof column === 'string' ? column : null);

/**
 * Says in the inbox that a job was given up, for the summary and for a mission that waits for it. Also when the job can't
 * be read, or what it was about would just stop.
 */
function tellGivenUp(job: number, how: (about: string) => string, now: number): void {
  const { said, label } = aboutJob(jobRow(job));
  const { runner, ref } = getDb().prepare('SELECT runner, ref FROM jobs WHERE id = ?').get(job) ?? {};
  const about = { source: 'quail', external: `job:${job}`, kind: 'job.failed' } as const;
  // `ref`, so that a mission knows that the job was its own.
  const data = { runner: textOf(runner), ref: textOf(ref) };
  addToInbox({ ...about, at: now, title: how(said), data, label }, now);
  forget(job);
}

/**
 * Whether the inbox already says, from the last 24 hours, that another job a time woke for the same ref gave up the same
 * way. A feature whose due() keeps finding work that keeps failing, such as a damaged table, would otherwise add the
 * same line every hour or two. A job that something woke is about that thing, so it is always told.
 */
const TOLD_TODAY = `SELECT 1 FROM inbox i JOIN jobs j ON i.external = 'job:' || j.id
WHERE i.source = 'quail' AND i.kind = 'job.failed' AND abs(:now - i.got) < ${24 * 3_600_000}
  AND j.id != :job AND j.runner = :runner AND j.ref = :ref AND j.woke = '[]' AND j.said = :said`;

const CUT_OFF_TOO_OFTEN = (about: string) =>
  `Quail was stopped ${NUMBERS.stops} times while it worked on this, so it gave up: ${about}.`;

/** Cuts off the running job `id`, or all of them. Each waits again as the same row, until it was cut off too often. */
export function cutOff(id: number | null, now: number): void {
  inTransaction(() => {
    for (const cut of getDb().prepare(CUT_OFF).all({ id, due: now, now })) {
      const job = Number(cut.id);
      stopRunsOf(job, now);
      if (cut.state === 'failed') tellGivenUp(job, CUT_OFF_TOO_OFTEN, now);
    }
  });
}

/** A job of this process that runs. */
interface Running {
  row: JobRow;
  runner: Runner;
  stop: AbortController;
  ended: Promise<void>;
}

type Parts = Pick<KeeperParts, 'now' | 'idleMs' | 'room' | 'log'>;

export class Work {
  private readonly running = new Map<number, Running>();
  /** Nobody waits for what still runs, and the database may be closed: nothing is written any more. */
  private isLeft = false;

  constructor(
    private readonly config: Config,
    private readonly parts: Parts,
    private readonly o: { troubles: Troubles; onEnded(): void },
  ) {}

  /**
   * Makes a job of everything whose time has come, by the features' own tables. `catchingUp`: what came while quail
   * wasn't watching may not be here yet, as `Runner.due` says.
   */
  wakeDue(runners: readonly Runner[], now: number, catchingUp: boolean): void {
    getDb().prepare(CLOCK_SET_BACK).run({ now });
    for (const runner of runners) {
      const about = `The feature ${runner.name} could not say what is due`;
      try {
        for (const ref of runner.due?.(now, { catchingUp }) ?? [])
          getDb().prepare(DUE_JOB).run({ runner: runner.name, ref, now });
        this.o.troubles.over(about);
      } catch (e) {
        this.o.troubles.note(about, e);
      }
    }
  }

  /** Begins as many as there is room for, those first that somebody waits for. */
  begin(runners: readonly Runner[]): void {
    while (this.beginNext(runners));
  }

  /** False when there is none, or no room for one. */
  private beginNext(runners: readonly Runner[]): boolean {
    const { now, idleMs, room } = this.parts;
    const usingModel = [...this.running.values()].filter((r) => r.runner.usesModel).length;
    const isRoom = usingModel < room();
    const mayRun = runners.filter((r) => !r.usesModel || isRoom);
    if (!mayRun.length) return false;
    const free = mayRun.filter((r) => !r.usesModel || worksElsewhere(this.config));
    const namesOf = (some: readonly Runner[]) => JSON.stringify(some.map((r) => r.name));
    const taken = getDb()
      .prepare(NEXT_JOB)
      .get({ now: now(), runners: namesOf(mayRun), free: namesOf(free), idle: idleMs() });
    if (!taken) return false;
    const row = parseJob(taken);
    const runner = row && mayRun.find((r) => r.name === row.runner);
    if (runner) this.start(row, runner);
    else this.giveUpUnread({ id: Number(taken.id), tries: Number(taken.tries) }, String(taken.runner));
    return true;
  }

  /** Ends a job that can't be read. Nobody knows whose words led to it, so it isn't done. */
  private giveUpUnread(job: Pick<JobRow, 'id' | 'tries'>, runner: string): void {
    this.parts.log(`The job ${job.id} of ${runner} was given up: ${UNREADABLE}`);
    inTransaction(() => {
      if (!this.end(job, { state: 'failed', said: UNREADABLE })) return;
      tellGivenUp(job.id, (about) => `Quail couldn't work on this, so it gave up: ${about}.`, this.parts.now());
    });
  }

  private start(row: JobRow, runner: Runner): void {
    const stop = new AbortController();
    const ended = this.run(row, runner, stop.signal).then(() => {
      this.running.delete(row.id);
      if (!this.isLeft) this.o.onEnded();
    });
    this.running.set(row.id, { row, runner, stop, ended });
  }

  /** Runs one try and writes down what came of it. It never throws. */
  private async run(row: JobRow, runner: Runner, signal: AbortSignal): Promise<void> {
    const about = `The job ${row.id} of ${row.runner}`;
    const writeEnd = await this.tryIt(row, runner, signal).catch((e: unknown) => () => {
      // What it throws after it was told to stop is that it was stopped.
      if (signal.aborted) return cutOff(row.id, this.parts.now());
      this.parts.log(`${about} failed: ${saidBy(e)}`);
      this.failed(row, asSentence(e));
    });
    if (this.isLeft) return;
    try {
      writeEnd();
    } catch (e) {
      // Its row stays as one that runs. The next keeper finds it, and has it start again.
      this.o.troubles.note(`${about} could not be ended`, e);
    }
  }

  /** Does the work of one try. Gives back what writes down that it is done. */
  private async tryIt(row: JobRow, runner: Runner, signal: AbortSignal): Promise<() => void> {
    const { id, ref, tries, who } = row;
    const woke = wokeOf(row);
    // To its feature this would be a job that a time woke.
    if (row.woke.length && !woke.length) throw new Error(UNREADABLE);
    const job: Job = {
      ...{ id, runner: row.runner, ref, tries, who },
      ...{ woke, cause: causeOf(row), before: beforeOf(row) },
    };
    const said = await runner.run(job, { signal });
    return () => {
      this.end(row, { state: 'done', said });
      this.parts.log(said);
    };
  }

  /** Writes the end of a try. False when the row isn't this try's any more. */
  private end({ id, tries }: Pick<JobRow, 'id' | 'tries'>, o: { state: string; said: string; due?: number }): boolean {
    const now = this.parts.now();
    return inTransaction(() => {
      const { changes } = getDb()
        .prepare(END_JOB)
        .run({ id, tries, now, state: o.state, said: o.said, due: o.due ?? null });
      if (changes && o.state !== 'waiting') forget(id);
      return changes > 0;
    });
  }

  /** Has a try that failed wait for the next one, or gives the job up. One that was cut off is no failure. */
  private failed(row: JobRow, said: string): void {
    const now = this.parts.now();
    const failures = row.tries - row.stops;
    const wait = AGAIN_MS[failures - 1];
    if (wait !== undefined) {
      this.end(row, { state: 'waiting', said, due: now + wait });
      return;
    }
    inTransaction(() => {
      if (!this.end(row, { state: 'failed', said })) return;
      const { id: job, runner, ref } = row;
      if (!row.woke.length && getDb().prepare(TOLD_TODAY).get({ now, job, runner, ref, said })) return forget(job);
      tellGivenUp(job, (about) => `Quail tried ${failures} times to work on this and gave up: ${about}.`, now);
    });
  }

  /**
   * Cuts off what stands in the way of the owner's chat: the model on this Mac does one thing at a time. What the owner
   * pressed for goes on, and their message waits its turn.
   */
  giveWay(): void {
    const inTheWay = [...this.running.values()].filter((r) => r.runner.usesModel && r.row.who !== 'owner');
    if (!inTheWay.length || worksElsewhere(this.config) || this.parts.idleMs() > 0) return;
    for (const { stop } of inTheWay) stop.abort();
  }

  /** Cuts off all of them. Resolves when each has ended. */
  async stop(): Promise<void> {
    const all = [...this.running.values()];
    for (const { stop } of all) stop.abort();
    await Promise.all(all.map((r) => r.ended));
  }

  /** What hasn't ended by now ends unseen. Its row says that it runs, and the next keeper has it start again. */
  leave(): void {
    this.isLeft = true;
  }
}
