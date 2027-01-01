import { spawn } from 'node:child_process';
import { readConfig } from '../config';
import { configPath, epochPath } from '../paths';
import {
  CLAIM,
  END,
  END_GRANTS,
  noteEffect,
  parseSource,
  readEffect,
  readGrants,
  UNREADABLE,
  withdraw,
} from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import { ownerKnowsOf } from '../store/planned';
import { isAnswer } from '../tools/assistant/mail';
import { tildify } from '../util/format';
import { displayText, headText, plainLine } from '../util/text';
import { within } from '../util/within';
import { askAgain } from './askagain';
import { clearWork, isAtWork, startWork } from './atwork';
import { decide, type World } from './decide';
import { digestOf, type Json } from './digest';
import { type EffectRow, NotDone, type Performer, type Receipt } from './effect';
import { checkEpochOnce, goesOut, noteSent } from './epoch';
import type { Kind } from './kinds';
import { NUMBERS } from './numbers';
import { performerOf } from './perform';
import { endsGrant } from './record';

/**
 * The one way quail acts (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 5.3). A row is on the disk before its
 * act and is claimed once, so whatever dies when, an act that began is never begun again: afterwards quail looks
 * whether it happened, and says so when it can't tell.
 */

/** How long act() may take when its performer says nothing about it. */
const ACT_MS = 60_000;
/** How long an act that was told to stop has to say what came of it. */
const STOP_MS = 3_000;
/** How long looking whether it happened may take. */
const LOOK_MS = 30_000;
/** In `sending` for this much longer than the act may take: the quail that did it has died. */
const LEFT_MS = 5 * 60_000;

const NOT_WHAT_WAS_ASKED = 'What was saved for this is not what was asked.';
const NO_LONGER_ALLOWED = 'Quail may not do this by itself any more.';
/** The keeper tells of a planned act by it (keeper/planned.ts). */
export const TOO_LATE = 'Its time had passed, so nothing was done.';
const WAS_STOPPED = 'Quail was stopped while it did this.';
const TOOK_TOO_LONG = 'It took too long, so quail stopped it.';
const CANT_TELL = "Quail can't tell whether it was done. Look there, then say.";

/** How a card ends whose yes sends it at once, though another time stands on it. */
export const GOES_NOW = 'Say yes and it goes now.';
/** What a card says whose time came and went before the owner's yes. */
export const TIME_IS_OVER = `Its time has passed. ${GOES_NOW}`;
const NOT_LOOKED = "Quail couldn't look whether somebody has written in this thread since.";
/** How old the mail source's last look may be for an answer to go out. A healthy one looks every two minutes. */
const LOOKED_MS = 5 * 60_000;

type Takes = ReturnType<NonNullable<Performer['takes']>>;

/** What came of an act. */
type Ended = { state: 'done'; receipt: Receipt } | { state: 'failed' | 'unknown'; why: string };

/** A row of a kind that isn't one has a performer too: the one that does nothing. */
const performerFor = (e: EffectRow): Performer => performerOf(e.kind as Kind);

/** Why this row shouldn't be done this minute, though nothing is wrong (Performer.wait). For the keeper. */
export const waitsFor = (e: EffectRow, now: number): string | undefined => performerFor(e).wait?.(e, now);

/** Whether doing this row takes the screen, the mouse and the keyboard (Performer.takes). For the keeper. */
export const usesScreen = (e: EffectRow): boolean => performerFor(e).takes?.(e)?.screen === true;

/** How long doing this row may take. For whoever waits for one that another quail has begun. */
export function actTakes(e: EffectRow): number {
  try {
    return performerFor(e).takes?.(e)?.ms ?? ACT_MS;
  } catch {
    return ACT_MS;
  }
}

/**
 * A text as one line of ordinary length. For every text that is kept for the owner and can hold a server's words or a
 * file's name: those could clear a terminal or look like quail's own lines on a card.
 */
export const inOrdinaryLine = (text: string): string => headText(plainLine(displayText(text)), 300);

