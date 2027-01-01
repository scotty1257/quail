import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { type Label, OWNER_SAID } from '../autonomy/label';
import { quietEnds } from '../autonomy/quiet';
import { MONTHS, whenSaid } from '../autonomy/said';
import { askJson } from '../background/ask';
import { dayName } from '../calendar';
import { type Config, digestTimes } from '../config';
import type { InboxItem } from '../keeper/types';
import { isMailAddress, PINS_FROM } from '../mail/address';
import { mailIn } from '../mail/data';
import { PROVIDERS } from '../mail/providers';
import { parseInbox, wake } from '../store/assistant';
import { getDb, inTransaction } from '../store/db';
import {
  addNudge,
  dropNudge,
  endWant,
  liveTones,
  MET,
  MISSING,
  type NewWant,
  type Nudge,
  openWants,
  parseNudge,
  parseWant,
  type Want,
} from '../store/nudges';
import { countOf } from '../util/count';
import { headText, holdsUnseen, isBlank, plainLine, tailText } from '../util/text';
import { isOwners, LOOK, NO_MODEL_READS } from './look';
import { personOf, senderOf } from './sender';
import { isKnown, LOOKS_PER_DAY } from './sort';
import { type Tone, toneFor } from './weigh';
import { fitOf, isTrusted, type Sender, type WishChannel, wish } from './whose';
import { dayFits, hasOpenDeadline, isDayWord, sureDay } from './wishday';

/**
 * `/tell-me-when …` (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 7): what the owner's words ask for,
 * and what becomes of a wish from then on. Security-sensitive: a wish can wake the owner at night, so only what they
 * typed makes one. A model reads the words alone, and code takes from its answer nothing the words don't say: an
 * address is one that stands in them, loud and "every time" need words for it, and the card is made from the very row
 * the yes stores. No page or mail has a way in here: this module reads mail only to end a wish or to say that it is met.
 */

const DAY = 24 * 3_600_000;
/** The most wishes quail watches for at a time: each one goes into every request that sorts mail. */
export const MOST_WISHES = 30;
/** How long a wish may be. Anything longer was pasted. */
const LONGEST = 300;
/** How many days quail watches, and how far ahead a day may be. */
const DAYS = 90;

// --- What the words ask for --------------------------------------------------------------------------------------

/** What the model fills in, before code checks it. */
export type Said = z.infer<typeof wish>;

/** What the words ask for, with what the model read in them: the yes sends that back, and code checks it again. */
export type Read = Understood & { said: Said };

export interface Understood {
  /** What the yes stores, to the letter. */
  want: NewWant;
  /** The same in sentences, for the card. */
  lines: string[];
}
type Refused = { problem: string };

const NO_WORDS = 'Say what to tell you about: /tell-me-when the invoice from vattenfall.se comes';
const NOT_ONE_LINE = 'Nothing was asked: type what to tell you about in one line, in your own words.';
const TOO_LONG = `Nothing was asked: say it in at most ${LONGEST} characters, in your own words.`;
const UNSEEN =
  'Nothing was asked: there are characters in it that nobody can see. Type it yourself instead of pasting it.';
/** What the owner reads when they ask for something that doesn't come by mail. */
export const ONLY_MAIL =
  'Quail can only watch your mail for now. For a day or a time, ask for a reminder or a schedule.';
const NOT_A_DAY = "Quail didn't understand the day. Write it like 8 January, at most 90 days ahead.";
const ONE_SENDER = 'Name one address or domain at a time, and type /tell-me-when once for each.';
const NOT_AN_ADDRESS =
  "Quail can't read the address in it. Write it like ana@example.com, or vattenfall.se for a domain.";
const anybodys = (domain: string) =>
  `Anybody can have an address at ${domain}. Write the whole address, like ana@example.com.`;
const UNPROVABLE = (who: string) =>
  `Quail can't prove who a mail is from on this account, so it would never know one from ${who}. Run quail mail setup to see why, or leave the address out.`;
const NO_SUMMARIES =
  'There is no summary it could be in: assistant.digests is empty. Set it in /settings, or leave "summary" out.';

/** Why words can't be a wish at all, before any model is asked. */
export function unfit(words: string): string | undefined {
  if (isBlank(words)) return NO_WORDS;
  if (/[\r\n\u2028\u2029]/.test(words)) return NOT_ONE_LINE;
  if (words.length > LONGEST) return TOO_LONG;
  return holdsUnseen(words) ? UNSEEN : undefined;
}

/** An address or a domain as fitOf() compares one: in ASCII, and it ends in letters. */
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;
const isPlain = (text: string): boolean => DOMAIN.test(text) || (isMailAddress(text) && /\.[a-z]{2,}$/i.test(text));
/** Something with a dot inside that may be meant as a domain: "müller.de", "vattenfall.se_evil.example". */
const LIKE_A_PLACE = /[^\s.\u2024\u3002\uff0e\uff61][.\u2024\u3002\uff0e\uff61][\p{L}\p{M}]{2}/u;

interface Place {
  text: string;
  /** "from vattenfall.se": it can only be a sender. */
  isSender: boolean;
  /** "vattenfall.se answers": the words have it write or send, so what they ask for comes by mail. */
  isWriter: boolean;
  /** Whole and plain. Anything else is refused and never cut down to what is: that may be somebody else's address. */
  isPlain: boolean;
}

