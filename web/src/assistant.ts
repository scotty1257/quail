import { NUMBERS } from '../../src/autonomy/numbers';
import { type GrantDraft, widened } from '../../src/autonomy/offer';
import { leftSaid, whenSaid } from '../../src/autonomy/said';
import { STARTERS, type Starter } from '../../src/autonomy/starters';
import { daySaid, grantSentence } from '../../src/autonomy/words';
import type {
  AssistantView,
  EffectView,
  GrantView,
  OutcomeView,
  SourceView,
  StarterView,
} from '../../src/interaction/assistant';
import { PINS_FROM } from '../../src/mail/address';

/**
 * What the Assistant page works out before it draws anything: the time left on what goes out, the buttons of a card in
 * their order, which rows stand together, when a text is folded, the sentence of a standing yes at a place, and the
 * lines of what quail may do, looks at, shares and spends. Pure, so a test can call each one
 * (docs/superpowers/specs/2026-12-27-assistant/spec-autonomy.md, 5, 7.4 and 8.2).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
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
  // A planned one waits after a sleep, in a pause, and for the mail source to look.
  if (due <= now - MINUTE) return 'Goes out as soon as Quail can';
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
 * again once it has read the view anew. Under an hour it ticks ("Goes out in 9:42"); at 0:00 it says it goes now, for the
 * minute the keeper may take to claim the row.
 */
