import { leftSaid, whenSaid } from '../../src/autonomy/said';
import type { AssistantView, EffectView } from '../../src/interaction/assistant';

/**
 * What the Assistant page works out before it draws anything: the time left on what goes out, the buttons of a card in
 * their order, which rows stand together, and when a text is folded. Pure, so a test can call each one
 * (docs/superpowers/specs/2026-12-27-assistant/spec-autonomy.md, 7.4 and 8.2).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A text over this many lines is folded, and a yes to it waits until it was opened (core 16.4). */
export const FOLD_AT = 20;

const two = (n: number) => String(n).padStart(2, '0');

/** "09:41", on this device's clock face: the moment itself is the engine's. */
export const clockOf = (at: number): string => {
  const d = new Date(at);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** "2026-12-29", the day of `at` here, as whenSaid() reads it. */
const dayKey = (at: number): string => {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

/** A moment as a card names it: "09:41" today, "Friday 1 January 2027, 09:31" on another day. */
export function momentSaid(at: number, now: number): string {
  if (dayKey(at) === dayKey(now)) return clockOf(at);
  return whenSaid(`${dayKey(at)} ${clockOf(at)}`) ?? clockOf(at);
}

/**
 * When a held one goes out, said once: "Goes out at 09:41" today, "Goes out Tuesday 29 December 2026, 08:00" on another
 * day. It is the line's own text for a screen reader, which would hear nothing useful in a clock that ticks.
 */
export function goesOutAt(due: number | undefined, now: number): string {
  if (due === undefined) return 'Waits until you are back';
  return dayKey(due) === dayKey(now) ? `Goes out at ${clockOf(due)}` : `Goes out ${momentSaid(due, now)}`;
}

/**
 * The engine's clock now: AssistantView.now, and what the page's steady clock (performance.now()) says has passed since
 * that view came at `cameAt`. A page's own wall clock may be off, so nothing the page sends the engine is by it.
 */
export const engineNow = (viewNow: number, cameAt: number, at: number = performance.now()): number =>
  viewNow + Math.max(0, at - cameAt);

/**
 * The time left on a held one, by the engine's clock: `viewNow` is AssistantView.now, and `since` how long ago, by the
 * page's own steady clock (performance.now()), the view came. A page whose wall clock is off, or that slept, is right
 * again once it has read the view anew. Under an hour it ticks ("Goes out in 9:42"); at 0:00 it says it goes now, which
 * can show for as long as the keeper takes to claim the row.
 */
export function countdown(due: number | undefined, viewNow: number, since: number): string {
  if (due === undefined) return 'Waits until you are back';
  const now = viewNow + Math.max(0, since);
  const left = due - now;
  if (left <= 0) return 'Going out now.';
  if (left < HOUR) return `Goes out in ${leftSaid(left)}`;
  return goesOutAt(due, now);
}

/** Whether the countdown of `due` ticks once a second at `now`: under an hour, and not over. */
export const ticks = (due: number | undefined, now: number): boolean =>
  due !== undefined && due - now > 0 && due - now < HOUR;

/** What a press on a card does, by name. */
export type CardPress =
  | 'yes'
  | 'fromNowOn'
  | 'change'
  | 'no'
  | 'stop'
  | 'sendNow'
  | 'settled'
  | 'notSettled'
  | 'undo'
  | 'wrong'
  | 'allow'
  | 'again';

export interface CardButton {
  press: CardPress;
  label: string;
  /** The first is the card's own answer; a second-rank one is never the first thing the eye lands on. */
  rank: 'primary' | 'secondary';
}

/** The kinds that go out to somebody: whether one happened is looked up in Sent, not in an app. */
const GOES_OUT = /^(mail\.send|mail\.sendFiles|message\.send|event\.invite)$/;

/** The two answers to "Did this happen?", worded by kind (spec-autonomy 8.2). */
export const settleWords = (kind: string): [yes: string, no: string] =>
  GOES_OUT.test(kind) ? ['It went out', "It didn't"] : ['It is there', "It isn't"];

/** What a card says over those two answers. */
export const settleAsks = (kind: string): string =>
  GOES_OUT.test(kind)
    ? 'Quail was stopped while it was sending this. Look in Sent, then say.'
    : 'Quail was stopped while it was doing this. Look whether it is there, then say.';

/**
 * A card's buttons, in the order of core 16.4, from what the desk says can be done (`can`). A standing yes is given in
 * Quail on the Mac alone (`atTheMac`): elsewhere neither "Do it, and from now on" nor "Let quail do this by itself" is
 * there, and the engine would refuse them all the same.
 */
export function cardButtons(v: Pick<EffectView, 'state' | 'can' | 'kind' | 'offer'>, atTheMac: boolean): CardButton[] {
  const can = new Set(v.can);
  const grants = can.has('fromNowOn') && atTheMac && v.offer !== undefined;
  const b = (press: CardPress, label: string, rank: CardButton['rank'] = 'secondary'): CardButton => ({
    press,
    label,
    rank,
  });
  switch (v.state) {
    case 'waiting':
      return [
        ...(can.has('answer') ? [b('yes', 'Do it', 'primary')] : []),
        ...(grants ? [b('fromNowOn', 'Do it, and from now on')] : []),
        ...(can.has('change') ? [b('change', 'Change it')] : []),
        ...(can.has('answer') ? [b('no', 'No')] : []),
      ];
    case 'held':
      return [
        ...(can.has('takeBack') ? [b('stop', 'Stop', 'primary')] : []),
        ...(can.has('sendNow') ? [b('sendNow', 'Send now')] : []),
      ];
    case 'unknown': {
      if (!can.has('settle')) return [];
      const [yes, no] = settleWords(v.kind);
      return [b('settled', yes), b('notSettled', no)];
    }
    case 'done':
      return [
        ...(can.has('takeBack') ? [b('undo', 'Undo')] : []),
        ...(can.has('wrong') ? [b('wrong', 'This was wrong')] : []),
        ...(grants ? [b('allow', 'Let quail do this by itself')] : []),
      ];
    case 'failed':
    case 'expired':
    case 'stopped':
      return can.has('again') ? [b('again', 'Ask again')] : [];
    default:
      return [];
  }
}

/** The presses that say yes to what the card shows: none of them before a folded text was opened. */
export const SAYS_YES: ReadonlySet<CardPress> = new Set(['yes', 'fromNowOn', 'change', 'sendNow']);

/**
 * Rows that stand together: neighbours of one conversation, which is one background run or one chat. A row of no
 * conversation stands alone.
 */
export function groupedByRun(rows: readonly EffectView[]): EffectView[][] {
  const groups: EffectView[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last && row.sessionUid !== undefined && last[0].sessionUid === row.sessionUid) last.push(row);
    else groups.push([row]);
  }
  return groups;
}

/** How long a text is, and whether the card folds it under "Show all 64 lines". */
export function foldedBody(body: string): { lines: number; folded: boolean } {
  const lines = body.split('\n').length;
  return { lines, folded: lines > FOLD_AT };
}

/** The label of a day of receipts: "Today", "Yesterday", or "Monday 28 December 2026". */
export function dayLabel(at: number, now: number): string {
  if (dayKey(at) === dayKey(now)) return 'Today';
  if (dayKey(at) === dayKey(now - 24 * HOUR)) return 'Yesterday';
  return whenSaid(dayKey(at)) ?? dayKey(at);
}

/** Receipts under the day they changed on, in the order they came (the newest first). */
export function byDay(rows: readonly EffectView[], now: number): { day: string; rows: EffectView[] }[] {
  const days: { day: string; rows: EffectView[] }[] = [];
  for (const row of rows) {
    const day = dayLabel(row.at, now);
    const last = days.at(-1);
    if (last?.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return days;
}

/** The rows of a group that Undo all takes back, the newest first. */
export const undoable = (rows: readonly EffectView[]): EffectView[] =>
  rows.filter((r) => r.state === 'done' && r.can.includes('takeBack')).sort((a, b) => b.id - a.id);

/** What came of Undo all: "Put back 3 of 4.", then each reason one wasn't, once. */
export function undoAllSaid(results: readonly { put: boolean; text: string }[]): string {
  const put = results.filter((r) => r.put).length;
  const why = [...new Set(results.filter((r) => !r.put).map((r) => r.text))];
  return [`Put back ${put} of ${results.length}.`, ...why].join(' ');
}

type Field = NonNullable<EffectView['fields']>[number];

/** What "Change it" sends: the fields the owner changed, each as its argument; or the first that can't be read. */
export function editOf(
  fields: readonly Field[],
  typed: Readonly<Record<string, string>>,
): { edit: Record<string, unknown> } | { problem: { name: string; text: string } } {
  const edit: Record<string, unknown> = {};
  for (const { name, label, type, value } of fields) {
    const text = typed[name] ?? value;
    if (text === value) continue;
    if (type === 'minutes') {
      if (!/^\d{1,6}$/.test(text.trim()) || Number(text) < 1)
        return { problem: { name, text: `${label}: write it in minutes, such as 45.` } };
      edit[name] = Number(text);
    } else if (type === 'inputs') {
      try {
        edit[name] = JSON.parse(text);
      } catch {
        return { problem: { name, text: `${label}: write it as JSON, as it was.` } };
      }
    } else edit[name] = text;
  }
  return { edit };
}

/** When a pause the owner chose ends, by the engine's clock: undefined is until they say. Tomorrow is at 8:00. */
export function pauseUntil(choice: 'hour' | 'tomorrow' | 'untilISay', now: number): number | undefined {
  if (choice === 'hour') return now + HOUR;
  if (choice === 'untilISay') return undefined;
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 8, 0).getTime();
}

const RECORDS: Record<AssistantView['recording'][number], string> = {
  screen: 'your screen',
  demonstration: 'what you show it',
  call: 'a call',
  live: 'a talk with you',
};

/** "Quail is recording your screen.", while something records; undefined while nothing does. */
export function recordingSaid(recording: AssistantView['recording']): string | undefined {
  if (!recording.length) return undefined;
  const what = recording.map((r) => RECORDS[r]);
  const all = what.length < 2 ? what[0] : `${what.slice(0, -1).join(', ')} and ${what.at(-1)}`;
  return `Quail is recording ${all}.`;
}

/** The number beside Assistant in the sidebar: what waits for the owner (core 16.4). */
export const waitingCount = (v: Pick<AssistantView, 'waiting' | 'questions' | 'unknown'>): number =>
  v.waiting.length + v.questions.length + v.unknown.length;

/** Whether there is anything at all for the page's parts above What quail did. */
export const hasOpenRows = (v: Pick<AssistantView, 'waiting' | 'questions' | 'unknown' | 'held'>): boolean =>
  v.waiting.length + v.questions.length + v.unknown.length + v.held.length > 0;

/** What the page says while it has nothing to show. */
export const NOTHING_YET = 'Nothing yet. When Quail wants to do something for you, it asks here first.';