/** What another program said, or an error, as one sentence that can be kept for the owner (inOrdinaryLine). */
export function asSentence(e: unknown): string {
  const text = inOrdinaryLine(e instanceof Error ? e.message : String(e));
  return /[.!?…]$/.test(text) ? text : `${text || 'Something went wrong'}.`;
}

/** The row as it is now. One that can't be read is never done, so it throws. */
function rowNow(id: number): EffectRow {
  const row = readEffect(id);
  if (!row) throw new Error(UNREADABLE);
  return row;
}

/**
 * Whether the standing yes that let the row through is still there and still one for it. CLAIM looks for it too, but not
 * at what its columns say, nor at whose words are in the row. What a day may have was asked when it was let through.
 */
function isStillGranted(row: EffectRow, now: number): boolean {
  const world: World = {
    now,
    running: true, // a pause leaves the row held, which CLAIM sees to
    grants: readGrants(now).filter((g) => g.id === row.grant),
    used: () => 0,
    usedAll: 0,
    perDay: NUMBERS.actionsPerDay,
    stopped: () => false,
    trusted: () => false,
    holdMs: NUMBERS.holdMs,
  };
  return decide(row, world).do !== 'ask';
}

/** Whether the time that was set for a row is over: a yes to its card sends it at once. */
export const isTimeOver = ({ notBefore }: EffectRow, now: number): boolean => notBefore !== null && notBefore <= now;

/** Whether its card said that a yes sends it at once. */
export const saysGoesNow = ({ why }: EffectRow): boolean => why?.includes(GOES_NOW) === true;

/**
 * Whether the owner said yes only after the time on the card, and the card didn't say what that means. In a chat the
 * question can stand open over it.
 */
const isLateYes = (row: EffectRow): boolean =>
  row.decidedBy !== 'grant' &&
  row.notBefore !== null &&
  row.decided !== null &&
  row.decided > row.notBefore &&
  !saysGoesNow(row);

/** Why an old yes doesn't count now, as the card says it, which then needs only one more yes. */
function askedAgainWith(why: string, row: EffectRow, now: number): string {
  return isTimeOver(row, now) && !why.includes(GOES_NOW) ? `${why} ${TIME_IS_OVER}` : why;
}

/**
 * Whether a planned answer has to wait for the mail source: somebody may have written again in its thread, which quail
 * knows only once the source has looked, after a start, a sleep or a night without a network. Not while the source is
 * off, as nobody looks then. Fails closed: settings that can't be read throw, and the row stays as it is.
 */
export function waitsForLook(row: EffectRow, now: number): boolean {
  if (row.notBefore === null || row.tool !== 'mail' || !isAnswer(row.args)) return false;
  if (!readConfig(configPath()).sources.mail) return false;
  const source = parseSource(getDb().prepare("SELECT * FROM sources WHERE name = 'mail'").get());
  const { state, looked } = source ?? {};
  const isHealthy = state === 'ok' || state === 'limited';
  return !isHealthy || typeof looked !== 'number' || Math.abs(now - looked) > LOOKED_MS;
}

/** Why the owner has to be asked again before a held row is done, or undefined when what was decided still stands. */
function whyAskAgain(row: EffectRow, performer: Performer, now: number): string | undefined {
  const { tool, args, kind, scope, recipients } = row;
  if (digestOf({ tool, args, kind, scope, recipients, shown: row.shown as unknown as Json }) !== row.digest)
    return NOT_WHAT_WAS_ASKED;
  const news = performer.stale?.(row);
  if (news && !row.why?.includes(news)) return news; // YES keeps there what the owner had read of it
  if (isLateYes(row)) return TIME_IS_OVER;
  return row.decidedBy !== 'grant' || isStillGranted(row, now) ? undefined : NO_LONGER_ALLOWED;
}

/**
 * Runs `write` with every commit in it on the disk itself, also after a power cut: macOS otherwise leaves the last ones
 * in the drive's own cache. It costs a few milliseconds, so it is for the claim alone.
 */
function throughToTheDisk<T>(write: () => T): T {
  const db = getDb();
  db.exec('PRAGMA fullfsync = 1');
  try {
    return write();
  } finally {
    db.exec('PRAGMA fullfsync = 0');
  }
}