export function countdown(due: number | undefined, viewNow: number, since: number): string {
  if (due === undefined) return 'Waits until you are back';
  const now = viewNow + Math.max(0, since);
  const left = due - now;
  if (left <= 0 && left > -MINUTE) return 'Going out now.';
  if (left > 0 && left < HOUR) return `Goes out in ${leftSaid(left)}`;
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

// What it does by itself (spec-autonomy 5.1 and 6)

/** A standing yes as the draft it was given from: what widened() compares a new one with and adds to it. */
const draftOf = (g: GrantView): GrantDraft => ({
  ...{ kind: g.kind, scope: g.scope, from: g.from, mayTell: [...g.mayTell] },
  ...{ perDay: g.perDay, expires: g.expires, mission: g.mission ?? null },
});

/** Whether a mail from this domain proves the person who wrote it, as the desk's sentences say it. */
const pins = (domain: string): boolean => PINS_FROM.includes(domain);

/** Quail's own folder, which no starter with a place writes to. */
const NOWHERE: Parameters<Starter['grants']>[1]['own'] = { files: '', folders: [] };

/**
 * What a starter at the place the owner chose gives, in the words they agree to: the desk's sentence of each standing
 * yes, a line each, with all that the live one at the same place allows (widened) and the day that one was given. Or why
 * it gives nothing there. The page shows and sends this; the desk works it out again from its own rows, and where it
 * reads otherwise, nothing is given and the page shows the desk's sentence to read instead.
 */
export function starterSaid(
  s: StarterView,
  place: string,
  live: readonly GrantView[],
  now: number,
): { said: string } | { problem: string } {
  if (s.problem) return { problem: s.problem };
  // One without a place has its sentence from the desk, which knows the folders it names.
  if (!s.place) return s.gives ? { said: s.gives } : { problem: 'Quail does this by itself already.' };
  const starter = STARTERS.find(({ name }) => name === s.name);
  if (!starter) return { problem: "Quail can't do that yet." };
  const label = s.place.label.toLowerCase();
  if (!place.trim()) return { problem: s.place.typed ? `Write ${label} first.` : `Choose a ${label} first.` };
  if (!s.place.typed && !s.place.choices.includes(place))
    return { problem: `Quail has not seen a ${label} of that name. Choose one of the list.` };
  // The owner's address only says that mail is set up, which `problem` says otherwise. No draft at a place names it.
  const given = starter.grants(place, { now, own: NOWHERE, address: 'set up' });
  if ('problem' in given) return given;
  if (!given.length) return { problem: 'Quail asks each time here.' };
  const lines = given.map((d) => {
    const old = live.find((g) => !g.ended && g.kind === d.kind && g.scope === d.scope && g.mission === undefined);
    return grantSentence(widened(d, old && draftOf(old)), { home: '', pins, replaces: old?.made });
  });
  return { said: lines.join('\n') };
}

/** How long before its end a standing yes can be kept. */
const AROUND_ITS_END_MS = NUMBERS.days.around * DAY;

/** Whether a standing yes ends soon enough to be kept for longer (Keep it). One of a mission ends with the mission. */
export const mayKeep = (g: GrantView, now: number): boolean =>
  !g.ended && g.mission === undefined && g.expires - now <= AROUND_ITS_END_MS;

/** "at 09:41" today, "on Friday 1 January 2027, 09:31" on another day. */
const atOrOn = (at: number, now: number): string =>
  dayKey(at) === dayKey(now) ? `at ${clockOf(at)}` : `on ${momentSaid(at, now)}`;

/** The lines under a standing yes's title: how far it is trusted, what it did, and until when. */
export function grantLines(g: GrantView, now: number): string[] {
  const stage = g.stage && `${g.stage}.${g.trialWhy ? ` ${g.trialWhy}` : ''}`;
  const times = g.used === 1 ? 'once' : `${g.used} times`;
  const last = g.lastUsed === undefined ? '' : `, the last ${atOrOn(g.lastUsed, now)}`;
  const used = g.used ? `It has done this ${times}, ${g.usedToday} today${last}.` : 'It has not done this yet.';
  const end =
    g.mission !== undefined
      ? 'It ends with its mission.'
      : `${mayKeep(g, now) ? 'Ends on' : 'Until'} ${daySaid(g.expires)}.`;
  return [stage, used, end].filter((line): line is string => Boolean(line));
}

/** "Ended today: You said one was wrong.", for one that ended in the last 14 days. */
export function endedSaid(g: GrantView, now: number): string {
  const at = g.ended?.at ?? g.expires;
  const day = dayLabel(at, now);
  const when = day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : `on ${daySaid(at)}`;
  return `Ended ${when}: ${g.ended?.why ?? 'Its time was up.'}`;
}

// What it looks at, shares and spends (core 16.4, parts 8 to 10)

const HEALTH: Record<SourceView['state'], string> = {
  starting: 'Starting.',
  ok: 'Working.',
  limited: 'Quail can read only some of it.',
  denied: "macOS doesn't let Quail read it. Allow it in System Settings, under Privacy & Security.",
  offline: "Quail can't reach it now.",
  failed: "Quail can't read it now.",
};

/** How a source is: off, or its health with what to do about it, and when quail last looked. */
export function sourceSaid(s: SourceView, now: number): string {
  if (!s.on) return 'Quail does not look here.';
  const looked = s.looked === undefined ? '' : ` Last looked ${atOrOn(s.looked, now)}.`;
  return `${s.said ?? HEALTH[s.state]}${looked}`;
}

const ANSWERED: Record<NonNullable<OutcomeView['say']>, string> = {
  yes: 'You said yes.',
  here: 'You said yes, only with the model on this Mac.',
  no: 'You said no.',
};

/** What the owner answered to a question of setup. */
export const answeredSaid = ({ say }: Pick<OutcomeView, 'say'>): string => (say ? ANSWERED[say] : 'Not answered yet.');

type Shared = SourceView['shared'][number];

/** The kinds of the owner's data a model may get, once each, as the sources hold them. */
export function sharedKinds(sources: readonly SourceView[]): Shared[] {
  const kinds = new Map<Shared['kind'], Shared>();
  for (const { shared } of sources) for (const one of shared) if (!kinds.has(one.kind)) kinds.set(one.kind, one);
  return [...kinds.values()];
}

const KIND_LABELS: Partial<Record<Shared['kind'], string>> = {
  calendar: 'Your calendar and reminders',
  mail: 'Your mail',
};

/** "Your mail": the switch of a kind under Sharing. */
export const kindLabel = (kind: Shared['kind']): string => KIND_LABELS[kind] ?? `Your ${kind}`;

/** The line over the switches of Sharing: whether what the assistant's model reads leaves the Mac. */
export const sharingSaid = ({ name, hosted }: AssistantView['model']): string =>
  hosted
    ? `Your assistant model is ${name}, which is not on this Mac.`
    : `Your assistant model is ${name}, on this Mac: nothing of yours leaves it.`;

const dollars = (n: number): string => `$${n.toFixed(2)}`;

/** "$0.42 of $3.00 today.", and how many requests did not say their price. */
export function spendingSaid({ today, most, unknown }: AssistantView['spending']): string {
  const spent = `${dollars(today)} of ${dollars(most)} today.`;
  if (!unknown) return spent;
  const which =
    unknown === 1 ? 'One request did not say what it cost.' : `${unknown} requests did not say what they cost.`;
  return `${spent} ${which}`;
}

/** Whether Spending has anything to say: a model that isn't on this Mac costs money, one that is costs none. */
export const hasSpending = (v: Pick<AssistantView, 'model' | 'spending'>): boolean =>
  v.model.hosted || v.spending.today > 0 || v.spending.unknown > 0;

// Setup (core 16.4)

/** The sentence beside the model, as `quail assistant setup` says it (core 10.2). */
export const modelSaid = ({ name, hosted }: AssistantView['model']): string =>
  hosted
    ? `It works with ${name}: within a minute, also while you work.`
    : `It works with ${name} on this Mac: free, and nothing leaves it. Quail works while you don't use it.`;

/** The last line of setup. */
export const EVERYTHING_ELSE =
  'For everything else Quail asks. When you have said yes a few times, it offers to stop asking.';

/** The answers to a question of setup. "Only with the model on this Mac" is there only while the model isn't. */
export function setupChoices(hosted: boolean): { say: NonNullable<OutcomeView['say']>; label: string }[] {
  return [
    { say: 'yes', label: 'Yes' },
    ...(hosted ? [{ say: 'here' as const, label: 'Only with the model on this Mac' }] : []),
    { say: 'no', label: 'No' },
  ];
}

/**
 * What the owner read of a question when they answer it, a line each: the question, which says where their data goes,
 * and the sentence of each standing yes it gives. The desk gives nothing they did not read (Desk.setUp).
 */
export const setupRead = ({ asks, gives }: Pick<OutcomeView, 'asks' | 'gives'>): string =>
  [asks, gives].filter(Boolean).join('\n');

/** What keeps Turn on away: for each question answered with a yes, what is missing for it to do anything. */
export const lacking = (v: Pick<AssistantView, 'outcomes'>): string[] => v.outcomes.flatMap((o) => o.missing ?? []);
