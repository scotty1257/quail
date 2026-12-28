import { askAgain } from '../autonomy/askagain';
import type { EffectRow } from '../autonomy/effect';
import { specOf } from '../autonomy/kinds';
import { NUMBERS } from '../autonomy/numbers';
import { asSentence, runEffect, usesScreen, waitsFor } from '../autonomy/run';
import { MONTHS } from '../autonomy/said';
import { type Config, DEFAULTS, quietAt } from '../config';
import { readHours } from '../config/check';
import { nextRun } from '../schedule/when';
import { HOLD_AGAIN, putStateRow, readEffect, stateRows, withdraw, worldNow } from '../store/assistant';
import { getDb } from '../store/db';
import { holdNow } from './holds';
import { newestRow } from './news';
import type { Troubles } from './troubles';
import type { KeeperParts, Presence } from './types';

/**
 * What was decided and waits for its time: the rows of `effects` in `held` (docs/superpowers/specs/2026-12-27-assistant/
 * 01-core.md, 5.3, and step 4 of 12.3). Whether one may still happen is asked by runEffect; here it is only whether now
 * is the time, and whether the owner has to be asked again because it is too late.
 */

/**
 * Whoever decided on an act that needn't wait does it at once. Only one that is left behind for this long is the
 * keeper's: that quail has died.
 */
const LEFT_BEHIND_MS = 10_000;
/** How long an act is put off when its performer says that now isn't the time, and for how long in all. */
const PUT_OFF_MS = 60_000;
const PUT_OFF_AT_MOST_MS = 4 * 3_600_000;
/** An act that can't be begun this often is asked about, or it would be tried for ever. */
const TRIES = 3;

const PAUSED = 'The assistant was paused.';
const SWITCHED_OFF = 'The assistant was switched off.';
const NO_LONGER_ALLOWED = 'Quail may not do this by itself any more.';
const GOES_TOO_LATE = 'It would go out too late: quail waits first, so you can stop it.';
const TAKES_YOUR_SCREEN = 'This takes your screen, your mouse and your keyboard, so quail asks you first.';
const SCREEN_LEFT_BEHIND = 'Quail stopped just after you said yes. Say it again if you still want it.';
const CLOCK_SET_BACK = "This Mac's clock was set back after this was decided. Say yes if you still want it.";
const NOBODY_ANSWERED = 'Nobody answered in time.';

const two = (n: number) => String(n).padStart(2, '0');

/** "14:32" for a time of today, "14:32 on 27 December" for another day. */
export function clockSaid(at: number, now: number): string {
  const [then, today] = [new Date(at), new Date(now)];
  const time = `${two(then.getHours())}:${two(then.getMinutes())}`;
  return then.toDateString() === today.toDateString()
    ? time
    : `${time} on ${then.getDate()} ${MONTHS[then.getMonth()]}`;
}

/** Why the owner is asked again about what they, or a rule of theirs, said yes to. */
function leftBehind({ decidedBy, decided }: EffectRow, now: number): string {
  const when = clockSaid(decided ?? now, now);
  return decidedBy === 'rule'
    ? `Quail stopped just before it did this at ${when}. Say yes if you still want it.`
    : `Quail stopped just after you said yes at ${when}. Say it again if you still want it.`;
}

const wasOff = (due: number, now: number) =>
  `Quail was not at work at ${clockSaid(due, now)}, so this has not gone out. Say yes and it goes now.`;

/** What comes of a held row now. `again`: its hold starts again. */
export type Next = 'wait' | 'go' | 'again' | { ask: string };

export interface Now {
  now: number;
  /** Doing it takes the screen, the mouse and the keyboard. */
  usesScreen: boolean;
  /** The owner could have stopped it on their phone. */
  phone: boolean;
  presence?: Presence;
  /** The sources may still bring what came while quail wasn't at work. */
  isCatchingUp: boolean;
}

/** Whether it goes out at a time that was set for it. */
const isPlanned = ({ notBefore, due }: EffectRow): boolean => notBefore !== null && notBefore === due;

/** The owner's own yes, or a rule of theirs. It needs no hold, and is worth less the later it is. */
function nextOfYes(row: EffectRow, due: number, { now, usesScreen }: Now): Next {
  if (isPlanned(row)) {
    if (now < due) return 'wait';
    if (usesScreen) return { ask: TAKES_YOUR_SCREEN };
    return now - due > NUMBERS.setLateMs ? { ask: wasOff(due, now) } : 'go';
  }
  if (now - due < LEFT_BEHIND_MS) return 'wait';
  if (usesScreen) return { ask: SCREEN_LEFT_BEHIND };
  return now - due > NUMBERS.yesLateMs ? { ask: leftBehind(row, now) } : 'go';
}