/**
 * A row that is this process's to do, how long it may take, and what tells the other quails that nobody is at it any
 * more; or the row as it is when it isn't.
 */
type Claimed =
  | { isMine: true; row: EffectRow; performer: Performer; takes: Takes; endWork: () => void }
  | { isMine: false; row: EffectRow };

/**
 * Takes a held row to do it now. All that speaks against it is looked at in the transaction that takes it, so nothing
 * can change in between, and no other quail ever sees the row in `sending` without seeing that this one is at it.
 * Whatever throws here leaves the row as it was.
 */
function claim(id: number, now: number, byOwner: boolean): Claimed {
  const asItIs = (): Claimed => ({ isMine: false, row: rowNow(id) });
  let endWork = () => {};
  const take = (): Claimed => {
    const row = rowNow(id);
    if (row.state !== 'held') return { isMine: false, row };
    if (row.expires <= now) {
      withdraw(id, TOO_LATE, now);
      return asItIs();
    }
    const performer = performerFor(row);
    const why = whyAskAgain(row, performer, now);
    if (why) {
      askAgain(id, askedAgainWith(why, row, now), now);
      return asItIs();
    }
    if (!byOwner && waitsForLook(row, now)) {
      // One that a standing yes holds for longer than its time would be held again and again, so the owner decides.
      if (row.decidedBy === 'grant' && row.due !== row.notBefore)
        askAgain(id, askedAgainWith(NOT_LOOKED, row, now), now);
      return asItIs();
    }
    const takes = performer.takes?.(row) ?? { ms: ACT_MS };
    if (!getDb().prepare(CLAIM).run({ id, now }).changes) return asItIs();
    endWork = startWork(id);
    return { isMine: true, row: rowNow(id), performer, takes, endWork };
  };
  try {
    return throughToTheDisk(() => inTransaction(take));
  } catch (e) {
    endWork();
    throw e;
  }
}

/**
 * What became of acts at one kind and place, the last one first. That goes by when each was due: one that was held for
 * tomorrow was decided before those of today.
 */
const OUTCOMES_AT = `SELECT state FROM effects
WHERE kind = :kind AND scope = :scope AND state IN ('done', 'failed', 'unknown', 'undone')
ORDER BY due DESC, id DESC`;

type Place = Pick<EffectRow, 'kind' | 'scope'>;

/** How many of the last acts there nobody could tell about, without one in between that quail knows the end of. */
function unknownInARow({ kind, scope }: Place): number {
  const states = getDb().prepare(OUTCOMES_AT).all({ kind, scope });
  const known = states.findIndex(({ state }) => state !== 'unknown');
  return known < 0 ? states.length : known;
}

/** Ends the standing yeses for a place where quail could not tell what it did too often. */
function endGrantsInDoubt({ kind, scope }: Place, now: number): void {
  const why = endsGrant({ wrong: false, unknownInARow: unknownInARow({ kind, scope }) });
  if (why) getDb().prepare(END_GRANTS).run({ now, why, kind, scope });
}

/**
 * Writes what came of an act, and tells whoever waits for it. False when the row has an end already: another quail looked
 * after it meanwhile.
 */
function writeEnd(id: number, place: Place, ended: Ended, now: number): boolean {
  const said =
    ended.state === 'done' ? { receipt: JSON.stringify(ended.receipt), why: null } : { receipt: null, why: ended.why };
  return inTransaction(() => {
    const end = getDb().prepare(END);
    if (!end.run({ id, state: ended.state, ...said, now }).changes) return false;
    if (ended.state === 'unknown') endGrantsInDoubt(place, now);
    noteEffect(id, now);
    return true;
  });
}

/**
 * writeEnd() after an act, and the row as it is then. The act is over, so a database that can't be written now is no
 * reason to throw: whoever called would take it for "nothing was done". The row stays `sending`, which is true, and
 * settleUnfinished() looks later.
 */
function finish(row: EffectRow, ended: Ended | undefined, now: number): EffectRow {
  try {
    if (ended) writeEnd(row.id, row, ended, now);
    return readEffect(row.id) ?? row;
  } catch {
    return row;
  }
}

