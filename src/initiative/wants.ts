import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { type Label, OWNER_SAID } from '../autonomy/label';
import { quietEnds } from '../autonomy/quiet';
import { MONTHS, whenSaid } from '../autonomy/said';
import { askJson } from '../background/ask';
import { dayName } from '../calendar';
import { type Config, digestTimes } from '../config';
import type { InboxItem } from '../keeper/types';
import { mailIn } from '../mail/data';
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
import { headText, holdsUnseen, isBlank, plainLine } from '../util/text';
import { isOwners, LOOK, NO_MODEL_READS } from './look';
import { personOf, senderOf } from './sender';
import { isKnown, LOOKS_PER_DAY } from './sort';
import { type Tone, toneFor } from './weigh';
import { fitOf, type Sender, type WishChannel, wish } from './whose';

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
const ONLY_MAIL = 'Quail can only watch your mail for now. For a day or a time, ask for a reminder or a schedule.';
const NOT_A_DAY = "Quail didn't understand the day. Write it like 8 January, at most 90 days ahead.";
const ONE_SENDER = 'Name one address or domain at a time, and type /tell-me-when once for each.';
const NOT_AN_ADDRESS =
  "Quail can't read the address in it. Write it like ana@example.com, or vattenfall.se for a domain.";
const NO_SUMMARIES =
  'There is no summary it could be in: assistant.digests is empty. Set it in /settings, or leave "summary" out.';

/** Why words can't be a wish at all, before any model is asked. */
export function unfit(words: string): string | undefined {
  if (isBlank(words)) return NO_WORDS;
  if (/[\r\n\u2028\u2029]/.test(words)) return NOT_ONE_LINE;
  if (words.length > LONGEST) return TOO_LONG;
  return holdsUnseen(words) ? UNSEEN : undefined;
}

/** An address or a domain that stands by itself: never the end of a longer one, or of one with a letter like ü in it. */
const PLACE =
  /(?<![\p{L}\p{N}@._%+-])(?:[a-z0-9._%+-]+@)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?![\p{L}\p{N}@-]|\.[\p{L}\p{N}])/giu;

interface Place {
  text: string;
  /** "from vattenfall.se": it can only be a sender. */
  isSender: boolean;
}

/** The addresses and domains in the words, whole and in lower case. `@vattenfall.se` is the domain. */
function placesIn(words: string): Place[] {
  const text = words.replace(/(^|\s)@(?=\S)/g, '$1');
  const found = new Map<string, boolean>();
  for (const { 0: place, index } of text.matchAll(PLACE)) {
    const isSender = /\b(?:from|by)\s+$/i.test(text.slice(0, index)) || place.includes('@');
    const name = place.toLowerCase();
    found.set(name, isSender || found.get(name) === true);
  }
  return [...found].map(([text, isSender]) => ({ text, isSender }));
}

/**
 * Whom it has to be from: a place that stands in the words, never one the model made up, widened (`example.com` for
 * `ana@example.com`) or chose among several.
 */
function senderIn(words: string, who: string): { who?: string } | Refused {
  const places = placesIn(words);
  const asked = who.trim().toLowerCase().replace(/^@/, '');
  const addresses = places.filter(({ text }) => text.includes('@')).length;
  if ((words.match(/[^\s@]@[^\s@]/g) ?? []).length > addresses) return { problem: NOT_AN_ADDRESS };
  // The model's word only says whether a name such as report.pdf is meant as a sender.
  const meant = places.filter(
    ({ text, isSender }) => isSender || (asked && (text.includes(asked) || asked.includes(text))),
  );
  if (meant.length > 1) return { problem: ONE_SENDER };
  return meant[0] ? { who: meant[0].text } : {};
}

const LOUD =
  /\b(?:at once|immediately|right away|straight away|instantly|urgent|urgently|asap|wake me|at night|day or night)\b/i;