/**
 * What a standing yes let through. What can be undone has no hold, so nobody needs to be here for it, but only while it
 * is about the moment it was decided in. After that it is announced like the rest.
 */
function nextOfGrant({ kind }: EffectRow, due: number, { now, usesScreen, phone, presence }: Now): Next {
  if (now < due) return 'wait';
  if (usesScreen) return { ask: TAKES_YOUR_SCREEN };
  const late = now - due;
  if (specOf(kind)?.tier === 'undo' && late <= NUMBERS.lateMs) return late < LEFT_BEHIND_MS ? 'wait' : 'go';
  return holdNow(due, now, phone, presence);
}

/**
 * Whether it was decided, or its hold began, at a time that is still to come: the clock was set back since. Nobody can
 * tell how long ago that was, and waiting for its time to come again would do it when the owner has long stopped
 * thinking of it. A time that was set for it stays as it is.
 */
const isFromTheFuture = (row: EffectRow, now: number): boolean => !isPlanned(row) && row.changed - now > NUMBERS.lateMs;

/** What comes of a held row now. The keeper never does one that takes the screen: somebody has to be there for it. */
export function nextOf(row: EffectRow, at: Now): Next {
  if (row.due === null) return 'wait';
  if (isFromTheFuture(row, at.now)) return { ask: CLOCK_SET_BACK };
  const next = row.decidedBy === 'grant' ? nextOfGrant(row, row.due, at) : nextOfYes(row, row.due, at);
  // runEffect asks its performer whether anything speaks against it by now, such as another mail of Ana's. While that may
  // not be here yet, only what can be undone is done.
  return next === 'go' && at.isCatchingUp && specOf(row.kind)?.tier !== 'undo' ? 'wait' : next;
}

/** When the quiet hours end, or `now` outside of them. A hold in them counts from there (4.5). */
function quietEnds(config: Config, now: number): number {
  const hours = readHours(config.assistant.quietHours) ?? readHours(DEFAULTS.assistant.quietHours);
  if (!hours || !quietAt(config, now)) return now;
  const at = { days: [0, 1, 2, 3, 4, 5, 6], hour: Math.floor(hours.until / 60), minute: hours.until % 60 };
  return nextRun({ text: 'daily', at }, new Date(now)).getTime();
}

/** The rows this may be about: what is due, and what may be isFromTheFuture(). */
const DUE = `SELECT id FROM effects WHERE state = 'held' AND (due <= :now OR changed > :now + ${NUMBERS.lateMs})
ORDER BY due, id`;

const HELD_BY_GRANTS = "SELECT id FROM effects WHERE state = 'held' AND decided_by = 'grant' ORDER BY id";

/** A reason why it is put off stays the same length of time, whatever it says: `changed` is when the first one came. */
const PUT_OFF = `UPDATE effects SET due = :due, why = :why, changed = CASE WHEN why IS NULL THEN :now ELSE changed END
WHERE id = :id AND state = 'held' AND due <= :now`;

const idsOf = (sql: string, values: Record<string, number> = {}): number[] =>
  getDb()
    .prepare(sql)
    .all(values)
    .map(({ id }) => Number(id));

const notAskedAbout = (id: number) => `The act ${id} was not asked about again`;

/** The row of `assistant_state` with the newest inbox row the owner was told of here. */
const TOLD = 'told:unknown';

/** The acts of which nobody can say whether they happened, by the inbox row that says so. */
const UNKNOWN_SINCE = `SELECT e.id, i.id AS news FROM inbox i JOIN effects e ON i.external = 'effect:' || e.id
WHERE i.id > ? AND i.source = 'quail' AND i.rev = 'unknown' AND e.state = 'unknown' ORDER BY i.id`;

type Parts = Pick<KeeperParts, 'now' | 'presence' | 'notify'>;

/** Does what is due, one after the other, and asks again about what is too late. */
export class HeldRows {
  constructor(
    private readonly config: Config,
    private readonly parts: Parts,
    private readonly o: {
      troubles: Troubles;
      /** Whether quail may still go on: asked before each row, since one can take a minute. */
      mayGoOn(): boolean;
      /** Runs an act, so that the keeper's end can wait for it. */
      acting(act: (signal: AbortSignal) => Promise<unknown>): Promise<void>;
      /** Whether the owner could have stopped it on their phone. */
      couldStop(row: EffectRow): boolean;
      /** Whether the sources may still bring what came meanwhile: asked for each row, like mayGoOn(). */
      isCatchingUp(): boolean;
    },
  ) {}