/** Looks whether it happened. Whoever can't say so in time, or fails at it, doesn't know. */
async function lookFor(row: EffectRow, performer: Performer): Promise<Receipt | 'no' | 'unsure'> {
  try {
    return (await within(LOOK_MS, performer.look(row))) ?? 'unsure';
  } catch {
    return 'unsure';
  }
}

/** What came of an act that didn't say so itself, `because` of this. `mayGoOn`: it could still happen after the look. */
async function whatCameOf(row: EffectRow, performer: Performer, because: string, mayGoOn = false): Promise<Ended> {
  const found = await lookFor(row, performer);
  if (found === 'no' && !mayGoOn) return { state: 'failed', why: because };
  if (found === 'no' || found === 'unsure') return { state: 'unknown', why: `${because} ${CANT_TELL}` };
  return { state: 'done', receipt: found };
}

/** Keeps an idle Mac from going to sleep in the middle of an act, and the screen on for one that uses it. */
function keepAwake({ ms, screen }: Takes): () => void {
  if (process.platform !== 'darwin') return () => {};
  const flags = ['-i', ...(screen ? ['-d'] : []), '-t', String(Math.ceil(ms / 1000))];
  // Some reasons why it can't start come as an event and others are thrown. Then the Mac may sleep, which is no reason
  // not to act.
  try {
    const caffeinate = spawn('/usr/bin/caffeinate', flags, { stdio: 'ignore' });
    caffeinate.on('error', () => {});
    caffeinate.unref();
    return () => caffeinate.kill();
  } catch {
    return () => {};
  }
}

interface RunOptions {
  now: () => number;
  signal: AbortSignal;
  /** The owner has just pressed for it, so it waits for no look of quail's own (waitsForLook). */
  byOwner?: boolean;
}

/**
 * Has the performer act, and says what came of it. It is told to stop when its time is over or the caller stops it. One
 * that is still at it a moment later doesn't listen, and could do it yet after quail has looked.
 */
async function act({ row, performer, takes }: Claimed & { isMine: true }, o: RunOptions): Promise<Ended> {
  const stop = new AbortController();
  let because: string | undefined;
  const stopIt = (why: string) => {
    because ??= why;
    stop.abort();
  };
  const isStopped = () => stopIt(WAS_STOPPED);
  o.signal.addEventListener('abort', isStopped, { once: true });
  const timers = [setTimeout(() => stopIt(TOOK_TOO_LONG), takes.ms)];
  const isDeaf = new Promise<'deaf'>((resolve) => {
    stop.signal.addEventListener('abort', () => timers.push(setTimeout(() => resolve('deaf'), STOP_MS)));
  });
  let letSleep = () => {};
  try {
    letSleep = keepAwake(takes);
    const receipt = await Promise.race([performer.act(row, { signal: stop.signal, now: o.now() }), isDeaf]);
    if (receipt === 'deaf') return await whatCameOf(row, performer, because ?? TOOK_TOO_LONG, true);
    return { state: 'done', receipt };
  } catch (e) {
    if (e instanceof NotDone) return { state: 'failed', why: asSentence(e) };
    return await whatCameOf(row, performer, because ?? asSentence(e));
  } finally {
    for (const timer of timers) clearTimeout(timer);
    o.signal.removeEventListener('abort', isStopped);
    letSleep();
  }
}

/**
 * Does an effect that changes only quail's own database, in the transaction that writes `done`: both or neither, so
 * whatever goes wrong here, nothing was done.
 */
function actInside(row: EffectRow, does: NonNullable<Performer['inside']>, now: number): Ended | undefined {
  try {
    inTransaction(() => {
      const isWritten = writeEnd(row.id, row, { state: 'done', receipt: does(row) }, now);
      if (!isWritten) throw new Error('Another quail looked after this one meanwhile.');
    });
    return undefined;
  } catch (e) {
    return { state: 'failed', why: asSentence(e) };
  }
}

