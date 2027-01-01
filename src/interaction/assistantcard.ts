import wrapAnsi from 'wrap-ansi';
import type { EffectShown, FileShown } from '../autonomy/effect';
import { clockSaid, LOOKS_LATER, leftSaid, minutesSaid } from '../autonomy/said';
import { daySaid } from '../autonomy/words';
import { tildify } from '../util/format';
import { inOneLine, writtenOut } from '../util/text';
import type { AssistantView, EffectView, GrantView, OfferView, QuestionView } from './assistant';

/**
 * What /assistant and `quail assistant` both print about what quail does by itself, as plain text. The owner says yes to
 * what they read here, so nothing of a card is left out or cut, and what can't be seen in it is written out. Other
 * people's words are set in from the left: a line that starts at the edge is quail's own. Whoever draws it keeps that true
 * of a line that is too long for the screen (wrapped).
 */

const IN = '  ';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const setIn = (text: string, by = IN): string =>
  text
    .split('\n')
    .map((line) => (line ? by + line : line))
    .join('\n');

/** The furthest that anything here is set in by quail. What is further in is that text's own. */
const FURTHEST = 2 * IN.length;

/**
 * A text of this file in rows of at most `width` columns. A line that goes on is set in further than it began, so that no
 * part of it looks like a line of quail's own, nor like a new line of a command. Without a width, as for a pipe, each line
 * stays whole.
 */
export function wrapped(text: string, width: number | undefined): string {
  if (!width) return text;
  return text
    .split('\n')
    .map((line) => {
      const begins = ' '.repeat(Math.min(line.search(/[^ ]|$/), FURTHEST));
      const room = Math.max(1, width - begins.length - IN.length);
      const rows = wrapAnsi(line.slice(begins.length), room, { hard: true, trim: false }).split('\n');
      return begins + rows.join(`\n${begins}${IN}`);
    })
    .join('\n');
}

/** The parts that there are, with a blank line between two. */
const apart = (...parts: (string | undefined)[]): string => parts.filter(Boolean).join('\n\n');
const lines = (...parts: (string | undefined | false)[]): string => parts.filter(Boolean).join('\n');

/** The first letter small, for a sentence that goes on after something else. */
const goingOn = (sentence: string): string => sentence.charAt(0).toLowerCase() + sentence.slice(1);

/** A name that stands in a list, a title or a question, on its one line. */
export const titleOf = ({ shown }: Pick<EffectView, 'shown'>): string => inOneLine(shown.title);

// A card, whole

const sizeSaid = (bytes: number): string =>
  bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;

const folderOf = (path: string): string => tildify(path.slice(0, path.lastIndexOf('/')) || '/');

const fileRow = ({ name, path, size }: FileShown) => ({
  label: 'File',
  value: `${name}, ${sizeSaid(size)}, in ${folderOf(path)}`,
});

function rowsSaid({ rows, files = [] }: EffectShown): string {
  const all = [...rows, ...files.map(fileRow)].map(({ label, value }) => [inOneLine(label), inOneLine(value)]);
  const width = Math.max(0, ...all.map(([label]) => label.length));
  return all.map(([label, value]) => `${IN}${label.padEnd(width)}   ${value}`.trimEnd()).join('\n');
}

/** How a text file begins, under the name of it. Somebody else chose that name, so it doesn't start the line. */
const startSaid = ({ name, start }: FileShown): string | undefined =>
  start === undefined
    ? undefined
    : `The file ${inOneLine(name)} begins:\n${setIn(writtenOut(start, { prose: true }), IN.repeat(2))}`;

/**
 * All of what would be done, or was: its lines, its whole text, and the files that go along. The approval box of a
 * chat shows it too, so that a card reads the same there as under /assistant.
 */
export const shownSaid = (shown: EffectShown): string =>
  apart(
    rowsSaid(shown),
    shown.body && setIn(writtenOut(shown.body, { prose: true })),
    ...(shown.files ?? []).map(startSaid),
  );

const said = (label: string, words: string | undefined) => (words ? `${label}: ${inOneLine(words)}` : undefined);

const aside = (sentence: string | undefined) => (sentence ? inOneLine(sentence) : undefined);

/** Why it asks, was put off or went wrong, with the word that is typed where that names a button. */
const whyOf = ({ id, why }: EffectView, how: string): string | undefined => why && inTerminal(why, how, id);

/** Whose words led to it, and what quail did not know. */
const ledSaid = ({ because, leftOut }: EffectView, how: string): string =>
  lines(said('Because of', because.join('; ')), aside(leftOut && inTerminal(leftOut, how)));

