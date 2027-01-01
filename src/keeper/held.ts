import { askAgain } from '../autonomy/askagain';
import type { EffectRow } from '../autonomy/effect';
import { specOf } from '../autonomy/kinds';
import { NUMBERS } from '../autonomy/numbers';
import { GOES_TOO_LATE, quietEnds } from '../autonomy/quiet';
import { asSentence, GOES_NOW, runEffect, usesScreen, waitsFor } from '../autonomy/run';
import { clockSaid } from '../autonomy/said';
import type { Config } from '../config';
import { HOLD_AGAIN, putStateRow, readEffect, stateRows, withdraw, worldNow } from '../store/assistant';
import { getDb } from '../store/db';
import { cardsThatCameBack } from '../store/planned';
import { holdNow } from './holds';
import { newestRow } from './news';
import { newsOfPlanned, watchPlanned } from './planned';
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
const TAKES_YOUR_SCREEN = 'This takes your screen, your mouse and your keyboard, so quail asks you first.';
const SCREEN_LEFT_BEHIND = 'Quail stopped just after you said yes. Say it again if you still want it.';
const CLOCK_SET_BACK = "This Mac's clock was set back after this was decided. Say yes if you still want it.";
const NOBODY_ANSWERED = 'Nobody answered in time.';

/** Why the owner is asked again about what they, or a rule of theirs, said yes to. */
function leftBehind({ decidedBy, decided }: EffectRow, now: number): string {
  const when = clockSaid(decided ?? now, now);
  return decidedBy === 'rule'
    ? `Quail stopped just before it did this at ${when}. Say yes if you still want it.`
    : `Quail stopped just after you said yes at ${when}. Say it again if you still want it.`;
}

/** Quail was off or paused, or it was at work and couldn't look whether somebody had written again. */
const wasMissed = (due: number, now: number) =>
  `Quail couldn't send this at ${clockSaid(due, now)}, so it has not gone out. ${GOES_NOW}`;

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
    return now - due > NUMBERS.setLateMs ? { ask: wasMissed(due, now) } : 'go';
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
/** The row with the newest act the owner was told of, or that they needn't be: one that waits, or is held. */
const TOLD_NEW = 'told:effects';

/** The acts written since the last that was looked at, as they are now. */
const NEW_EFFECTS = `SELECT id, state, origin, decided_by AS by, decided, due FROM effects WHERE id > ? ORDER BY id`;
const NEWEST_EFFECT = 'SELECT COALESCE(MAX(id), 0) AS id FROM effects';
/** The cards a notification is about: initiative's have a nudge of their own (01-core.md, 16.7). */
const CARDS_TOLD_OF = `SELECT COUNT(*) AS n FROM effects WHERE state = 'waiting' AND origin <> 'initiative'
AND expires > ?`;

/** A row NEW_EFFECTS read. */
type Fresh = { id: number; state: unknown; origin: unknown; by: unknown; decided: unknown; due: unknown };

/**
 * What a standing yes let through and that waits its hold: the owner never saw it, and may stop it. One whose hold has
 * run out by now is for doWhatIsDue(), which tells of it when its hold starts again.
 */
const isHeldForThem = ({ state, by, decided, due }: Fresh, now: number): boolean =>
  state === 'held' && by === 'grant' && Number(due) > Number(decided) && Number(due) > now;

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

  /** Notes what is planned, before anything can become of it: the records may be found replaced, or quail paused. */
  watchPlanned(): void {
    watchPlanned(this.parts.now());
  }

  /**
   * Tells the owner of each planned act that did not go out at its time. `isLooking`: the sources are at work, and not
   * just begun. One notice that can't be given keeps nobody from the next.
   */
  tellPlanned(isLooking: boolean): void {
    this.o.troubles.forEach(
      newsOfPlanned(this.parts.now(), isLooking),
      (n) => `The owner was not told of the act ${n.effect}`,
      (n) => this.parts.notify(n),
    );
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
    const told = stateRows([TOLD, TOLD_NEW]);
    if (!told.has(TOLD)) this.noteTold(newestRow());
    if (!told.has(TOLD_NEW))
      putStateRow(TOLD_NEW, String(Number(getDb().prepare(NEWEST_EFFECT).get()?.id)), this.parts.now());
  }

  /**
   * Tells the owner once of each act a standing yes holds for them, and that something waits for their answer: one
   * notice for all the cards that came. How far it has looked is a row, as for tellUnknown(); it moves before the owner
   * is told, so a notice that throws is lost rather than given again at every pass.
   */
  tellNew(): void {
    const upto = Number(stateRows([TOLD_NEW]).get(TOLD_NEW)?.value);
    if (!Number.isSafeInteger(upto)) return;
    const fresh = getDb()
      .prepare(NEW_EFFECTS)
      .all(upto)
      .map((r) => ({ ...r, id: Number(r.id) }) as Fresh);
    if (!fresh.length) return;
    putStateRow(TOLD_NEW, String(fresh[fresh.length - 1].id), this.parts.now());
    const now = this.parts.now();
    for (const row of fresh.filter((r) => isHeldForThem(r, now))) this.tellHeld(row.id);
    const back = new Set(cardsThatCameBack()); // each has a notice of its own (tellPlanned)
    const card = fresh.find((r) => r.state === 'waiting' && r.origin !== 'initiative' && !back.has(r.id));
    if (card) this.tellWaiting(card.id);
  }

  private tellHeld(id: number): void {
    const row = readEffect(id);
    if (row?.state !== 'held' || row.due === null) return;
    const screen = usesScreen(row);
    this.parts.notify({ what: 'held', effect: id, due: row.due, title: row.shown.title, ...(screen && { screen }) });
  }

  /** `card`: a new one. The title is said only when it is the one card there is. */
  private tellWaiting(card: number): void {
    const count = Number(getDb().prepare(CARDS_TOLD_OF).get(this.parts.now())?.n);
    if (!(count > 0)) return;
    const title = count === 1 ? readEffect(card)?.shown.title : undefined;
    this.parts.notify({ what: 'waiting', count, ...(title !== undefined && { title }) });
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
