import { checkEpoch } from '../autonomy/epoch';
import { NUMBERS } from '../autonomy/numbers';
import { settleUnfinished } from '../autonomy/run';
import type { Config } from '../config';
import { endPause, putStateRow, savedState, stateRows } from '../store/assistant';
import { Phone } from './cards';
import { HeldRows } from './held';
import { News } from './news';
import type { Switch } from './settings';
import { Troubles } from './troubles';
import type { KeeperParts, Lock, SourceName } from './types';
import { Watching } from './watching';
import { cutOff, Work } from './work';

/** How long the end waits for an act that has begun, and for anything else. */
const ACT_MS = 60_000;
const REST_MS = 3_000;
const DAY_MS = 24 * 3_600_000;
/** How long the sources have, after a start, a pause or a sleep, to bring what came meanwhile. */
const CATCH_UP_MS = 2 * 60_000;
/** The row of `assistant_state` that says when the daily clean-up ran last. */
const CLEANED = 'cleaned';

/** A step that is also done between two passes. */
const BEGINNING = 'Beginning the work';

/** Whether `ms` have passed since `last`. Also when the clock was set back by as much, since nobody can tell then. */
export const isTime = (now: number, last: number, ms: number): boolean => !(Math.abs(now - last) < ms);

/** What a shift needs from the keeper around it. */
export interface ShiftOptions {
  /** The main switch, as the file has it now. */
  isOn(): Switch;
  /** Whether the Mac slept, or its clock was set, and look() was not called since. */
  hasSlept(): boolean;
  /** Asks for another pass at once. */
  again(): void;
  /** The keeper works now, or has nothing to do until the owner resumes it. */
  say(state: 'working' | 'paused'): void;
  daily: readonly ((now: number) => void)[];
}

/**
 * What a keeper does from the moment it has the lock until it lets go of it: the ten steps of a pass
 * (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 12.3). All times are rows and nothing is planned in memory,
 * so after a sleep or a crash the next pass finds what is due. What came late, or lies ahead only because the clock was
 * set back, is for each step to judge.
 */
export class Shift {
  private readonly troubles: Troubles;
  private readonly watching: Watching;
  private readonly held: HeldRows;
  private readonly news: News;
  private readonly work: Work;
  /** Ends the act that has begun, when nobody can wait for it any longer. */
  private readonly act = new AbortController();
  private isActing = false;
  private isOver = false;
  /** The records were compared, and what the last keeper left is in order (step 2). */
  private isInOrder = false;
  private readonly phone: Phone;
  /** Since when the sources watch without a gap. Undefined while they don't. */
  private watchingSince?: number;

  constructor(
    config: Config,
    private readonly parts: KeeperParts,
    private readonly lock: Lock,
    private readonly o: ShiftOptions,
  ) {
    const troubles = new Troubles(parts.log);
    this.troubles = troubles;
    this.watching = new Watching(config, parts, { troubles, onWritten: o.again });
    this.phone = new Phone(parts);
    this.held = new HeldRows(config, parts, {
      troubles,
      mayGoOn: () => this.mayGoOn(),
      acting: (act) => this.whileActing(act),
      couldStop: (row) => this.phone.couldStop(row),
      isCatchingUp: () => this.isCatchingUp(),
    });
    this.news = new News(parts, { troubles });
    this.work = new Work(config, parts, { troubles, onEnded: () => this.workOn() });
  }

  /** Whether quail may do anything by itself now: asked again before each thing it does. */
  mayGoOn(): boolean {
    return !this.isOver && this.o.isOn() === 'on' && savedState().running;
  }

  /** One pass. It never throws: a step that does is logged, and the next one goes on. */
  async pass(): Promise<void> {
    await this.troubles.during("Quail can't tell whether it may go on", () => this.takeSteps());
  }

  private async takeSteps(): Promise<void> {
    const began = this.parts.now();
    // Before anything else and also in a pause: a Resume goes by the records there are, so it has to be known by then
    // that they are others. It throws when it can't tell, and then nothing is done until it can.
    if (!this.isInOrder) this.putInOrder(began);
    endPause(began);
    if (!this.mayGoOn()) return this.rest();
    this.o.say('working');
    for (const [name, step] of this.steps()) {
      if (!this.mayGoOn()) return;
      await this.troubles.during(name, step);
    }
  }

  /** Step 2: compares the records, and has the jobs that were cut off with the last keeper wait again. */
  private putInOrder(now: number): void {
    this.held.watchPlanned(); // first, since replaced records take back what was planned
    checkEpoch();
    cutOff(null, now);
    this.held.beginToTell();
    this.isInOrder = true;
  }

  /** Step 1, when quail may not go on. While nobody can read the settings nothing is asked again: they may say yes. */
  private rest(): void {
    this.o.say('paused');
    this.quiet();
    const isOn = this.o.isOn() === 'on';
    this.held.watchPlanned();
    if (isOn) this.held.askAgainAboutAll('paused');
    this.held.tellUnknown();
    this.held.tellPlanned(false);
    if (!isOn) return;
    const now = this.parts.now();
    this.troubles.forEach(
      this.featuresOn(),
      (r) => `The feature ${r.name} could not tell what it has to say`,
      (r) => r.whilePaused?.(now),
    );
  }