/** Why a card asks, and what a standing yes for it would be. */
const askingSaid = (e: EffectView, how: string): string =>
  apart(
    lines(said('Quail asks because', whyOf(e, how)), ledSaid(e, how), aside(e.heed)),
    lines(said('From now on', e.offer), aside(e.stillAsks), aside(e.noOffer)),
  );

/** When a held one goes out: "at 14:32, in 6:12". */
export function goesOut({ due }: Pick<EffectView, 'due'>, now: number): string {
  if (due === undefined) return 'once you are back at your Mac';
  // One planned for a time waits after a sleep, in a pause, and for the mail source to look.
  if (due <= now - MINUTE) return 'as soon as quail can';
  if (due <= now) return 'in a moment';
  const at = `at ${clockSaid(due, now)}`;
  return due - now < HOUR ? `${at}, in ${leftSaid(due - now)}` : at;
}

/** Over what a quail is at, or was stopped in the middle of: from its row nobody can tell which. */
const BEGUN = 'Begun, with no end yet';

/**
 * What became of it: "Added to the list Quail: Milk", "Not done: Send a mail to Ana. The line went dead." `how`: the
 * command, as it is typed here.
 */
export function cameOfIt(e: EffectView, how: string): string {
  const title = titleOf(e);
  const reason = whyOf(e, how);
  const why = reason ? ` ${inOneLine(reason)}` : '';
  switch (e.state) {
    case 'done':
      return e.receipt ? inOneLine(e.receipt) : `Done: ${title}.`;
    case 'undone':
      return `Put back: ${title}.`;
    case 'stopped':
      return `Stopped: ${title}.`;
    case 'failed':
    case 'expired':
      return `Not done: ${title}.${why}`;
    case 'declined':
      return `You said no: ${title}.`;
    case 'edited':
      return `You changed it: ${title}.`;
    case 'sending':
      return `${BEGUN}: ${title}. ${LOOKS_LATER}`;
    case 'held':
      return `It has your yes and waits: ${title}.`;
    case 'waiting':
      return `It waits for your answer: ${title}.`;
    case 'unknown':
      return `Quail can't tell whether this was done: ${title}.${why}`;
  }
}

function standsSaid(e: EffectView, now: number, how: string): string {
  if (e.state === 'waiting') return askingSaid(e, how);
  if (e.state === 'held')
    return lines(`It goes out ${goesOut(e, now)}.`, aside(whyOf(e, how)), aside(e.decided), ledSaid(e, how));
  return lines(cameOfIt(e, how), decidedLine(e, now), ledSaid(e, how));
}

/** All of a card, a held act or a receipt but its title. `how`: the command, as it is typed here. */
export const cardBody = (e: EffectView, now: number, how: string): string =>
  apart(shownSaid(e.shown), standsSaid(e, now, how));

/** The same with its title over it. */
export const cardText = (e: EffectView, now: number, how: string): string => `${titleOf(e)}\n${cardBody(e, now, how)}`;

/** How long something goes on before the owner hears of it. */
export const A_MOMENT_MS = 1_000;

/**
 * What the owner hears of an act that isn't over in a moment. `ms`: how long it may take. The few seconds in that for
 * stopping it are left out, so that a command's limit is the one on its card. `stops`: what would end it halfway.
 */
export function workingOn(ms: number, stops: string): string {
  const most = minutesSaid(Math.max(1, Math.round(ms / MINUTE)));
  return `Quail is working on it. This can take up to ${most}. ${stops} stops it, and then you have to look whether it was done.`;
}

/**
 * Whether a card still says what the owner read: what would be done, why it asks, and what a standing yes for it would be.
 * When it doesn't, they read it again before their yes counts.
 */
export const isSameCard = (a: EffectView, b: EffectView): boolean =>
  a.digest === b.digest && a.why === b.why && a.offer === b.offer;

/** A question of quail's. A model wrote it, after it had read other people's words, so it doesn't start the line. */
export const asksSaid = ({ text }: Pick<QuestionView, 'text'>): string => `Quail asks: ${inOneLine(text)}`;

// Lists

/** Who said yes, and when: "You, in a terminal · 14:32". */
const decidedLine = (e: EffectView, now: number): string =>
  [aside(e.decided), clockSaid(e.at, now)].filter(Boolean).join(' · ');

/**
 * What became of one, who said yes and when, and how to take it back: "undo: /assistant back 41". `how`: the command, as
 * it is typed here.
 */