const NOT_LOUD = /\b(?:not|never|no|without|don't|dont|don’t)\b[^.;,]*$/i;

/** Whether the owner's own words ask to be told at once. "Don't wake me" doesn't. */
function isLoud(words: string): boolean {
  const found = LOUD.exec(words);
  return found !== null && !NOT_LOUD.test(words.slice(0, found.index));
}

const EVERY = /\b(?:every|each|whenever|always|all|any ?time)\b/i;

const isDay = (by: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(by) && whenSaid(by) !== undefined;

/** The midnight that ends a day, on this Mac's clock. By date: a day can have 23 hours. */
function endOf(by: string): number {
  const [year, month, day] = by.split('-').map(Number);
  return new Date(year, month - 1, day + 1).getTime();
}

/** "Friday 8 January 2027" for the day a time is on, or for the day that ends at it. */
const dateSaid = (at: number): string => whenSaid(dayName(new Date(at))) ?? '';
const lastDaySaid = (missingBy: number): string => dateSaid(missingBy - 1);

/** What the card says of how loud it is. */
function howSaid(channel: WishChannel, isAsked: boolean, name: string): string {
  if (channel === 'digest') return 'It is in the next summary, without a notification.';
  if (channel === 'now') return 'Quail tells you at once. Also at night.';
  const pause = 'Quail tells you at the next pause in what you do.';
  if (!isAsked) return `${pause} Not in your quiet hours.`;
  const why = name ? `anyone can call themselves ${name}` : 'anyone could write such a mail';
  return `${pause} Not at night: ${why}. Name an address or a domain, such as vattenfall.se, if it may wake you.`;
}

/** From whom it has to be, as the card says it. */
function whoSaid(who: string | undefined, name: string): string {
  if (who?.includes('@')) return `Only mail that is proven to come from ${who} counts.`;
  if (who) return `Mail from anyone at ${who} counts, when it is proven to come from there.`;
  const because = name ? `Quail can't check who calls themselves ${name}, so mail` : 'Mail';
  return `${because} from anybody counts, when a model finds that it is what you mean.`;
}

/** What is stored, in sentences made from it. `name`: whom the words name without an address. */
function linesOf(w: NewWant, isAsked: boolean, name: string): string[] {
  return [
    `Your words: "${w.words}".`,
    whoSaid(w.who, name),
    howSaid(w.channel, isAsked, name),
    w.again ? 'Every time such a mail comes.' : 'Once: after that quail stops watching for it.',
    ...(w.missingBy === undefined
      ? []
      : [`If it hasn't come by the end of ${lastDaySaid(w.missingBy)}, quail tells you that.`]),
    `Quail watches your mail for it until ${dateSaid(w.until)}.`,
  ];
}

/**
 * Pure: what the yes would store for these words, by what a model made of them. Code has the last word on each field,
 * and whatever it takes is on the card.
 */
export function understood(
  typed: string,
  said: Said,
  o: { now: number; hasSummaries: boolean; label?: Label },
): Understood | Refused {
  const words = typed.trim();
  const why = unfit(words);
  if (why) return { problem: why };
  if (said.about === 'other') return { problem: ONLY_MAIL };
  const from = senderIn(words, said.who);
  if ('problem' in from) return from;
  const isAsked = said.when === 'at_once' && isLoud(words);
  if (said.when === 'summary' && !o.hasSummaries) return { problem: NO_SUMMARIES };
  const channel = said.when === 'summary' ? 'digest' : isAsked && from.who ? 'now' : 'break';
  const by = said.by.trim();
  if (by && !isDay(by)) return { problem: NOT_A_DAY };
  const missingBy = by ? endOf(by) : undefined;
  if (missingBy !== undefined && (missingBy <= o.now || missingBy > o.now + (DAYS + 1) * DAY))
    return { problem: NOT_A_DAY };
  const want: NewWant = {
    ...{ words, ...(from.who && { who: from.who }), channel, again: said.every && EVERY.test(words) },
    ...(missingBy !== undefined && { missingBy }),
    label: o.label ?? OWNER_SAID,
    // Past the day there has to be time left to say that it hasn't come.
    until: Math.max(o.now + DAYS * DAY, (missingBy ?? 0) + 7 * DAY),
  };
  const name = !from.who && said.who.trim() && words.includes(said.who.trim()) ? said.who.trim() : '';
  return { want, lines: linesOf(want, isAsked, name) };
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
  'about: mail when it is something that comes by mail, such as an invoice, an answer or a booking. other when it is a time, the weather, a price or anything else.',
  'who: the address, the domain or the name it is to come from, copied from their words. Empty when they name nobody.',
  'when: at_once only when they ask to be told at once or to be woken. summary only when they ask for it in the summary. Else soon.',
  'every: true only when they want to hear of every one. Else false.',
  'by: the last day it may come, as YYYY-MM-DD, when they say by when it has to. "before the 15th" is the 14th. Empty when they say no day.',
  daysAhead(now),
];

/** As much as the form takes: five short fields. */
const MAX_TOKENS = 300;

/**
 * Asks the assistant's model what the words ask for. The request holds the words, and no conversation: what a page or a
 * mail said in the chat they were typed in can't reach it. Stores nothing.
 */
export async function readWish(
  config: Config,
  typed: string,
  o: { now: () => number; signal: AbortSignal },
): Promise<Understood | Refused> {
  const words = typed.trim();
  const why = unfit(words);
  if (why) return { problem: why };
  const answer = await askJson(config, {
    ...{ what: 'read', run: `${randomUUID()}:wish`, role: 'assistant', lines: linesFor(o.now()) },
    pieces: [{ heading: 'Their words', text: words, label: OWNER_SAID }],
    ...{ schema: wish, maxTokens: MAX_TOKENS, signal: o.signal },
  });
  if ('problem' in answer) return { problem: answer.text };
  const hasSummaries = digestTimes(config).length > 0;
  return understood(words, answer.got, { now: o.now(), hasSummaries, label: answer.label });
}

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
 * Wishes to be met once that the owner heard of: in a summary, by a notification macOS didn't refuse, or they pressed
 * something on it. Of several that went up as one only the first counts (showTogether), so its row speaks for those of
 * the same moment. A line by code for a mail nobody could read is no proof that it came.
 */
const HEARD = `SELECT DISTINCT w.id FROM wants w JOIN nudges n ON n.want = w.id
WHERE w.state = 'open' AND w.again = 0 AND NOT ${byRule('n')} AND (n.digest IS NOT NULL OR n.reaction IS NOT NULL
  OR EXISTS (SELECT 1 FROM notices o WHERE o.name = 'nudge:' || n.id AND o.went <= :now - ${ANSWER_MS}
    AND (o.counts = 1 OR EXISTS (SELECT 1 FROM notices f WHERE f.counts = 1 AND f.went = o.went
      AND f.name LIKE 'nudge:%'))))`;

/** Found, and taken back by a later look before the owner heard of it: then it was not found, and may be missing. */
const TAKEN_BACK = `n.want IS NOT NULL AND n.state = 'ended' AND n.ended_why = 'withdrawn' AND n.shown IS NULL
  AND NOT ${byRule('n')} AND NOT EXISTS (SELECT 1 FROM jobs j WHERE +j.runner = 'initiative' AND j.ref = n.topic
    AND j.state IN ('waiting', 'running'))`;

/** The day passed a day ago and the mailbox was not read since, so nobody can say whether it came. */
const BLIND = `SELECT w.* FROM wants w WHERE w.state = 'open' AND w.missing_by <= :now - ${DAY}
  AND NOT EXISTS (SELECT 1 FROM nudges n WHERE n.want = w.id)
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

/** Whether there is something to do about a wish: one was heard of, its day passed, or its time is up. */
export function wishesDue(now: number): boolean {
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM wants WHERE state = 'open' LIMIT 1").get()) return false;
  return (
    idsIn(HEARD, now).length > 0 ||
    db.prepare(`SELECT 1 FROM nudges n WHERE ${TAKEN_BACK} LIMIT 1`).get() !== undefined ||
    [MISSING, BLIND, ENDING].some((sql) => wantsIn(sql, now).length > 0) ||
    idsIn(OVER, now).length > 0
  );
}

/** The mails behind a line, newest last. */
const mailsOf = (n: Nudge): InboxItem[] =>
  getDb()
    .prepare("SELECT * FROM inbox WHERE id IN (SELECT value FROM json_each(?)) AND kind = 'mail.new' ORDER BY id")
    .all(JSON.stringify(n.woke))
    .flatMap((row) => parseInbox(row) ?? []);

const freshNudges = (): Nudge[] =>
  getDb()
    .prepare("SELECT * FROM nudges WHERE state = 'new' ORDER BY id")
    .all()
    .flatMap((row) => parseNudge(row) ?? []);

/** Another line already stands for the wish: one the owner heard of or is about to, or an older one that is as new. */
const STANDS = `SELECT 1 FROM nudges n WHERE n.want = :want AND n.id <> :id AND NOT ${byRule('n')}
  AND (n.shown IS NOT NULL OR n.state = 'ready' OR (n.state = 'new' AND n.id < :id)) LIMIT 1`;

const stands = (want: number, id: number): boolean => getDb().prepare(STANDS).get({ want, id }) !== undefined;

const readWant = (id: number): Want | undefined =>
  parseWant(getDb().prepare('SELECT * FROM wants WHERE id = ?').get(id));

/**
 * Takes the wish off a fresh line that doesn't meet it: it is over or already found, or the mail was here before the
 * wish was made. The line is then told as what it is, no louder than any other. Of a mail that was sent before and came
 * after, the owner asked to hear.
 */
function keepToOneWish(n: Nudge, now: number): void {
  const want = n.want === undefined ? undefined : readWant(n.want);
  const newest = mailsOf(n).at(-1);
  const meets =
    want?.state === 'open' &&
    (newest === undefined || newest.got >= want.made) &&
    (want.again || !stands(want.id, n.id));
  if (!meets) {
    getDb()
      .prepare(
        `UPDATE nudges SET want = NULL, kind = CASE kind WHEN 'want' THEN 'news' ELSE kind END, changed = :now
         WHERE id = :id AND state = 'new'`,
      )
      .run({ id: n.id, now });
    return;
  }
  // What was said of the wish until now: that it hasn't come, or that nobody could read this very mail.
  const before = getDb()
    .prepare(
      `SELECT n.id FROM nudges n WHERE n.want = :want AND ${byRule('n')} AND n.state IN ('new', 'ready', 'shown')
       AND (n.key = :missing OR (n.topic = :topic AND n.shown IS NULL))`,
    )
    .all({ want: want.id, missing: `want|${want.id}|missing`, topic: n.topic });
  for (const { id } of before) dropNudge(Number(id), IS_OVER, now);
}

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
  if (!want || (!want.again && stands(want.id, n.id)) || isUnwanted(newest, sender, tones)) return;
  const looks = getDb().prepare(LOOKS).all({ ref: n.topic, inbox: newest.id });
  if (looks.some(({ state }) => state === 'waiting' || state === 'running')) return;
  if (!looks.length && lookedToday(now) < LOOKS_PER_DAY) {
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

/** Mails that came while the wish waited for its day, and how many of them no model could read. */
function mailsFor(w: Want, missingBy: number): { from: number; unread: number } {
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
    const isFrom = !w.who || (sender !== undefined && fitOf(w.who, sender) === 'sure');
    return isFrom ? [{ isUnread: Number(unread) === 1 }] : [];
  });
  return { from: w.who ? mails.length : 0, unread: mails.filter(({ isUnread }) => isUnread).length };
}

/** What is said of a wish whose day passed. It says that nothing came only when quail could tell. */
function missingWords(w: Want, missingBy: number, isBlind: boolean): { title: string; body: string } {
  const title = (said: string) => headText(`${said}: "${w.words}"`, 200);
  const asked = `You asked to be told by ${lastDaySaid(missingBy)}.`;
  if (!isOwners(w))
    return { title: title("Quail can't use this wish any more"), body: 'Write it again with /tell-me-when.' };
  const unsure = title("Quail can't say whether it came");
  if (isBlind) return { title: unsure, body: `${asked} It couldn't read your mail since then. Look there yourself.` };
  const { from, unread } = mailsFor(w, missingBy);
  if (unread)
    return { title: unsure, body: `${asked} It couldn't read ${countOf(unread, 'mail')}. Look there yourself.` };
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
  const met = idsIn(HEARD, now);
  for (const want of met) db.prepare(MET).run({ now, want });
  const fresh = freshNudges();
  each(
    fresh.filter((n) => n.want !== undefined && n.said.by !== 'rule'),
    (n) => keepToOneWish(n, now),
  );
  const wishes = openWants().filter((w) => w.who && isOwners(w));
  if (wishes.length) {
    const tones = liveTones();
    each(
      fresh.filter((n) => n.want === undefined && n.said.by === 'sort' && n.key.startsWith('sort|')),
      (n) => meetByAddress(n, wishes, tones, now),
    );
  }
  db.prepare(`UPDATE nudges AS n SET want = NULL WHERE ${TAKEN_BACK}`).run();
  const missing = wantsIn(MISSING, now);
  each(missing, (w) => sayMissing(w, false, config, now));
  each(wantsIn(BLIND, now), (w) => sayMissing(w, true, config, now));
  each(wantsIn(ENDING, now), (w) => sayEnding(w, now));
  for (const id of idsIn(OVER, now)) endWant(id, 'lapsed', now);
  const said = `Wishes: ${met.length} met, ${missing.length} whose day passed.`;
  return failed.length ? `${said} Not written: ${failed.join('; ')}.` : said;
}