  /** Step 5. The sources have their time from here on, since what comes before it can take longer than that. */
  private openSources(): void {
    this.watching.follow();
    this.watchingSince ??= this.parts.now();
  }

  /** Ends what watches and what runs, at once. An act that has begun goes on to its end. */
  quiet(): void {
    this.watchingSince = undefined;
    this.watching.stop();
    void this.work.stop();
  }

  /** The Mac slept: each source looks now. While none is open yet, their time hasn't begun. */
  look(): void {
    if (this.watchingSince !== undefined) this.watchingSince = this.parts.now();
    this.watching.look();
  }

  /** The owner wants one source to look now. The Mac was awake, so nothing has to wait for what that brings. */
  lookAt(source: SourceName): void {
    this.watching.look(source);
  }

  /**
   * Whether something that came in time may not be here yet. Until then nothing is over because nobody answered, or
   * whoever waits would remind somebody who did. And nothing goes out that can't be taken back, or a mail that was
   * planned last night would go to somebody who has written again since.
   */
  private isCatchingUp(): boolean {
    const { watchingSince: since } = this;
    return this.o.hasSlept() || since === undefined || !isTime(this.parts.now(), since, CATCH_UP_MS);
  }

  /** What runs on this Mac's model makes way for the owner's chat. */
  giveWay(): void {
    this.work.giveWay();
  }

  private readonly featuresOn = () => this.parts.runners.filter((r) => r.on());

  /**
   * Begins the next job as soon as one has ended. What is due is only asked in a pass: a feature that always finds
   * something due would keep the model busy without a pause.
   */
  private workOn(): void {
    void this.troubles.during(BEGINNING, () => {
      if (this.mayGoOn()) this.work.begin(this.featuresOn());
    });
  }

  /** Steps 3 to 10. Each asks for the time anew, since an act can take a minute. */
  private steps(): [name: string, step: () => unknown][] {
    const { parts, held, news, work, featuresOn: on } = this;
    return [
      ['Noting what is planned', () => held.watchPlanned()],
      ['Looking after what was left unfinished', () => settleUnfinished(parts.now())],
      ['Ending old cards', () => !this.isCatchingUp() && held.endOldCards()],
      // Before what is due: one whose hold ran out meanwhile is told of there, when it is held again.
      ['Saying what is held or waits', () => held.tellNew()],
      ['Doing what is due', () => held.doWhatIsDue()],
      ['Saying what did not go out at its time', () => held.tellPlanned(!this.isCatchingUp())],
      ['Saying what nobody can tell', () => held.tellUnknown()],
      ['Opening the sources', () => this.openSources()],
      ['Reading what came in', () => news.handOut(on(), parts.now()) && this.o.again()],
      ['Comparing it with what is waited for', () => news.meetWaits(parts.now())],
      ['Ending what was waited for too long', () => news.passWaits(parts.now(), this.isCatchingUp())],
      [
        'Ending questions nobody answered',
        () => !this.isCatchingUp() && news.lapseQuestions(parts.now()) && this.o.again(),
      ],
      ['Finding what is to be done', () => work.wakeDue(on(), parts.now(), this.isCatchingUp())],
      [BEGINNING, () => work.begin(on())],
      ['Telling the phone', () => this.phone.tell()],
      ['Clearing up', () => this.clearUp()],
    ];
  }

  private async whileActing(act: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    this.isActing = true;
    try {
      await act(this.act.signal);
    } finally {
      this.isActing = false;
    }
  }

  /** Step 10: once a day, when nobody chats. When it ran last is a row, or each start would do it again. */
  private async clearUp(): Promise<void> {
    const now = this.parts.now();
    const last = Number(stateRows([CLEANED]).get(CLEANED)?.value ?? Number.NaN);
    if (!isTime(now, last, DAY_MS) || this.parts.idleMs() < NUMBERS.quietMs.nobody) return;
    putStateRow(CLEANED, String(now), now);
    for (const [i, task] of this.o.daily.entries())
      await this.troubles.during(`Clearing up (${task.name || i})`, () => task(now));
  }

  /** Asks again about what was held, since the assistant was switched off. */
  switchedOff(): Promise<void> {
    return this.troubles.during('Asking again about what was held', () => this.held.askAgainAboutAll('off'));
  }

  /**
   * Ends all of it and lets go of the lock. `passing` is the pass that goes on: an act in it may take a minute to end,
   * since the row of one that was cut off could only say that nobody knows whether it happened.
   */
  async end(passing: Promise<void> | undefined): Promise<void> {
    this.isOver = true;
    this.watching.stop();
    const worked = this.work.stop();
    await this.atMost(this.isActing ? ACT_MS : REST_MS, passing);
    this.act.abort();
    await this.atMost(REST_MS, worked);
    this.work.leave();
    await this.troubles.during("Quail can't let go of the assistant's lock", () => this.lock.release());
  }

  /** Waits for `work`, but no longer than `ms`. */
  private atMost(ms: number, work: Promise<void> | undefined): Promise<void> {
    if (!work) return Promise.resolve();
    return new Promise((resolve) => {
      const notLonger = this.parts.after(ms, resolve);
      void work.finally(() => {
        notLonger();
        resolve();
      });
    });
  }
}