export function receiptParts(e: EffectView, now: number, how: string): { came: string; by: string; undo?: string } {
  const undo = e.can.includes('takeBack') ? { undo: `${how} back ${e.id}` } : {};
  return { came: cameOfIt(e, how), by: decidedLine(e, now), ...undo };
}

/** Over the standing yeses that quail offers to work with. */
export const OFFERS = 'Quail could stop asking';

/** One thing in the list of what waits and what goes out, by its number. */
export interface ListedRow {
  id: number;
  title: string;
  hint: string;
}
export interface Listed {
  what: 'waiting' | 'question' | 'unknown' | 'begun' | 'held' | 'offer';
  heading: string;
  rows: ListedRow[];
}

const effectsIn = (list: readonly EffectView[], hint: (e: EffectView) => string): ListedRow[] =>
  list.map((e) => ({ id: e.id, title: titleOf(e), hint: hint(e) }));

const questionRow = ({ id, text, until }: QuestionView, now: number): ListedRow => ({
  ...{ id, title: inOneLine(text), hint: `until ${clockSaid(until, now)}` },
});

const offerRow = ({ from, said, record }: OfferView): ListedRow => ({
  ...{ id: from.effect, title: inOneLine(said), hint: inOneLine(record) },
});

/**
 * Everything that waits for the owner, what is being done and goes out, and what quail offers to stop asking about.
 * `begun`: the rows that have no end yet, which the view doesn't have. `how`: the command, as it is typed here.
 */
export function waitingLists(v: AssistantView, begun: readonly EffectView[], how: string): Listed[] {
  const why = (e: EffectView) => inOneLine(whyOf(e, how) ?? '');
  const all: Listed[] = [
    {
      ...{ what: 'waiting', heading: 'Waiting for you' },
      rows: effectsIn(v.waiting, (e) => (e.why ? `asks: ${why(e)}` : '')),
    },
    { what: 'question', heading: 'Questions', rows: v.questions.map((q) => questionRow(q, v.now)) },
    { what: 'unknown', heading: 'Did this happen?', rows: effectsIn(v.unknown, why) },
    {
      what: 'begun',
      heading: BEGUN,
      rows: effectsIn(begun, (e) => `begun at ${clockSaid(e.at, v.now)}. ${LOOKS_LATER}`),
    },
    { what: 'held', heading: 'Going out', rows: effectsIn(v.held, (e) => goesOut(e, v.now)) },
    { what: 'offer', heading: OFFERS, rows: v.offers.map(offerRow) },
  ];
  return all.filter(({ rows }) => rows.length > 0);
}

/** "Assistant: working. Quail last looked at your mail 2 minutes ago." `how`: the command, as it is typed here. */
export const statusLine = (v: AssistantView, how: string): string =>
  `Assistant: ${goingOn(inTerminal(inOneLine(v.status), how))}`;

// Standing yeses

/** How a standing yes stands: "On trial, 2 of 5", why again, and whether the owner should look at it. */
const stageLine = ({ stage, trialWhy }: GrantView) =>
  stage && `${inOneLine(stage)}.${trialWhy ? ` ${inOneLine(trialWhy)}` : ''}`;

const usedSaid = ({ used, usedToday }: GrantView): string =>
  used ? `It has done this ${used === 1 ? 'once' : `${used} times`}, ${usedToday} today.` : 'It has not done this yet.';

/** All of a standing yes: the sentence the owner agreed to, how it stands, and when it ends or why it ended. */
export const grantBody = (g: GrantView): string =>
  apart(
    inOneLine(g.said),
    lines(
      stageLine(g),
      usedSaid(g),
      g.ended ? `Ended on ${daySaid(g.ended.at)}: ${inOneLine(g.ended.why)}` : `Until ${daySaid(g.expires)}.`,
      aside(g.takenBack),
    ),
  );

/** A standing yes on the one line it has in a list, after its title. */
export const grantHint = (g: GrantView): string =>
  g.ended
    ? `ended on ${daySaid(g.ended.at)}: ${inOneLine(g.ended.why)}`
    : [g.stage, g.takenBack ?? `until ${daySaid(g.expires)}`].filter(Boolean).join(' · ');

export const offerBody = ({ said, stillAsks, record, covers }: OfferView): string =>
  apart(inOneLine(said), inOneLine(stillAsks), lines(inOneLine(record), inOneLine(covers)));

// What is typed

/** The number of a card or a receipt as it is typed: `41`, or `#41`. */
export function numberIn(word: string | undefined): number | undefined {
  const [, digits] = /^#?(\d{1,15})$/.exec(word ?? '') ?? [];
  return digits === undefined ? undefined : Number(digits);
}

