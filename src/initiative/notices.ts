import { isReplaced } from '../autonomy/allowable';
import { NUMBERS } from '../autonomy/numbers';
import { quietEnds } from '../autonomy/quiet';
import { type Config, quietAt } from '../config';
import { agendaNow, isBusyAt } from '../keeper/agenda';
import type { AssistantNotice, KeeperParts, Presence } from '../keeper/types';
import { readEffect, worldNow } from '../store/assistant';
import { getDb } from '../store/db';
import {
  addNotice,
  dropNotice,
  endNotice,
  lastNotice,
  type NoticeRow,
  openNotices,
  refuseNotice,
  toldSince,
} from '../store/nudges';
import { type Asks, counts, type Way, wayOf } from './gate';
import { atBreak } from './moment';
import type { Moment } from './when';

/**
 * The one gate every interruption goes through (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 4.6).
 * A feature asks with askNotice, which only writes a row of `notices`; the runner `nudges` decides here when and how
 * each one goes out, so "at most six a day, none at night" holds whatever it is about.
 */

/** How long after a notification that something waits the next one may come (01-core.md, 16.7). */
export const WAITING_AGAIN_MS = 10 * 60_000;

const HOUR_MS = 3_600_000;

/** The row's name: what it is about. A newer ask of the same name replaces one that still waits. */
export function noticeName(n: AssistantNotice): string {
  switch (n.what) {
    case 'waiting':
      return 'waiting';
    case 'held':
    case 'unknown':
    case 'failed':
      return `${n.what}:${n.effect}`;
    case 'source':
      return `source:${n.source}`;
    case 'nudge':
      return `nudge:${n.nudge}`;
    case 'digest':
      return `digest:${n.digest}`;
    case 'mission':
      return `mission:${n.id}`;
  }
}

/** What macParts().notify is: the owner is to be told this, when the gate says so. It shows nothing by itself. */
export function askNotice(n: AssistantNotice, now = Date.now()): void {
  addNotice(noticeName(n), n, now);
}

/** The cards a notice that something waits is about: initiative's have a nudge of their own (as in keeper/held.ts). */
const CARDS_TOLD_OF = `SELECT COUNT(*) AS n FROM effects WHERE state = 'waiting' AND origin <> 'initiative'
AND expires > ?`;

const sourceState = (name: string): unknown =>
  getDb().prepare('SELECT state FROM sources WHERE name = ?').get(name)?.state;

/** The state a planned act is in for as long as what the notice says of it is so. */
const STATE_FOR = { again: 'waiting', late: 'held', over: 'expired', replaced: 'expired' } as const;

function isStillSo({ effect, how }: Extract<AssistantNotice, { what: 'failed' }>): boolean {
  const row = readEffect(effect);
  if (how === 'unreadable') return !row;
  if (row?.state !== (how ? STATE_FOR[how] : 'failed')) return false;
  // Asked for again, it has a row of its own, and may be sent by now: "ask for it again" would send it twice.
  return how === 'again' || how === 'late' || !isReplaced(effect);
}

/**
 * The notice as it is now, and what it asks of the gate; undefined when it is no longer so: no card waits, the act has
 * gone out or was stopped, the source works again.
 */
export function stillSo(n: AssistantNotice, now: number): { notice: AssistantNotice; asks: Asks } | undefined {
  switch (n.what) {
    case 'waiting': {
      const count = Number(getDb().prepare(CARDS_TOLD_OF).get(now)?.n);
      if (!(count > 0)) return undefined;
      // The title was the one card's; with more of them it would name one of several.
      const { title: _, ...rest } = n;
      const notice = count === 1 && n.count === 1 ? n : { ...rest, count };
      return { notice, asks: { what: 'waiting' } };
    }
    case 'held': {
      const row = readEffect(n.effect);
      if (row?.state !== 'held' || row.due === null) return undefined;
      const trusted = row.grant !== null && worldNow(now, row.model).trusted(row.grant);
      const asks: Asks = {
        what: 'held',
        stage: trusted ? 'trusted' : 'trial',
        ...(n.screen && { screen: true as const }),
      };
      return { notice: { ...n, due: row.due }, asks };
    }
    case 'unknown':
      return readEffect(n.effect)?.state === 'unknown' ? { notice: n, asks: { what: 'unknown' } } : undefined;
    case 'failed':
      return isStillSo(n) ? { notice: n, asks: { what: 'failed' } } : undefined;
    case 'source': {
      const state = sourceState(n.source);
      return state === 'denied' || state === 'failed' ? { notice: n, asks: { what: 'source' } } : undefined;
    }
    case 'nudge':
      // A nudge goes out by itself (showNudge). One asked for here is taken for one that waits for a pause.
      return { notice: n, asks: { what: 'nudge', channel: 'break' } };
    case 'digest':
    case 'mission':
      return { notice: n, asks: { what: n.what } };
  }
}

/** The events with others now and of late, as the calendar source last saw them: none when it is off. */
export interface Meetings {
  /** When the one that goes on now ends. */
  until?: number;
  /** When the last one ended. */
  over?: number;
}