/** Why an effect can't go out: it is not written beside the settings that it does (src/autonomy/epoch.ts). */
function problemNoting(row: EffectRow): string | undefined {
  if (!goesOut(row)) return undefined;
  try {
    noteSent(row.id);
    return undefined;
  } catch {
    return `Nothing was done, because quail can't write ${tildify(epochPath())}. Check that file and its folder.`;
  }
}

/** What came of a claimed row, or undefined when that is written already. */
async function perform(claimed: Claimed & { isMine: true }, o: RunOptions): Promise<Ended | undefined> {
  const { row, performer } = claimed;
  const problem = problemNoting(row);
  if (problem) return { state: 'failed', why: problem };
  if (performer.inside) return actInside(row, performer.inside.bind(performer), o.now());
  return await act(claimed, o);
}

/**
 * Claims the row and performs it. Gives back the row as it is afterwards; does nothing when another process had it first,
 * when it isn't due, or when the owner has to be asked again. It throws only when nothing was done. A row that is still
 * `sending` afterwards has no end yet: another process is at it, or its end could not be written.
 */
export async function runEffect(id: number, o: RunOptions): Promise<EffectRow> {
  const row = await claimAndPerform(id, o);
  if (o.byOwner && row.notBefore !== null) noteOwnerKnows(id, o.now());
  return row;
}

/** The act is over by then, so this may not throw: the worst that comes of it is a notice of what they know. */
function noteOwnerKnows(id: number, now: number): void {
  try {
    ownerKnowsOf(id, now);
  } catch {}
}

async function claimAndPerform(id: number, o: RunOptions): Promise<EffectRow> {
  if (getDb().isTransaction)
    throw new Error("An act can't begin in a transaction: its row has to be on the disk first.");
  checkEpochOnce();
  if (o.signal.aborted) return rowNow(id);
  const claimed = claim(id, o.now(), o.byOwner === true);
  if (!claimed.isMine) return claimed.row;
  try {
    const ended = await perform(claimed, o);
    return finish(claimed.row, ended, o.now());
  } finally {
    claimed.endWork(); // after the end is written: see settle()
  }
}

/** The rows for which `condition` holds with this time in it, the first one first. */
function idsWhere(condition: string, time: number): number[] {
  const rows = getDb().prepare(`SELECT id FROM effects WHERE ${condition} ORDER BY id`).all(time);
  return rows.map(({ id }) => Number(id));
}

/** How much longer than usual its act may take. A performer that can't say it any more must not stop quail looking. */
function extraTimeFor(row: EffectRow, performer: Performer): number {
  try {
    return performer.takes?.(row).ms ?? 0;
  } catch {
    return 0;
  }
}

/** What came of a row that a quail left in `sending` when it died, or undefined while that is too early to say. */
async function whatWasLeft(row: EffectRow, now: number): Promise<Ended | undefined> {
  const performer = performerFor(row);
  if (row.changed > now - LEFT_MS - extraTimeFor(row, performer)) return undefined;
  return await whatCameOf(row, performer, WAS_STOPPED);
}

/**
 * Looks after one row that a quail left in `sending` when it died. Nothing is done again. Whether one is still at it is
 * asked before the row is read: a quail that is done with it has written the end by then.
 */
async function settle(id: number, now: number): Promise<void> {
  if (isAtWork(id)) return;
  const row = readEffect(id);
  const place = row ?? (getDb().prepare('SELECT kind, scope FROM effects WHERE id = ?').get(id) as unknown as Place);
  const ended: Ended | undefined = row ? await whatWasLeft(row, now) : { state: 'unknown', why: UNREADABLE };
  if (!ended) return;
  writeEnd(id, place, ended, now);
  clearWork(id);
}

/**
 * Rows in `sending` for more than 5 minutes, or takes().ms and 5 minutes, that no quail is at any more: looks, and
 * writes what it found. What was held past its time is taken back. It performs nothing, and what has an end keeps it, so
 * two processes may do this at once, with the assistant on or off.
 */
export async function settleUnfinished(now: number): Promise<void> {
  for (const id of idsWhere("state = 'held' AND expires <= ?", now)) withdraw(id, TOO_LATE, now);
  for (const id of idsWhere("state = 'sending' AND changed <= ?", now - LEFT_MS)) await settle(id, now);
}