const LENGTH = /^(?:(\d{1,3})d)?(?:(\d{1,3})h)?(?:(\d{1,4})m)?$/;
const CLOCK = /^(\d{1,2}):(\d{2})$/;

/** When a pause ends that is typed as `1h`, `90m`, `2d` or `8:00`, the next time a clock says so. */
export function pauseEnd(word: string, now: number): number | undefined {
  const [, hour, minute] = CLOCK.exec(word) ?? [];
  if (hour !== undefined) return nextTime(Number(hour), Number(minute), now);
  const [, d, h, m] = LENGTH.exec(word) ?? [];
  const minutes = Number(d ?? 0) * 24 * 60 + Number(h ?? 0) * 60 + Number(m ?? 0);
  return minutes > 0 ? now + minutes * MINUTE : undefined;
}

/** By the date and not by adding a day's hours, so that it is right in the night the clocks change. */
function nextTime(hour: number, minute: number, now: number): number | undefined {
  if (hour > 23 || minute > 59) return undefined;
  const from = new Date(now);
  const on = (day: number) => new Date(from.getFullYear(), from.getMonth(), day, hour, minute).getTime();
  const today = on(from.getDate());
  return today > now ? today : on(from.getDate() + 1);
}

// The desk's answers, which every surface shows

/** What stands on a button of the page, as the word that is typed for it. */
const TYPED: Record<string, string> = { resume: 'resume', stop: 'back', undo: 'back', no: 'no', 'ask again': 'again' };

/**
 * Each sentence of the desk's, and of what acts, that names a button or a part of the page. They are matched whole, or by
 * an end that nobody else would write, because a title, a receipt or an error can stand beside them: "Press Stop" in
 * those is somebody's own words, and stays as it is.
 */
const OF_THE_PAGE: readonly string[] = [
  'Paused. Press Resume to start.',
  'Look at what you allow below, then press Resume.',
  'Quail is paused, so it does nothing by itself. Press Resume first.',
  'The assistant is switched off. Turn it on first.',
  'Quail has not done this yet. Press Stop.',
  "It may still be done later: press Stop if you don't want that.",
  'Press Undo to take this one back.',
  'Quail has not done this. Press No to turn it down.',
  "can't be changed here. Press No, and ask for it.",
  'That would go somewhere else. Press No, and ask for it.',
  'Read what you would allow now, then press it again',
  'There is no model on this Mac to do it with. Choose one under Models.',
  'You can change that under Sharing.',
  'of that name. Choose one of the list.',
  // Where macOS doesn't let quail use an app (perform/apple.ts).
  'Privacy & Security, Automation, then press Ask again.',
  'Automation, and under Calendars there too, then press Ask again.',
];

/** How the desk begins when an Undo went wrong. What stands behind it is about an act, whose word would be another one. */
const NOT_PUT_BACK = "Quail couldn't put it back: ";

/**
 * What the desk said, for somebody who has no buttons: "Press Resume" is `quail assistant resume`, and what the page has
 * further down is what `may` lists. `how`: the command as it is typed here. `id`: the row it is about.
 */
export function inTerminal(text: string, how: string, id?: number): string {
  const own = OF_THE_PAGE.find((sentence) => text.includes(sentence));
  if (own === undefined) return text;
  const sentence = text.startsWith(NOT_PUT_BACK) ? own.replace('press Ask again', 'press Undo') : own;
  return text.replace(own, () => typedFor(sentence, how, id));
}

function typedFor(sentence: string, how: string, id: number | undefined): string {
  const words = sentence
    .replace('what you allow below', `what you allow with ${how} may`)
    .replace('press it again', 'answer again')
    .replace('Choose one of the list', 'Leave the name out to see which ones it knows')
    .replace('under Models', 'with quail config set models.chat <a model on this Mac>')
    .replace('under Sharing', `in ${how.replace('assistant', 'settings')}, under Sharing`)
    // The switch is in config.toml, and only the shell's command sets it.
    .replace('Turn it on first.', 'Turn it on first with quail assistant on.');
  return words.replace(/\b(P|p)ress (Resume|Stop|Undo|No|Ask again)\b/g, (_, p: string, button: string) => {
    const word = TYPED[button.toLowerCase()];
    const about = word === 'resume' || id === undefined ? '' : ` ${id}`;
    return `${p === 'P' ? 'Type' : 'type'} ${how} ${word}${about}`;
  });
}

/** What is said when there is no row of that number. */
export const noSuchRow = (id: number, how: string): string => `There is no ${id}. ${how} did lists what quail did.`;