export function meetingsAt(now: number): Meetings {
  const agenda = agendaNow({ from: now - 24 * HOUR_MS, to: now + 1 });
  if (!agenda) return {};
  // isBusyAt at its own start: an event with others, which the owner said yes to.
  const withOthers = agenda.meetings.filter((m) => isBusyAt([m], m.start));
  const latest = (ends: number[]) => (ends.length ? Math.max(...ends) : undefined);
  const until = latest(withOthers.filter((m) => m.start <= now && now < m.end).map((m) => m.end));
  const over = latest(withOthers.filter((m) => m.end <= now).map((m) => m.end));
  return { ...(until !== undefined && { until }), ...(over !== undefined && { over }) };
}

/** What the gate goes by at one moment. */
export interface GateAt {
  config: Config;
  now: number;
  /** Undefined where no app runs (`quail keep`). */
  presence?: Presence;
  meetings: Meetings;
}

/** The moment as wayOf reads it. `told` is read anew each time, so the notices of one pass count against each other. */
export function momentOf({ config, now, meetings }: GateAt): Moment {
  return {
    now,
    // wayOf doesn't read it; the summary's own runner does.
    digestAt: now,
    ...(quietAt(config, now) && { quietUntil: quietEnds(config, now) }),
    ...(meetings.until !== undefined && { meetingUntil: meetings.until }),
    told: toldSince(now),
    perDay: NUMBERS.nudges.day,
  };
}

/** Whether a notice that something waits went up within the last 10 minutes. Either way, for a clock set back. */
function waitingSaidLately(now: number): boolean {
  const last = lastNotice('waiting');
  const wasShown = last?.way === 'sound' || last?.way === 'silent';
  return wasShown && last.went !== undefined && Math.abs(now - last.went) < WAITING_AGAIN_MS;
}

/** What comes of a waiting row now. */
export type Decision = 'drop' | 'wait' | { way: Exclude<Way, 'wait'>; counts: boolean; notice: AssistantNotice };

/**
 * What comes of one waiting row. `bar` is the menu bar's line with Stop, which lists every held act whose notice went
 * there (heldInBar), so a `bar` is always listed while the app runs. Where there is no app (no presence) there is no
 * menu bar either, so it is a notification without sound. A held act is never `wait` or `summary`: wayOf lets it
 * past the quiet hours and the day's limit, since it goes out unless the owner stops it.
 */
export function decide(row: NoticeRow, at: GateAt): Decision {
  let so: ReturnType<typeof stillSo>;
  try {
    so = stillSo(row.notice, at.now);
  } catch (e) {
    // An act that can't be judged may still go out, so the owner hears of it, as of one on trial at night.
    if (row.notice.what === 'held') return { way: 'silent', counts: true, notice: row.notice };
    throw e;
  }
  if (!so) return 'drop';
  if (so.notice.what === 'waiting' && waitingSaidLately(at.now)) return 'wait';
  const between = atBreak({
    ...{ now: at.now, presence: at.presence, since: row.made },
    ...{ inMeeting: at.meetings.until !== undefined, meetingOver: at.meetings.over },
  });
  const said = wayOf(so.asks, momentOf(at), between);
  const way = said === 'bar' && at.presence === undefined ? 'silent' : said;
  if (way === 'wait') return 'wait';
  return { way, counts: counts(so.asks, way), notice: so.notice };
}

type Gate = Pick<KeeperParts, 'show'> & { at(): GateAt };

/** Whether a waiting row could go out now, or is no longer so: then the runner `nudges` has the job `notices`. */
export function anyToTell(at: GateAt): boolean {
  return openNotices().some((row) => {
    try {
      return decide(row, at) !== 'wait';
    } catch {
      // The job finds it again, and leaves it.
      return false;
    }
  });
}

/**
 * Does what the gate says with every waiting row: drops what is no longer so, writes how the rest goes out, and only
 * then has the app show it. A row that can't be judged waits; one the app couldn't show is no interruption. Gives the
 * line for the log, which names nothing.
 */
export function tellNotices(gate: Gate): string {
  const tally = { shown: 0, quiet: 0, dropped: 0, unread: 0 };
  for (const row of openNotices()) {
    const at = gate.at();
    let d: Decision;
    try {
      d = decide(row, at);
    } catch {
      tally.unread++;
      continue;
    }
    if (d === 'wait') continue;
    if (d === 'drop') {
      if (dropNotice(row.id)) tally.dropped++;
      continue;
    }
    if (!endNotice(row.id, { way: d.way, counts: d.counts, now: at.now })) continue;
    if (d.way !== 'sound' && d.way !== 'silent') {
      tally.quiet++;
      continue;
    }
    try {
      gate.show(d.notice, d.way, row.id);
      tally.shown++;
    } catch {
      refuseNotice(row.id);
    }
  }
  return toldLine(tally);
}

function toldLine({ shown, quiet, dropped, unread }: Record<'shown' | 'quiet' | 'dropped' | 'unread', number>): string {
  const parts = [
    `${shown} shown`,
    ...(quiet ? [`${quiet} for the menu bar or the summary`] : []),
    ...(dropped ? [`${dropped} no longer so`] : []),
    ...(unread ? [`${unread} that could not be read`] : []),
  ];
  return `Notifications: ${parts.join(', ')}.`;
}