/** A word without what a sentence puts around it. None of it can begin or end an address, but for a pair of quotes. */
function bare(word: string): string {
  const text = word.replace(/^["“”„«‹<([{]+/, '').replace(/["”“»›>)\]}.,;:!?…]+$/, '');
  return (/^(['`‘])(.+)['`’]$/.exec(text)?.[2] ?? text).replace(/['’]s$/i, '');
}

/** What a word may be as an address or a domain. `@vattenfall.se` is the domain; "8.jan" is a day and neither. */
function placeOf(word: string): string | undefined {
  const text = bare(word).replace(/^@/, '').toLowerCase();
  return !isDayWord(text) && (text.includes('@') || LIKE_A_PLACE.test(text)) ? text : undefined;
}

/** "ana@example.com or vattenfall.se": what stands there beside a sender is another one. */
const AND = /^[\s,;&]*(?:(?:or|and|nor)\s+)?$/i;

const SENT_BY = /\b(?:from|(?:sent|written|signed|billed|booked|confirmed|answered|delivered) by)\s+$/i;
const WRITES =
  /^\s+(?:(?:has|have|had|finally|ever|also|will|does|did)\s+)*(?:writes?|wrote|written|answer(?:s|ed)?|repl(?:y|ies|ied)|respond(?:s|ed)?|sends?|sent|confirm(?:s|ed)?|e?-?mail(?:s|ed)?|gets? back)\b/i;
/** "5.pm", which looks like a domain. */
const CLOCK = /^\d{1,2}\.[ap]m$/;

/** What stands in the words as an address or a domain, in lower case. */
function placesIn(words: string): Place[] {
  const found = new Map<string, Place>();
  let senderEnds = Number.NaN;
  for (const { 0: word, index } of words.matchAll(/\S+/g)) {
    const text = placeOf(word);
    if (!text) continue;
    const isBeside = index > senderEnds && AND.test(words.slice(senderEnds, index));
    const before = words.slice(0, index);
    const isWriter = !CLOCK.test(text) && (SENT_BY.test(before) || WRITES.test(words.slice(index + word.length)));
    const isSender = text.includes('@') || isBeside || isWriter || /\b(?:from|by)\s+$/i.test(before);
    if (isSender) senderEnds = index + word.length;
    const other = found.get(text);
    found.set(text, {
      ...{ text, isPlain: isPlain(text) },
      isSender: isSender || other?.isSender === true,
      isWriter: isWriter || other?.isWriter === true,
    });
  }
  return [...found.values()];
}

/** "co.uk": nobody's own. Only those of two parts that look like it, since quail has no list of them. */
const SUFFIX = /^(?:ac|co|com|edu|go|gob|gov|gv|mil|ne|net|nom|or|org)\.[a-z]{2}$/;
/**
 * Some more where anybody can have one. Not in PINS_FROM, which is a promise about whom a proven domain proves that
 * nobody has checked for these.
 */
const MORE_PROVIDERS = [
  'proton.me',
  'protonmail.com',
  'pm.me',
  'web.de',
  'aol.com',
  'mail.com',
  'tuta.com',
  'zoho.com',
];
/** Those with a domain for each country: hotmail.co.uk, gmx.de. */
const PROVIDED_ABROAD = /^(?:gmx|hotmail|live|outlook|yahoo|ymail)(?:\.[a-z]{2,3}){1,2}$/;
const PROVIDED: ReadonlySet<string> = new Set([
  ...[...PINS_FROM, ...MORE_PROVIDERS],
  ...PROVIDERS.flatMap(({ domains }) => domains),
]);
/** Whether anybody can have an address there, so that the domain says nothing of who writes. */
export const isAnybodys = (domain: string): boolean =>
  PROVIDED.has(domain) || PROVIDED_ABROAD.test(domain) || SUFFIX.test(domain);

/**
 * Whom it has to be from: a place that stands in the words, never one the model made up, widened (`example.com` for
 * `ana@example.com`) or chose among several. An accent can be typed as a sign of its own, so they are read composed.
 */
function senderIn(typed: string, who: string): { who?: string } | Refused {
  const asked = who.normalize('NFC').trim().toLowerCase().replace(/^@/, '');
  // The model's word only says whether a name such as report.pdf is meant as a sender.
  const meant = placesIn(typed.normalize('NFC')).filter(
    ({ text, isSender }) => isSender || (asked && (text.includes(asked) || asked.includes(text))),
  );
  if (meant.some((place) => !place.isPlain)) return { problem: NOT_AN_ADDRESS };
  if (meant.length > 1) return { problem: ONE_SENDER };
  const [sender] = meant;
  if (!sender) return {};
  return isAnybodys(sender.text) ? { problem: anybodys(sender.text) } : { who: sender.text };
}

/** "Wake me in the middle of the night" asks for the night; "the middle of the night" alone may be a complaint. */
const LOUD =
  /\b(?:at once|immediately|right away|straight away|instantly|urgent|urgently|asap|wake me(?: up)?(?: (?:in|during|at)(?: the middle of)?(?: the)? night)?|at night|day (?:or|and) night)\b/gi;
const NO = "\\b(?:not|never|no|nor|nothing|without|except|unless|cannot|dont|[a-z]+n['’]t)\\b";
/** Up to the word it is about. A comma ends it, but not for the night: "never, ever at night". */
const NO_BEFORE = new RegExp(`${NO}[^.;,]*$`, 'i');
const NO_BEFORE_NIGHT = new RegExp(`${NO}[^.;]*$`, 'i');
/** Words for the hours they sleep that don't ask to be woken in them. */
const RESTS =
  /\b(?:nights?|sleep|asleep|sleeping|awake|between|during|(?:quiet|office|working|business) hours|morning|day ?time)\b/i;
/** Said after the loud word it takes some of it back: "at once, but only when I am up", "at once until 22:00". */
const LIMITS = /\b(?:only|but|except|unless|between|during|after|until|till|before)\b/i;

/**
 * Whether the owner's own words ask to be told at once, at night too. One word against it is enough: "at once but don't
 * wake me" and "never at night" are not loud, and neither is what they limit, or anything else they say of the night.
 */
function isLoud(words: string): boolean {
  const found = [...words.matchAll(LOUD)];
  const isMeant = ({ 0: word, index }: RegExpMatchArray) =>
    !(/night|wake/i.test(word) ? NO_BEFORE_NIGHT : NO_BEFORE).test(words.slice(0, index));
  const [first] = found;
  if (!first || !found.every(isMeant)) return false;
  return !RESTS.test(words.replace(LOUD, ' ')) && !LIMITS.test(words.slice(first.index).replace(LOUD, ' '));
}

/** Whether they may have wanted to be woken, and code only couldn't tell: no word of theirs says no. */
const maybeLoud = (words: string): boolean => !new RegExp(NO, 'i').test(words);

const EVERY = /\b(?:every|each|whenever|always|all|any ?time)\b/i;
/** Words that can mean nothing else. A small model misses them (docs/performance.md, "Sorting the mail"). */
const EVERY_TIME = /\b(?:whenever|(?:every|each) time)\b/i;

const isDay = (by: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(by) && whenSaid(by) !== undefined;

/** The midnight that ends a day, on this Mac's clock. By date: a day can have 23 hours. */
function endOf(by: string): number {
  const [year, month, day] = by.split('-').map(Number);
  return new Date(year, month - 1, day + 1).getTime();
}

/** "Friday 8 January 2027" for the day a time is on, or for the day that ends at it. */
const dateSaid = (at: number): string => whenSaid(dayName(new Date(at))) ?? '';
const lastDaySaid = (missingBy: number): string => dateSaid(missingBy - 1);

/** What the card needs to know beside the row. */
interface CardFacts {
  /** They asked to be told at once. */
  isAsked: boolean;
  /** It may be that they did, and code can't tell. */
  isMaybeAsked: boolean;
  /** They say by when, or a model read so, and neither found the day. */
  isDayLost: boolean;
  /** Whom the words name without an address. */
  name: string;
  hasSummaries: boolean;
  canProve: boolean;
}

const HOW_LOUD = ' To be woken too, write "at once" and nothing that limits when.';
const NO_DAY = "Quail read no day in it, so it won't tell you if it hasn't come. Write one like 8 January.";

/** What the card says of how loud it is. */
function howSaid(channel: WishChannel, { isAsked, isMaybeAsked, name, hasSummaries, canProve }: CardFacts): string {
  const unproven = "quail can't prove who a mail is from on this account";
  if (!canProve && !hasSummaries) return `It is on the Assistant page alone: ${unproven}.`;
  if (!canProve) return `It is in the next summary, without a notification: ${unproven}.`;
  if (channel === 'digest') return 'It is in the next summary, without a notification.';
  if (channel === 'now') return 'Quail tells you at once. Also at night.';
  const pause = 'Quail tells you at the next pause in what you do.';
  if (!isAsked) return `${pause} Not in your quiet hours.${isMaybeAsked ? HOW_LOUD : ''}`;
  const why = name ? `anyone can call themselves ${name}` : 'anyone could write such a mail';
  return `${pause} Not at night: ${why}. Name an address or a domain, such as vattenfall.se, if it may wake you.`;
}

/** From whom it has to be, as the card says it. */
function whoSaid(who: string | undefined, name: string): string {
  if (who?.includes('@')) return `Only mail that is proven to come from ${who} counts.`;
  if (who)
    return `Mail from anyone at ${who} counts, and at names under it such as mail.${who}, when it is proven to come from there.`;
  const because = name ? `Quail can't check who calls themselves ${name}, so it` : 'Quail';
  return `${because} tells you of mail from anybody, when a model finds that it is what you mean.`;
}

/** What becomes of mail from people they don't know, for a wish that names no address (wishMay). */
function strangersSaid(w: NewWant, { hasSummaries, canProve }: CardFacts): string[] {
  if (w.who || !canProve || w.channel === 'digest') return [];
  const rest = hasSummaries ? 'in the summary' : 'on the Assistant page';
  return [
    `Of strangers' mail you get at most one notification a day. The rest is ${rest}, and so is mail whose sender quail can't prove.`,
  ];
}

/** What ends it. */
function untilSaid(w: NewWant, canProve: boolean): string {
  if (w.again) return 'Every time such a mail comes.';
  if (w.who) return 'Once: after that quail stops watching for it.';
  return canProve
    ? 'Until it comes from somebody you know, or the time is up.'
    : "Until the time is up: quail can't tell for sure that it came.";
}

/** What is stored, in sentences made from it. */
function linesOf(w: NewWant, facts: CardFacts): string[] {
  return [
    `Your words: "${w.words}".`,
    whoSaid(w.who, facts.name),
    howSaid(w.channel, facts),
    ...strangersSaid(w, facts),
    untilSaid(w, facts.canProve),
    ...(w.missingBy === undefined
      ? facts.isDayLost
        ? [NO_DAY]
        : []
      : [`If it hasn't come by the end of ${lastDaySaid(w.missingBy)}, quail tells you that.`]),
    `Quail watches your mail for it until ${dateSaid(w.until)}.`,
  ];
}

/**
 * The last day it may come. Code takes the one day it is sure of: a small model miscounts it, or leaves it out. A day
 * that is only mentioned ("my appointment on Friday") counts when the model says that there is a last day.
 */
function lastDayIn(words: string, said: string, now: number): { by?: string; isLost: boolean } | Refused {
  const isSaid = !/^(?:none|no|null|n\/a|-|""|'')?$/i.test(said);
  const sure = sureDay(words, now);
  if (sure && (sure.isLast || isSaid)) return sure.by ? { by: sure.by, isLost: false } : { problem: NOT_A_DAY };
  if (!isSaid) return { isLost: hasOpenDeadline(words, now) };
  const fits = dayFits(words, said, now);
  // A day the words don't have is the model's own.
  if (fits === 'none') return { isLost: /\d/.test(said) };
  return fits === 'same' && isDay(said) ? { by: said, isLost: false } : { problem: NOT_A_DAY };
}

/** The words without addresses and domains: a number in one is no day, and what follows one isn't what "by" is about. */
const withoutPlaces = (words: string): string =>
  words.replace(/\S+/g, (word) => {
    const place = placeOf(word);
    return place && isPlain(place) ? '@' : word;
  });

/**
 * Pure: what the yes would store for these words, by what a model made of them. Code has the last word on each field,
 * and whatever it takes is on the card.
 */
export function understood(
  typed: string,
  said: Said,
  o: { now: number; hasSummaries: boolean; canProve: boolean; label?: Label },
): Understood | Refused {
  const words = typed.trim();
  const why = unfit(words);
  if (why) return { problem: why };
  // A small model calls "ana@example.com writes" something else than mail.
  if (said.about === 'other' && !placesIn(words.normalize('NFC')).some(({ isWriter }) => isWriter))
    return { problem: ONLY_MAIL };
  const from = senderIn(words, said.who);
  if ('problem' in from) return from;
  if (from.who && !o.canProve) return { problem: UNPROVABLE(from.who) };
  const isAsked = said.when === 'at_once' && isLoud(words);
  if (said.when === 'summary' && !o.hasSummaries) return { problem: NO_SUMMARIES };
  const channel = said.when === 'summary' ? 'digest' : isAsked && from.who ? 'now' : 'break';
  const last = lastDayIn(withoutPlaces(words), said.by.trim(), o.now);
  if ('problem' in last) return last;
  const missingBy = last.by ? endOf(last.by) : undefined;
  if (missingBy !== undefined && (missingBy <= o.now || missingBy > o.now + (DAYS + 1) * DAY))
    return { problem: NOT_A_DAY };
  const want: NewWant = {
    ...{
      words,
      ...(from.who && { who: from.who }),
      channel,
      again: EVERY_TIME.test(words) || (said.every && EVERY.test(words)),
    },
    ...(missingBy !== undefined && { missingBy }),
    label: o.label ?? OWNER_SAID,
    // Past the day there has to be time left to say that it hasn't come.
    until: Math.max(o.now + DAYS * DAY, (missingBy ?? 0) + 7 * DAY),
  };
  const name = !from.who && said.who.trim() && words.includes(said.who.trim()) ? said.who.trim() : '';
  const facts: CardFacts = {
    ...{ isAsked, name, hasSummaries: o.hasSummaries, canProve: o.canProve },
    isMaybeAsked: said.when === 'at_once' && maybeLoud(words),
    isDayLost: last.isLost,
  };
  return { want, lines: linesOf(want, facts) };
}

/** The days ahead by name: a small model can't count them. */
function daysAhead(now: number): string {
  const today = new Date(now);
  const days = Array.from({ length: 15 }, (_, i) => {
    const day = dayName(new Date(today.getFullYear(), today.getMonth(), today.getDate() + i));
    return `${whenSaid(day)?.split(' ')[0]} ${day}`;
  });
  return `Today is ${days[0]}. After it come ${days.slice(1).join(', ')}.`;
}

const linesFor = (now: number): string[] => [
  'Somebody tells you what they want to hear of. Fill in the form from their words alone. Add nothing they did not say.',
  'about: nearly always mail: somebody writes, answers, sends or confirms something, or something is sent, billed, booked or delivered. other only for what no mail could tell: a time, the weather, a price, the result of a match.',
  'who: the address, the domain or the name it is to come from, copied from their words. Empty when they name nobody.',
  'when: at_once only when they ask to be told at once or to be woken. summary only when they ask for it in the summary. Else soon.',
  'every: true only when they want to hear of every one. Else false.',
  'by: the last day it may come, as YYYY-MM-DD, when they say by when it has to. "before the 15th" is the 14th. Empty when they say no day.',
  daysAhead(now),
];

/** What the settings say of how a wish can be met. */
export const whatHolds = (config: Config): { hasSummaries: boolean; canProve: boolean } => ({
  hasSummaries: digestTimes(config).length > 0,
  canProve: config.mail.trust.trim() !== '',
});

/** As much as the form takes: five short fields. */
const MAX_TOKENS = 300;

/**
 * What the assistant's model makes of the words, before code checks it. The request holds the words, and no
 * conversation: what a page or a mail said in the chat they were typed in can't reach it.
 */
export const askWish = (config: Config, words: string, o: { now: () => number; signal: AbortSignal }) =>
  askJson(config, {
    ...{ what: 'read', run: `${randomUUID()}:wish`, role: 'assistant', lines: linesFor(o.now()) },
    pieces: [{ heading: 'Their words', text: words, label: OWNER_SAID }],
    ...{ schema: wish, maxTokens: MAX_TOKENS, signal: o.signal },
  });

/** What code takes of it (understood), by what this Mac's settings allow. */
export function wishFrom(
  config: Config,
  words: string,
  answer: { got: Said; label: Label },
  now: number,
): Understood | Refused {
  return understood(words, answer.got, { ...whatHolds(config), now, label: answer.label });
}

/** Asks the assistant's model what the words ask for, and has code check what it said. Stores nothing. */
export async function readWish(
  config: Config,
  typed: string,
  o: { now: () => number; signal: AbortSignal },
): Promise<Read | Refused> {
  const words = typed.trim();
  const why = unfit(words);
  if (why) return { problem: why };
  const answer = await askWish(config, words, o);
  if ('problem' in answer) return { problem: answer.text };
  const found = wishFrom(config, words, answer, o.now());
  return 'problem' in found ? found : { ...found, said: answer.got };
}

/** How long quail watches for a wish the owner wants kept: as long as for a new one. */
export const keptUntil = (now: number): number => now + DAYS * DAY;

/** "28 March" alone would leave the year open: "Sunday 28 March 2027". */
export const untilDay = (w: Pick<Want, 'until'>): string => dateSaid(w.until);

/** The key of the line that says that quail is about to stop watching. */
export const endingKey = (id: number): string => `want|${id}|ending`;

// --- What becomes of it -------------------------------------------------------------------------------------------

/** The ref of the job that sees to the wishes. */
export const MISSING_JOB = 'missing';
/** How long the app may take to say that macOS didn't show a notification (refuseNotice). */
const ANSWER_MS = 15_000;
/** How long before its end the summary says that quail stops watching. */
const WARN_MS = 7 * DAY;
const IS_OVER = 'It came.';

const byRule = (n: string) => `(json_valid(${n}.said) AND json_extract(${n}.said, '$.by') = 'rule')`;
const wokeIn = (t: string) => `json_each(CASE WHEN json_valid(${t}.woke) THEN ${t}.woke ELSE '[]' END)`;

/**
 * Its notification went up and macOS didn't refuse it. Of several that went up as one only the first counts
 * (showTogether), so its row speaks for those of the same moment.
 */
const wentUp = (n: string) => `EXISTS (SELECT 1 FROM notices o WHERE o.name = 'nudge:' || ${n}.id
  AND (o.counts = 1 OR EXISTS (SELECT 1 FROM notices f WHERE f.counts = 1 AND f.went = o.went
    AND f.name LIKE 'nudge:%')))`;
/** The owner had it in a summary, or pressed something on it. */
const sawIt = (n: string) => `(${n}.digest IS NOT NULL OR ${n}.reaction IS NOT NULL)`;

/**
 * Lines the owner heard of for a wish that is to be met once. The app may still say that macOS refused a notification
 * that is new. A line by code for a mail nobody could read is no proof that it came.
 */
const HEARD = `SELECT n.* FROM wants w JOIN nudges n ON n.want = w.id
WHERE w.state = 'open' AND w.again = 0 AND NOT ${byRule('n')}
  AND (${sawIt('n')} OR (n.shown <= :now - ${ANSWER_MS} AND ${wentUp('n')}))`;

/** Found, and taken back by a later look before the owner heard of it: then it was not found, and may be missing. */
const TAKEN_BACK = `n.want IS NOT NULL AND n.state = 'ended' AND n.ended_why = 'withdrawn' AND n.shown IS NULL
  AND NOT ${byRule('n')} AND NOT EXISTS (SELECT 1 FROM jobs j WHERE +j.runner = 'initiative' AND j.ref = n.topic
    AND j.state IN ('waiting', 'running'))`;

/** The day passed a day ago and the mailbox was not read since, so nobody can say whether it came. */
const BLIND = `SELECT w.* FROM wants w WHERE w.state = 'open' AND w.missing_by <= :now - ${DAY}
  AND NOT EXISTS (SELECT 1 FROM nudges n WHERE n.key = 'want|' || w.id || '|missing')
  AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.name = 'mail' AND s.looked > w.missing_by)`;

const OVER = "SELECT id FROM wants WHERE state = 'open' AND until <= :now";
const ENDING = `SELECT w.* FROM wants w WHERE w.state = 'open' AND w.until > :now AND w.until <= :now + ${WARN_MS}
  AND NOT EXISTS (SELECT 1 FROM nudges n WHERE n.key = 'want|' || w.id || '|ending')`;

const wantsIn = (sql: string, now: number): Want[] =>
  getDb()
    .prepare(sql)
    .all({ now })
    .flatMap((row) => parseWant(row) ?? []);

const idsIn = (sql: string, now: number): number[] =>
  getDb()
    .prepare(sql)
    .all({ now })
    .map(({ id }) => Number(id));

/** The mails behind a line, newest last. */
const mailsOf = (n: Nudge): InboxItem[] =>
  getDb()
    .prepare("SELECT * FROM inbox WHERE id IN (SELECT value FROM json_each(?)) AND kind = 'mail.new' ORDER BY id")
    .all(JSON.stringify(n.woke))
    .flatMap((row) => parseInbox(row) ?? []);

const nudgesIn = (sql: string, values: Record<string, number | string> = {}): Nudge[] =>
  getDb()
    .prepare(sql)
    .all(values)
    .flatMap((row) => parseNudge(row) ?? []);

const freshNudges = (): Nudge[] => nudgesIn("SELECT * FROM nudges WHERE state = 'new' ORDER BY id");

const senderOfLine = (n: Nudge, tones: readonly Tone[]): Sender | undefined => {
  const newest = mailsOf(n).at(-1);
  return newest && senderOf(newest, tones);
};

/**
 * Whether what a line says settles the wish: its mail is proven to be from somebody the owner knows, or from the very
 * one the wish names. Without this anybody could use up a wish that names nobody, and the real mail would come quietly.
 */
function settles(n: Nudge, want: Want, tones: readonly Tone[]): boolean {
  const sender = senderOfLine(n, tones);
  return sender !== undefined && isTrusted(fitOf(want.who ?? '', sender), sender);
}

/** The wishes that are met now. */
function metNow(now: number, tones: readonly Tone[]): number[] {
  const heard = nudgesIn(HEARD, { now }).filter((n) => {
    const want = n.want === undefined ? undefined : readWant(n.want);
    return want !== undefined && settles(n, want, tones);
  });
  return [...new Set(heard.flatMap(({ want }) => want ?? []))];
}

const FOR_WISH = 'SELECT * FROM nudges WHERE want = :want ORDER BY id';
/** The wishes of `sql` whose day passed without anything that settles them. */
const unmet = (sql: string, now: number, tones: readonly Tone[]): Want[] =>
  wantsIn(sql, now).filter((w) => !nudgesIn(FOR_WISH, { want: w.id }).some((n) => settles(n, w, tones)));

/** Whether there is something to do about a wish: one was heard of, its day passed, or its time is up. */
export function wishesDue(now: number): boolean {
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM wants WHERE state = 'open' LIMIT 1").get()) return false;
  const tones = liveTones();
  return (
    metNow(now, tones).length > 0 ||
    db.prepare(`SELECT 1 FROM nudges n WHERE ${TAKEN_BACK} LIMIT 1`).get() !== undefined ||
    [MISSING, BLIND].some((sql) => unmet(sql, now, tones).length > 0) ||
    wantsIn(ENDING, now).length > 0 ||
    idsIn(OVER, now).length > 0
  );
}

const isLookedAt = (n: string) => `EXISTS (SELECT 1 FROM jobs j WHERE +j.runner = 'initiative' AND j.ref = ${n}.topic
  AND j.state IN ('waiting', 'running'))`;

/**
 * Other lines that stand for the wish: one the owner heard of or is about to, or an older one that is as new. One that
 * macOS refused told them nothing, and one whose look goes on may yet be taken back, so neither takes the wish from a
 * line that is finished.
 */
const STANDS = `SELECT n.* FROM nudges n JOIN nudges m ON m.id = :id
WHERE n.want = :want AND n.id <> m.id AND NOT ${byRule('n')}
  AND (${sawIt('n')} OR (n.shown IS NOT NULL AND ${wentUp('n')})
  OR ((n.state = 'ready' OR (n.state = 'new' AND n.id < m.id)) AND (NOT ${isLookedAt('n')} OR ${isLookedAt('m')}))
  OR (n.state = 'new' AND NOT ${isLookedAt('n')} AND ${isLookedAt('m')}))`;

const stands = (want: Want, id: number, tones: readonly Tone[]): boolean =>
  nudgesIn(STANDS, { want: want.id, id }).some((n) => settles(n, want, tones));

const readWant = (id: number): Want | undefined =>
  parseWant(getDb().prepare('SELECT * FROM wants WHERE id = ?').get(id));

/** An address as a line names it. The end of its domain says whose it is, so that is never what is cut. */
function addressSaid(address: string): string {
  const at = address.lastIndexOf('@');
  const [name, domain] = [address.slice(0, at), address.slice(at + 1)];
  const nameSaid = name.length > 30 ? `${headText(name, 30)}…` : name;
  return plainLine(`${nameSaid}@${domain.length > 40 ? `…${tailText(domain, 39)}` : domain}`);
}

const UNCHECKED = "Quail couldn't check who it comes from.";

/**
 * Has a line that a model wrote for a wish say whose mail it is, unless the wish trusts them. "The invoice from
 * Vattenfall has come" is what the mail says of itself. It is in the row, so every place that shows one has it, and it
 * is held back where the rest of the line is (noticeSaid). Written again it changes nothing.
 */
function nameSender(n: Nudge, sender: Sender | undefined, now: number): void {
  const says = sender ? `${addressSaid(sender.address)} says: ` : '';
  const title = n.title.startsWith(says) ? n.title : `${says}${n.title}`;
  const body = n.body ?? '';
  const isUnchecked = !sender?.proven && !body.startsWith(UNCHECKED);
  getDb()
    .prepare("UPDATE nudges SET title = :title, body = :body, changed = :now WHERE id = :id AND state = 'new'")
    .run({ id: n.id, title, body: isUnchecked ? `${UNCHECKED} ${body}`.trim() : body, now });
}

/**
 * Takes the wish off a fresh line that doesn't meet it: it is over or already found, or the mail was here before the
 * wish was made. The line is then told as what it is, no louder than any other. Of a mail that was sent before and came
 * after, the owner asked to hear.
 */
function keepToOneWish(n: Nudge, tones: readonly Tone[], now: number): void {
  const want = n.want === undefined ? undefined : readWant(n.want);
  const newest = mailsOf(n).at(-1);
  const sender = newest && senderOf(newest, tones);
  const isSettled = sender !== undefined && isTrusted(fitOf(want?.who ?? '', sender), sender);
  if (!isSettled) nameSender(n, sender, now);
  const meets =
    want?.state === 'open' &&
    (newest === undefined || newest.got >= want.made) &&
    (want.again || !stands(want, n.id, tones));
  if (!meets) {
    getDb()
      .prepare(
        `UPDATE nudges SET want = NULL, kind = CASE kind WHEN 'want' THEN 'news' ELSE kind END, changed = :now
         WHERE id = :id AND state = 'new'`,
      )
      .run({ id: n.id, now });
    return;
  }
  // What was said of the wish until now: that nobody could read this very mail, or that it hasn't come. A stranger's
  // mail takes only the first back.
  const before = getDb()
    .prepare(
      `SELECT n.id FROM nudges n WHERE n.want = :want AND ${byRule('n')} AND n.state IN ('new', 'ready', 'shown')
       AND ((:settled = 1 AND n.key = :missing) OR (n.topic = :topic AND n.shown IS NULL))`,
    )
    .all({ want: want.id, settled: Number(isSettled), missing: `want|${want.id}|missing`, topic: n.topic });
  for (const { id } of before) dropNudge(Number(id), IS_OVER, now);
}

/** Looks a day that only mail from a sender a wish names gets, so strangers can't use up all of them. */
const WISH_LOOKS = 10;

const LOOKS = `SELECT j.state FROM jobs j, ${wokeIn('j')} w WHERE +j.runner = 'initiative' AND j.ref = :ref
  AND w.value = :inbox`;
const LOOKED_TODAY = `SELECT count(*) AS n FROM jobs WHERE runner = 'initiative' AND ref LIKE '${LOOK}%' AND made >= ?`;

const lookedToday = (now: number): number =>
  Number(
    getDb()
      .prepare(LOOKED_TODAY)
      .get(new Date(now).setHours(0, 0, 0, 0))?.n ?? 0,
  );

/** Whether the owner never wants to hear from this sender. Then a wish doesn't bring them back. */
function isUnwanted(item: InboxItem, sender: Sender, tones: readonly Tone[]): boolean {
  const data = mailIn.safeParse(item.data).data;
  const people = [data && personOf(item, data), `mail:${sender.address}` as const];
  return people.some((person) => ['never', 'unread'].includes(toneFor(tones, 'want', person) ?? ''));
}

/** A line by code said this of the wish within a day: a second mail nobody can read is no second interruption. */
const SAID_TODAY = `SELECT 1 FROM nudges n WHERE n.want = :want AND n.id <> :id AND ${byRule('n')}
  AND n.key LIKE 'sort|%' AND n.made > :now - ${DAY} LIMIT 1`;

/**
 * A mail that is proven to come from the address or domain a wish names, and whose line says nothing of the wish. Sorting
 * judges a mail by 600 characters, so it gets a look first, with the wish in its message. Where a look is over and the
 * line by code still stands, no model read the mail: then code says whom it is from. That never wakes the owner (weigh),
 * and doesn't end the wish, since nobody knows that it is what they wait for.
 */
function meetByAddress(n: Nudge, wishes: readonly Want[], tones: readonly Tone[], now: number): void {
  const newest = mailsOf(n).at(-1);
  const sender = newest && senderOf(newest, tones);
  if (!newest || !sender) return;
  const want = wishes.find((w) => w.who && newest.got >= w.made && fitOf(w.who, sender) === 'sure');
  if (!want || (!want.again && stands(want, n.id, tones)) || isUnwanted(newest, sender, tones)) return;
  const looks = getDb().prepare(LOOKS).all({ ref: n.topic, inbox: newest.id });
  if (looks.some(({ state }) => state === 'waiting' || state === 'running')) return;
  if (!looks.length && lookedToday(now) < LOOKS_PER_DAY + WISH_LOOKS) {
    const who = isKnown(sender) ? { who: 'person' as const } : {};
    wake('initiative', n.topic, { due: now, ...who, inbox: newest.id }, now);
    return;
  }
  if (getDb().prepare(SAID_TODAY).get({ want: want.id, id: n.id, now })) return;
  const why = n.body ? `${n.body} ` : '';
  addNudge(
    {
      ...{ key: n.key, topic: n.topic, kind: 'want', ...(n.person && { person: n.person }) },
      title: headText(`From ${sender.address}: ${plainLine(newest.title) || 'No subject'}`, 120),
      body: `${why}It may be what you wait for: "${want.words}".`,
      ...{ label: n.label, woke: n.woke, want: want.id, at: n.at },
      said: { by: 'rule', welcome: 'sure', loss: 'real', fades: 'hours' },
    },
    now,
  );
}

/**
 * Mails that came while the wish waited for its day: from whom it names, those no model could read, and those that only
 * say they are from there.
 */
function mailsFor(w: Want, missingBy: number): { from: number; unread: number; claimed: number } {
  const rows = getDb()
    .prepare(
      `SELECT i.*, (json_extract(i.data, '$.sorted') IS NULL AND NOT EXISTS (SELECT 1 FROM jobs j, ${wokeIn('j')} k
           WHERE +j.runner = 'initiative' AND j.ref LIKE '${LOOK}%' AND j.state = 'done' AND k.value = i.id))
         OR EXISTS (SELECT 1 FROM nudges n WHERE n.key = 'sort|' || i.external AND n.body LIKE :unread) AS unread
       FROM inbox i WHERE i.source = 'mail' AND i.kind = 'mail.new' AND i.got >= :made AND i.at < :by
         AND json_valid(i.data) AND json_extract(i.data, '$.bounced') IS NULL`,
    )
    .all({ made: w.made, by: missingBy, unread: `${NO_MODEL_READS}%` });
  const mails = rows.flatMap(({ unread, ...row }) => {
    const item = parseInbox(row);
    const sender = item && senderOf(item, []);
    const fit = !w.who ? 'sure' : sender ? fitOf(w.who, sender) : 'no';
    return fit === 'no' ? [] : [{ isUnread: Number(unread) === 1, isSure: fit === 'sure' }];
  });
  const sure = mails.filter(({ isSure }) => isSure);
  return {
    from: w.who ? sure.length : 0,
    unread: sure.filter(({ isUnread }) => isUnread).length,
    claimed: mails.length - sure.length,
  };
}

/** Whether a line told of mail that may be it. None of those that count: then nobody asks (unmet). */
const isMaybeHere = (w: Want): boolean =>
  nudgesIn(FOR_WISH, { want: w.id }).some((n) => n.said.by !== 'rule' && n.endedWhy !== 'withdrawn');

/** What is said of a wish whose day passed. It says that nothing came only when quail could tell. */
function missingWords(w: Want, missingBy: number, isBlind: boolean): { title: string; body: string } {
  const title = (said: string) => headText(`${said}: "${w.words}"`, 200);
  const asked = `You asked to be told by ${lastDaySaid(missingBy)}.`;
  if (!isOwners(w))
    return { title: title("Quail can't use this wish any more"), body: 'Write it again with /tell-me-when.' };
  const unsure = title("Quail can't say whether it came");
  if (isBlind) return { title: unsure, body: `${asked} It couldn't read your mail since then. Look there yourself.` };
  const { from, unread, claimed } = mailsFor(w, missingBy);
  if (unread)
    return { title: unsure, body: `${asked} It couldn't read ${countOf(unread, 'mail')}. Look there yourself.` };
  if (claimed)
    return {
      title: unsure,
      body: `${asked} Mail came that says it is from ${w.who}, but quail couldn't check that. Look there yourself.`,
    };
  if (isMaybeHere(w))
    return {
      title: unsure,
      body: `${asked} Mail that may be it came, but not from anybody quail can be sure of. Look there yourself.`,
    };
  const but = from ? ` Mail came from ${w.who}, but quail didn't find it in there.` : '';
  return { title: title("It hasn't come"), body: `${asked}${but} Quail goes on watching until ${dateSaid(w.until)}.` };
}

/** Says once that a wish's day passed. It is a line of its own rule, which waits for the morning (SPEAKS_UP). */
function sayMissing(w: Want, isBlind: boolean, config: Config, now: number): void {
  const { missingBy } = w;
  if (missingBy === undefined) return;
  const after = quietEnds(config, now);
  addNudge(
    {
      ...{ key: `want|${w.id}|missing`, topic: `want:${w.id}`, kind: 'want', label: w.label, woke: [], want: w.id },
      ...missingWords(w, missingBy, isBlind),
      said: {
        ...{ by: 'rule', welcome: 'sure' },
        // Who asked for the summary hears this there as well.
        ...(w.channel === 'digest'
          ? ({ loss: 'small', fades: 'days' } as const)
          : ({ loss: 'real', fades: 'hours' } as const)),
      },
      at: now,
      ...(after > now && { after }),
    },
    now,
  );
}

/** Has the next summary say that quail stops watching, a week before it does. */
function sayEnding(w: Want, now: number): void {
  const end = new Date(w.until);
  addNudge(
    {
      ...{ key: `want|${w.id}|ending`, topic: `want:${w.id}`, kind: 'want', label: w.label, woke: [] },
      title: headText(`Quail stops watching on ${end.getDate()} ${MONTHS[end.getMonth()]}: "${w.words}"`, 200),
      body: 'To go on, type it again after /tell-me-when.',
      said: { by: 'rule', welcome: 'sure', loss: 'small', fades: 'days' },
      ...{ at: now, by: w.until },
    },
    now,
  );
}

/**
 * Sees to the wishes: which are met, which line stands for one, whose day passed, whose time is up. `deliver` and
 * `digest` do it first, so a line is weighed only once it is settled whether it meets a wish. One wish that can't be
 * written about holds up none of the others.
 */
export function seeToWishes(config: Config, now: number): string {
  const failed: string[] = [];
  const each = <T extends { id: number }>(some: readonly T[], work: (one: T) => void) => {
    for (const one of some)
      try {
        inTransaction(() => work(one));
      } catch (e) {
        failed.push(`${one.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
  };
  const db = getDb();
  const tones = liveTones();
  const met = metNow(now, tones);
  for (const want of met) db.prepare(MET).run({ now, want });
  const fresh = freshNudges();
  each(
    fresh.filter((n) => n.want !== undefined && n.said.by !== 'rule'),
    (n) => keepToOneWish(n, tones, now),
  );
  const wishes = openWants().filter((w) => w.who && isOwners(w));
  if (wishes.length)
    each(
      fresh.filter((n) => n.want === undefined && n.said.by === 'sort' && n.key.startsWith('sort|')),
      (n) => meetByAddress(n, wishes, tones, now),
    );
  db.prepare(`UPDATE nudges AS n SET want = NULL WHERE ${TAKEN_BACK}`).run();
  const missing = unmet(MISSING, now, tones);
  each(missing, (w) => sayMissing(w, false, config, now));
  each(unmet(BLIND, now, tones), (w) => sayMissing(w, true, config, now));
  each(wantsIn(ENDING, now), (w) => sayEnding(w, now));
  for (const id of idsIn(OVER, now)) endWant(id, 'lapsed', now);
  const said = `Wishes: ${met.length} met, ${missing.length} whose day passed.`;
  return failed.length ? `${said} Not written: ${failed.join('; ')}.` : said;
}