  /** Asks again about all that a standing yes let through and that hasn't begun, since quail may do nothing by itself. */
  askAgainAboutAll(because: 'paused' | 'off'): void {
    const why = because === 'paused' ? PAUSED : SWITCHED_OFF;
    this.o.troubles.forEach(idsOf(HELD_BY_GRANTS), notAskedAbout, (id) => askAgain(id, why, this.parts.now()));
  }

  /** Ends the cards nobody answered in time. What was held too long is taken back by settleUnfinished. */
  endOldCards(): void {
    const now = this.parts.now();
    this.o.troubles.forEach(
      idsOf("SELECT id FROM effects WHERE state = 'waiting' AND expires <= :now", { now }),
      (id) => `The act ${id} was not taken back`,
      (id) => withdraw(id, NOBODY_ANSWERED, now),
    );
  }

  async doWhatIsDue(): Promise<void> {
    for (const id of idsOf(DUE, { now: this.parts.now() })) {
      if (!this.o.mayGoOn()) return;
      await this.look(id);
    }
  }

  /** One that throws was not begun, and is as it was. */
  private async look(id: number): Promise<void> {
    const about = `The act ${id} was not begun`;
    try {
      await this.move(id);
      this.o.troubles.over(about);
    } catch (e) {
      if (this.o.troubles.note(about, e) < TRIES) return;
      const why = `Quail couldn't begin this: ${asSentence(e)}`;
      await this.o.troubles.during(notAskedAbout(id), () => {
        askAgain(id, why, this.parts.now());
        this.o.troubles.over(about);
      });
    }
  }

  private async move(id: number): Promise<void> {
    const { parts } = this;
    const now = parts.now();
    const row = readEffect(id);
    // One that can't be read is never done. It is taken back when its time is up.
    if (row?.state !== 'held') return;
    const next = nextOf(row, {
      ...{ now, usesScreen: usesScreen(row), phone: this.o.couldStop(row), presence: parts.presence() },
      isCatchingUp: this.o.isCatchingUp(),
    });
    if (next === 'wait') return;
    if (next === 'again') return this.holdAgain(row, now);
    if (next !== 'go') return void askAgain(id, next.ask, now);
    if (row.decidedBy === 'grant' && this.isPutOff(row, now)) return;
    await this.o.acting((signal) => runEffect(id, { now: parts.now, signal }));
  }

  /** Puts an act off when its performer says that now isn't the time for it, though nothing is wrong. */
  private isPutOff(row: EffectRow, now: number): boolean {
    let why: string | undefined;
    try {
      why = waitsFor(row, now);
    } catch (e) {
      return askAgain(row.id, `Quail can't tell whether this is a good time for it: ${asSentence(e)}`, now);
    }
    if (!why) return false;
    const isTooLong = row.why !== null && now - row.changed >= PUT_OFF_AT_MOST_MS;
    if (isTooLong) askAgain(row.id, why, now);
    else
      getDb()
        .prepare(PUT_OFF)
        .run({ id: row.id, now, due: now + PUT_OFF_MS, why });
    return true;
  }

  /** Nobody was here to stop it, so it waits its whole time again, and the owner is told again. */
  private holdAgain({ id, grant, model, expires, shown }: EffectRow, now: number): void {
    const { holdMs, trusted } = worldNow(now, model);
    const due = quietEnds(this.config, now) + (trusted(grant ?? 0) ? holdMs.trusted : holdMs.trial);
    if (getDb().prepare(HOLD_AGAIN).run({ id, due, now }).changes)
      this.parts.notify({ what: 'held', effect: id, due, title: shown.title, again: true });
    else askAgain(id, expires > due ? NO_LONGER_ALLOWED : GOES_TOO_LATE, now);
  }

  /** The first keeper of a database tells of nothing that was there before it. */
  beginToTell(): void {
    if (!stateRows([TOLD]).has(TOLD)) this.noteTold(newestRow());
  }

  /**
   * Tells the owner once of each act of which nobody can say whether it happened. How far it has told is a row, since a
   * pause, or the end of this quail, can come in the middle of the act.
   */
  tellUnknown(): void {
    const upto = Number(stateRows([TOLD]).get(TOLD)?.value);
    for (const { id, news } of getDb().prepare(UNKNOWN_SINCE).all(upto)) {
      this.noteTold(Number(news));
      this.parts.notify({ what: 'unknown', effect: Number(id), title: readEffect(Number(id))?.shown.title });
    }
  }

  private noteTold(upto: number): void {
    putStateRow(TOLD, String(upto), this.parts.now());
  }
}
