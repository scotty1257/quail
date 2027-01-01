import { homedir } from 'node:os';
import { basename } from 'node:path';
import { z } from 'zod';
import { throughItsRow } from '../../apple';
import { type EffectDraft, type FileShown, NotDone } from '../../autonomy/effect';
import type { Kind } from '../../autonomy/kinds';
import { FILE_TEXT, join, type Label, UNLABELLED, unseenBy } from '../../autonomy/label';
import { clockSaid, whenSaid } from '../../autonomy/said';
import { MOST_PUT_AWAY } from '../../autonomy/words';
import { readConfig } from '../../config';
import { personOf } from '../../initiative/sender';
import type { InboxItem } from '../../keeper/types';
import { mailAccount } from '../../mail/account';
import { isMailAddress } from '../../mail/address';
import { type MailIn, mailIn } from '../../mail/data';
import { filesFor } from '../../mail/files';
import { configPath } from '../../paths';
import { resolvePath } from '../../pathutil';
import { parseDraft, parseInbox, stateRows } from '../../store/assistant';
import { getDb } from '../../store/db';
import { correspondent } from '../../store/nudges';
import { countOf } from '../../util/count';
import { headText, holdsUnseen, inOneLine, isBlank, plainLine } from '../../util/text';
import { fileList } from '../expert';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from '../registry';
import { isSecretFileName, secretPathReason } from '../sensitive';

/**
 * The owner's mail, for a session of the assistant's (docs/superpowers/specs/2026-12-27-assistant/spec-autonomy.md, 3.6
 * and 4.4): a reply in a thread, a new mail, or a draft left in their Drafts, and mails archived, marked read or
 * labelled. Security-sensitive: who gets a mail is worked out by code from the rows of the inbox and the owner's
 * correspondents, never taken from what a model writes, and src/autonomy/perform/mail.ts works it out again from the
 * same rows before it sends. Which mails are put away, and whose they are, comes from the inbox's rows alone too.
 */

/** The most people one mail goes to. */
const MOST_PEOPLE = 10;
/** The most characters of a mail's text. */
const MOST_TEXT = 20_000;
/** The most characters of a subject that a call gives. One a thread has is as the mail source kept it. */
const MOST_SUBJECT = 200;

/** Addresses nobody reads: what is sent there is lost, or answered by a machine. */
const NOBODY_READS = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster)(?:[+._-][^@]*)?@/i;

/**
 * Why a call can't be what it asks for, worded for the model. mailDraft() gives it as its `problem`. The performer that
 * meets one, working the mail out again, has sent nothing yet.
 */
class Unfit extends NotDone {}

/** The actions that put mails away, rather than write one. */
export const PUT_AWAY_ACTIONS = ['archive', 'read', 'label'] as const;
type PutAwayAction = (typeof PUT_AWAY_ACTIONS)[number];

/** The files a call sends with a mail, as both tools take them: however a small model wrote the list. */
export const MAIL_FILES = z
  .preprocess(fileList, z.array(z.string()))
  .optional()
  .describe('For a mail: paths of files to send with it, at most 10');

/** The files a call names, without blank ones. The rules, the egress guard and the card all take them from here. */
export function filesNamed(files: unknown): string[] {
  const list = fileList(files);
  if (!Array.isArray(list)) return [];
  return list.flatMap((file) => (typeof file === 'string' && file.trim() ? [file.trim()] : []));
}

/**
 * Why the file at this real path is not for a mail, whatever the owner would say to its card: it is in a place that holds
 * secrets or what quail keeps private, or its name says that it holds logins. The same from any folder, since the card is
 * made in the conversation's and looked at again without one.
 */
export function whyPrivate(path: string): string | undefined {
  const why = secretPathReason(path, homedir());
  if (why || !isSecretFileName(basename(path))) return why;
  return `${basename(path)} usually holds passwords or keys`;
}

/** When a mail goes out, as both tools take it. */
export const MAIL_AT = z
  .string()
  .optional()
  .describe('To send it later: YYYY-MM-DD HH:MM. Leave it out to send it now');

export const MAIL_FIELDS = {
  action: z.enum(['send', 'draft', ...PUT_AWAY_ACTIONS]),
  draft: z.number().int().min(1).optional().describe('A reply that draft_reply wrote, by its number'),
  thread: z.string().optional().describe('For a reply: the thread, as inbox shows it'),
  to: z
    .string()
    .optional()
    .describe('For a new mail: addresses, or the name of someone the owner writes to, separated by commas'),
  cc: z.string().optional().describe('For a reply: "all" for everyone in the thread. For a new mail: addresses'),
  subject: z.string().optional().describe("For a new mail, or in place of the draft's. A reply has its thread's"),
  text: z.string().optional().describe('The whole text of the mail, in plain text'),
  files: MAIL_FILES,
  at: MAIL_AT,
  ids: z.array(z.int()).optional().describe('For archive, read and label: the numbers inbox showed, at most 50'),
  label: z.string().optional().describe('For label: the label or folder, as the owner calls it'),
};

const MAIL_SCHEMA = z.object(MAIL_FIELDS);
export type MailArgs = z.infer<typeof MAIL_SCHEMA>;

/** What a mail is, as code worked it out from a call and the rows it names. */
export interface MailPlan {
  kind: Extract<Kind, 'mail.send' | 'mail.sendFiles' | 'mail.draft'>;
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  text: string;
  /** For a reply: the thread, and the mail it answers. */
  reply?: { thread: string; inReplyTo: string; references: readonly string[] };
  /** The draft it is, with the label of its words when those are the draft's alone. */
  draft?: { id: number; made: number; label?: Label };
  /** The files that go along, as the call names them. What is at those paths is for mailDraft() and the performer. */
  files: readonly string[];
  /** When the owner wants it to go out. Absent: at once. */
  at?: SetTime;
  /** The arguments that count, as the card shows them (EffectDraft.args), but for the files. */
  args: { readonly [name: string]: string | number };
}

/** A text of the call without the space around it; undefined for a blank one, which a small model gives for "none". */
function given(name: string, text: string | undefined, most: number): string | undefined {
  if (text === undefined || isBlank(text)) return;
  const said = text.replace(/\r\n?/g, '\n').trim();
  if (holdsUnseen(said)) throw new Unfit(`${name} holds characters that nobody can see. Write it without them.`);
  if (said.length > most) throw new Unfit(`${name} is over ${most.toLocaleString('en-US')} characters. Shorten it.`);
  return said;
}

/** A time the owner set, on the clock of one time zone. */
export interface SetTime {
  /** As the row keeps it: "2026-12-29 08:00 Europe/Zurich". */
  text: string;
  /** As the card has it: "Tuesday 29 December 2026, 08:00 (Europe/Zurich)". */
  said: string;
  /** The moment that is. */
  ms: number;
}

/** What `at` may look like. The zone is there in a saved row, and a call may name one. Seconds only as :00. */
const AT = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::00)?(?: ([A-Za-z][\w+/-]*|[+-]\d{2}:\d{2}))?$/;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The zone's name as the system has it, by default this Mac's own. Throws for one there is not. */
const zoneNamed = (timeZone?: string): string =>
  new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;

/** What the clocks of a zone show at a moment, to the minute, as if it were a time in UTC: for reckoning alone. */
function onTheClock(ms: number, timeZone: string): number {
  const digits = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' } as const;
  const parts = new Intl.DateTimeFormat('en-US', { ...digits, timeZone, hourCycle: 'h23' }).formatToParts(ms);
  const of = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(of('year'), of('month') - 1, of('day'), of('hour'), of('minute'));
}

/** The moments at which the clocks of a zone show this: none when they go forward over it, two when they go back. */
function momentsOf(shown: number, timeZone: string): number[] {
  // The clocks go by one of the two offsets they have a day before and a day after.
  const offsets = [-DAY_MS, DAY_MS].map((d) => onTheClock(shown + d, timeZone) - (shown + d));
  const moments = [...new Set(offsets)].map((offset) => shown - offset);
  return moments.filter((ms) => onTheClock(ms, timeZone) === shown);
}

/**
 * The time a call sets, or undefined for none. It is a time on the clock of this Mac as it is now, and both the card and
 * the row name that zone. So the row means the same moment for ever: 08:00 in Zurich stays that when the Mac is in
 * New York by then, and nothing here asks where the Mac is when it reads the row again. Throws Unfit for a time it
 * can't read or that isn't one moment, since a mail that was to wait must never go at once.
 */
function timeSet(at: string | undefined): SetTime | undefined {
  if (at === undefined || isBlank(at)) return undefined;
  const asked = at.trim();
  const shown = `"${headText(inOneLine(asked), 60)}"`;
  const unreadable = `Quail can't read ${shown} as a time. Write at as YYYY-MM-DD HH:MM, in 24-hour time.`;
  const [, day, hour, minute, named] = AT.exec(asked) ?? [];
  if (!day) throw new Unfit(unreadable);
  let zone: string;
  try {
    zone = zoneNamed(named);
  } catch {
    throw new Unfit(unreadable);
  }
  const clock = `${day} ${hour.padStart(2, '0')}:${minute}`;
  const said = whenSaid(clock);
  if (!said) throw new Unfit(`${shown} doesn't exist on the calendar or the clock. Give a real date and time.`);
  const inZone = `${said} (${zone})`;
  const [ms, second] = momentsOf(Date.parse(`${clock.replace(' ', 'T')}:00Z`), zone);
  if (ms === undefined) throw new Unfit(`${inZone} doesn't exist: the clocks go forward over it. Give another time.`);
  if (second !== undefined)
    throw new Unfit(`${inZone} comes twice, because the clocks go back. Give a time before or after that hour.`);
  return { text: `${clock} ${zone}`, said: inZone, ms };
}

/** The time a call sets, which only a mail that is sent can wait for: the rest would be done at once. Throws Unfit. */
function timeFor({ action, at }: Pick<MailArgs, 'action' | 'at'>): SetTime | undefined {
  if (at !== undefined && !isBlank(at) && action !== 'send')
    throw new Unfit(`at is only for action=send. action=${action} is done at once: leave at out.`);
  return timeSet(at);
}

/**
 * A time the owner wrote in place of the one on a card, on the clock that card names: theirs says "(Europe/Zurich)"
 * beside it, wherever the Mac is by now.
 */
export function onSameClock(at: string, saved: string): string {
  const [zone, isNamed] = [AT.exec(saved.trim())?.[4], AT.exec(at.trim())?.[4]];
  return zone && !isNamed && !isBlank(at) ? `${at.trim()} ${zone}` : at;
}

/** How long ahead a mail can be planned. */
const MOST_DAYS_AHEAD = 60;
/** The summary of the refusal of a time that is over. The desk knows it by this, since a card can outlast its time. */
export const TIME_PASSED = 'time passed';
/** The summary of the refusal while the assistant is off: a switch the owner can turn, so their card stays. */
export const ASSISTANT_OFF = 'the assistant is off';

/** Why a mail can't wait for this time, by the clock and the settings as they are now. */
function planProblem({ ms, said }: SetTime, now: number): { output: string; summary?: string } | undefined {
  // Only the keeper sends it then, and there is none while the assistant is off. Before the rest: nothing is sent then
  // whatever the time is, and this alone leaves the owner's card as it is.
  if (!readConfig(configPath()).assistant.on)
    return {
      output: 'Quail can only send later while the assistant is on. Turn it on first.',
      summary: ASSISTANT_OFF,
    };
  if (ms <= now)
    return {
      output: `${said} has passed, so nothing was planned. It is now ${clockSaid(now, now)}. Give a later time.`,
      summary: TIME_PASSED,
    };
  if (ms > now + MOST_DAYS_AHEAD * DAY_MS)
    return { output: `Quail can plan a mail for at most ${MOST_DAYS_AHEAD} days ahead. Give an earlier time.` };
  return undefined;
}

/**
 * What speaks against sending a mail at the time its call sets (ToolDef.refusal), for both tools. Apart from
 * mailDraft(), which has no clock, as the card is worked out again from its row.
 */
export async function mailRefusal({ action, at }: Pick<MailArgs, 'action' | 'at'>): Promise<ToolResult | undefined> {
  try {
    const set = timeFor({ action, at });
    const problem = set && planProblem(set, Date.now());
    return problem && { ...problem, isError: true };
  } catch (e) {
    if (e instanceof Unfit) return { output: e.message, isError: true };
    throw e;
  }
}

/** Whether a saved call of `mail` answers somebody in their thread, where they may have written again meanwhile. */
export const isAnswer = ({ action, draft, thread }: { readonly [name: string]: unknown }): boolean =>
  action === 'send' && (draft !== undefined || (typeof thread === 'string' && !isBlank(thread)));

/** The subject of a new mail, or one in place of a draft's. */
function subjectGiven(subject: string | undefined): string | undefined {
  if (subject !== undefined && /\p{Cc}/u.test(subject.trim()))
    throw new Unfit('subject is one line. Write it without a line break or a tab.');
  return given('subject', subject, MOST_SUBJECT);
}

function textOf(text: string | undefined): string {
  const said = given('text', text, MOST_TEXT);
  if (said === undefined) throw new Unfit('text is required: a blank mail is not sent.');
  return said;
}

/** Why quail doesn't write to this address, or undefined. `own` is the owner's. */
function addressProblem(address: string, own: string): string | undefined {
  // An address the lookalike rule is for has no place in a header (core 4.1).
  if (/[^\x20-\x7e]/.test(address))
    return `Quail can't send to an address with letters that look like others: ${inOneLine(address)}.`;
  if (!isMailAddress(address)) return `"${headText(address, 80)}" is not a mail address quail can send to.`;
  if (address === own.toLowerCase()) return 'That is your own address. Use a note or a reminder instead.';
  if (NOBODY_READS.test(address)) return `Nobody reads mail sent to ${address}.`;
  return undefined;
}

/** Who gets a mail, once each, in lower case and in the order given. Throws Unfit for one quail doesn't write to. */
function people(addresses: readonly string[], own: string): string[] {
  const all = [...new Set(addresses.map((a) => a.toLowerCase()))];
  for (const address of all) {
    const problem = addressProblem(address, own);
    if (problem) throw new Unfit(problem);
  }
  return all;
}

/** The words of a name, for comparing one with another: "Dana K." and "dana k" are the same. */
const wordsOf = (name: string): string =>
  ` ${name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

/**
 * The one address among the owner's correspondents whose name has these words, for a call that names a person: a
 * model can't put an address of its own in their place. Throws Unfit when there are none or several.
 */
function addressNamed(name: string): string {
  const asked = wordsOf(name);
  const rows = getDb().prepare('SELECT address, name FROM correspondents WHERE name IS NOT NULL').all();
  const found = rows
    .filter((row) => typeof row.name === 'string' && wordsOf(row.name).includes(asked))
    .map((row) => String(row.address))
    .sort();
  const [only, ...more] = found;
  const shown = headText(plainLine(name), 60);
  if (!only || asked.trim() === '') throw new Unfit(`Quail knows no address for ${shown}. Ask for it.`);
  if (more.length) {
    const count = found.length === 2 ? 'two' : String(found.length);
    throw new Unfit(`There are ${count} you may mean: ${found.join(', ')}. Ask which.`);
  }
  return only;
}

const isAll = (cc: string | undefined): boolean => cc?.trim().toLowerCase() === 'all';

const ALL_IS_FOR_A_REPLY = 'cc "all" is for a reply. Name the people for a new mail.';

/**
 * The addresses of a list of a new mail as a call gives it: an entry without an `@` is a name. "all" is none, though a
 * correspondent called "All Staff" would match it.
 */
function addressesIn(list: string | undefined): string[] {
  if (list === undefined || isBlank(list)) return [];
  const entries = list
    .split(/[,;\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.some(isAll)) throw new Unfit(ALL_IS_FOR_A_REPLY);
  return entries.map((entry) => (entry.includes('@') ? entry : addressNamed(entry)));
}

/**
 * A thread's rows that are mails, the newest first. That the owner read one elsewhere or put it away is a row of the
 * thread too, from nobody and without a text.
 */
const THREAD = `SELECT * FROM inbox WHERE source = 'mail' AND thread = ? AND kind IN ('mail.new', 'mail.old', 'mail.sent')
ORDER BY at DESC, id DESC LIMIT 200`;

/** A mail that came, as the mail source wrote it; undefined for a row that isn't one. */
function received(item: InboxItem): MailIn | undefined {
  if (item.kind !== 'mail.new' && item.kind !== 'mail.old') return undefined;
  return mailIn.safeParse(item.data).data;
}

/** The mails of a thread, the newest first. Throws Unfit for one quail has no rows of, or can't read all of. */
function threadRows(thread: string): InboxItem[] {
  const rows = getDb().prepare(THREAD).all(thread);
  if (!rows.length)
    throw new Unfit(`There is no mail thread "${headText(inOneLine(thread), 60)}". Use the inbox tool first.`);
  const items = rows.flatMap((row) => parseInbox(row) ?? []);
  if (items.length < rows.length) throw new Unfit("Quail can't read all of that thread, so it writes no reply.");
  return items;
}

/** The newest mail of a thread that came from somebody else than the owner. */
function newestFromOthers(items: readonly InboxItem[], own: string): { item: InboxItem; mail: MailIn } | undefined {
  for (const item of items) {
    const mail = received(item);
    if (mail && mail.from.toLowerCase() !== own.toLowerCase()) return { item, mail };
  }
  return undefined;
}

/**
 * A Message-ID as src/mail/send.ts writes one, without its angle brackets. A reply to one that isn't would be refused
 * there after the owner said yes, so the card refuses it first. A copy of send.ts's ID, which this file can't load
 * (test/layering.test.ts); test/mail-send.test.ts keeps the two the same.
 */
export const MESSAGE_ID = /^[^\s<>\p{Cc}]{3,250}$/u;

/**
 * `<first 32 characters of the key>@<domain of the owner's address>`, without the angle brackets (core 14). The mail
 * source knows a mail of quail's in Sent by it, and so the label of its words (src/keeper/sources/mail.ts, madeOf); a
 * wait for the answer to it knows the answer by it (later.ts).
 */
export const messageIdOf = (key: string, own: string): string =>
  `${key.slice(0, 32)}@${own.slice(own.lastIndexOf('@') + 1).toLowerCase()}`;

/** `Re: ` and the subject of the mail it answers, as mail programs write it. */
const replySubject = (title: string): string => (/^re:/i.test(title.trim()) ? title.trim() : `Re: ${title.trim()}`);

/**
 * A reply in `thread`: to who wrote its newest mail that isn't the owner's, and with `all`, to everyone else in that mail
 * as well. Every address comes from the row.
 */
function replyIn(thread: string, all: boolean, own: string) {
  const newest = newestFromOthers(threadRows(thread), own);
  if (!newest)
    throw new Unfit(
      'Nobody but you has written in that thread, so there is nobody to answer. Write a new mail instead.',
    );
  const { item, mail } = newest;
  if (!mail.from) throw new Unfit("Quail can't tell who wrote the newest mail in that thread.");
  if (!mail.messageId)
    throw new Unfit(
      "The newest mail in that thread has no id, so quail can't answer it there. Write a new mail instead.",
    );
  if (!MESSAGE_ID.test(mail.messageId))
    throw new Unfit(
      "The newest mail in that thread has an id quail can't use, so it can't answer it there. Write a new mail instead.",
    );
  const sender = mail.from.toLowerCase();
  const others = all ? [...mail.to, ...mail.cc].map((a) => a.toLowerCase()) : [];
  const to = people([sender], own);
  const cc = people(
    others.filter((a) => a !== sender && a !== own.toLowerCase()),
    own,
  );
  const subject = replySubject(item.title);
  if (/\p{Cc}/u.test(subject))
    throw new Unfit('The subject of that thread has a line break or a tab in it. Write a new mail instead.');
  if (holdsUnseen(subject))
    throw new Unfit('The subject of that thread holds characters that nobody can see. Write a new mail instead.');
  // A reference that isn't an id is only lost threading: the mail still answers the one in In-Reply-To.
  const references = [...new Set([...mail.references.filter((id) => MESSAGE_ID.test(id)), mail.messageId])];
  return { to, cc, subject, reply: { thread, inReplyTo: mail.messageId, references } };
}

const DRAFTED = z.object({ thread: z.string(), text: z.string() });

/** A reply that draft_reply wrote. */
function draftRow(id: number): { thread: string; text: string; made: number; label: Label } {
  const row = parseDraft(getDb().prepare('SELECT * FROM drafts WHERE id = ?').get(id));
  if (!row) throw new Unfit(`There is no draft #${id}. Use draft_reply first.`);
  if (row.kind !== 'mail.send') throw new Unfit(`Draft #${id} is for a message, not a mail.`);
  const args = DRAFTED.safeParse(row.args).data;
  if (!args) throw new Unfit(`Quail can't read draft #${id}.`);
  return { ...args, made: row.made, label: row.label };
}

/** The object without the keys that have no value: a row keeps no argument that says nothing. */
function filled(args: Record<string, string | number | undefined>): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(args).filter((entry): entry is [string, string | number] => entry[1] !== undefined),
  );
}

/**
 * What a mail call is, worked out from its arguments, quail's rows and the owner's address `own`. Throws Unfit. The
 * performer calls it again before it sends, so a row means what it meant when the owner said yes, or nothing goes.
 */
export function planMail(a: MailArgs, own: string): MailPlan {
  if (isPutAway(a.action)) throw new Unfit(`action=${a.action} writes no mail.`);
  const files = filesNamed(a.files);
  const sends = files.length ? 'mail.sendFiles' : 'mail.send';
  const at = timeFor(a);
  const common = { kind: a.action === 'draft' ? 'mail.draft' : sends, files, ...(at && { at }) } as const;
  const cc = isAll(a.cc) ? 'all' : undefined;
  if (a.draft !== undefined) {
    const draft = draftRow(a.draft);
    const [subject, text] = [subjectGiven(a.subject), given('text', a.text, MOST_TEXT)];
    const reply = replyIn(draft.thread, isAll(a.cc), own);
    const isAsWritten = subject === undefined && text === undefined;
    return {
      ...{ ...common, ...reply, subject: subject ?? reply.subject, text: text ?? textOf(draft.text) },
      draft: { id: a.draft, made: draft.made, ...(isAsWritten && { label: draft.label }) },
      args: filled({ action: a.action, draft: a.draft, cc, subject, text, at: at?.text }),
    };
  }
  if (a.thread !== undefined && !isBlank(a.thread)) {
    const thread = a.thread.trim();
    const text = textOf(a.text);
    const reply = replyIn(thread, isAll(a.cc), own);
    return { ...common, ...reply, text, args: filled({ action: a.action, thread, cc, text, at: at?.text }) };
  }
  const to = people(addressesIn(a.to), own);
  if (!to.length) throw new Unfit('to is required for a new mail: an address, or the name of someone you write to.');
  const copied = people(addressesIn(a.cc), own).filter((address) => !to.includes(address));
  const subject = subjectGiven(a.subject);
  if (subject === undefined) throw new Unfit('subject is required for a new mail.');
  const text = textOf(a.text);
  const args = filled({
    ...{ action: a.action, to: to.join(', '), cc: copied.join(', ') || undefined },
    ...{ subject, text, at: at?.text },
  });
  return { ...common, to, cc: copied, subject, text, args };
}

/** Everyone a mail goes to, in lower case and in order, as a scope and a grant name them. */
export const everyoneIn = ({ to, cc }: Pick<MailPlan, 'to' | 'cc'>): string[] => [...new Set([...to, ...cc])].sort();

/** The rows of a card for a mail: who gets it, its subject, and when it goes out if that isn't at once. */
export function mailRows({
  to,
  cc,
  subject,
  at,
}: Pick<MailPlan, 'to' | 'cc' | 'subject' | 'at'>): EffectDraft['shown']['rows'] {
  return [
    { label: 'To', value: to.join(', ') },
    ...(cc.length ? [{ label: 'Cc', value: cc.join(', ') }] : []),
    { label: 'Subject', value: subject },
    ...(at ? [{ label: 'Goes out', value: at.said }] : []),
  ];
}

/** Why a draft is asked about each time: the owner's mail program sends it with one press, and shows no card of quail's. */
export const DRAFT_ASKS =
  "a draft is one press away from being sent, and quail didn't write this one from its thread alone";

/**
 * Whether a draft may be left without asking: draft_reply wrote it, unchanged, as a reply to its thread's people as
 * code finds them, and its words hold nothing that one of them has not seen (spec-autonomy 3.6). A file is no such words.
 */
const isOwnDraft = (plan: MailPlan): boolean =>
  !plan.files.length &&
  !!plan.reply &&
  !!plan.draft?.label &&
  !unseenBy(plan.draft.label, [...plan.to, ...plan.cc]).length;

/** What a mail carries that its session's own labels don't say: a draft's words alone, and what is in its files. */
function contentOf({ draft }: MailPlan, hasFiles: boolean, hasRead: Label | undefined): Label | undefined {
  if (!hasFiles) return draft?.label;
  return join(draft?.label ?? hasRead ?? UNLABELLED, FILE_TEXT);
}

/** What the card calls a mail with so many files: "mail with a file". */
function withFiles(what: string, count: number): string {
  if (!count) return what;
  return `${what} with ${count === 1 ? 'a file' : `${count} files`}`;
}

/** The card and the place of a planned mail. `files` are its files as they are now, and `hasRead` what led to it. */
function draftOf(plan: MailPlan, own: string, files: FileShown[], hasRead: Label | undefined): EffectDraft {
  const content = contentOf(plan, files.length > 0, hasRead);
  const everyone = everyoneIn(plan);
  const isDraft = plan.kind === 'mail.draft';
  return {
    kind: plan.kind,
    scope: isDraft ? `drafts:${own.toLowerCase()}` : `to:${everyone.join(',')}`,
    recipients: isDraft ? [] : everyone,
    // The real paths: the card is looked at again from another folder, and the performer opens no other ones.
    args: { ...plan.args, ...(files.length && { files: files.map(({ path }) => path) }) },
    shown: {
      title: `${withFiles(isDraft ? 'Leave a draft' : 'Send a mail', files.length)} to ${plan.to.join(', ')}`,
      rows: mailRows(plan),
      body: plan.text,
      ...(files.length && { files }),
    },
    ...(content && { content }),
    ...(plan.at && { notBefore: plan.at.ms }),
    ...(isDraft && !isOwnDraft(plan) && { asks: DRAFT_ASKS }),
  };
}

const MOST_PEOPLE_SAID = `A mail goes to at most ${MOST_PEOPLE} people.`;

const isPutAway = (action: string): action is PutAwayAction => (PUT_AWAY_ACTIONS as readonly string[]).includes(action);

/** The most mails one call puts away. The inbox tool shows ten at a time, so more is a search gone wide. */
const MOST_MAILS = 50;
/** The most labels a problem names. */
const MOST_LABELS_SAID = 30;

/** One mail to put away, as the inbox has it. */
export interface MailToPutAway {
  /** Its number in the inbox. */
  id: number;
  messageId: string;
  /** In lower case, as the mail source wrote it. */
  from: string;
  /** The owner's server proved that it comes from `from`, or from its domain (personOf). */
  proven: boolean;
  subject: string;
  /** It was read before quail first saw it. */
  readFirst: boolean;
  /** When the mail source first noted that it was read elsewhere, or had left the Inbox. */
  readAt?: number;
  goneAt?: number;
  sorted?: MailIn['sorted'];
}

/** What putting mails away is, as code worked it out from a call and the rows it names. */
export interface PutAwayPlan {
  kind: Extract<Kind, 'mail.file' | 'mail.label'>;
  action: PutAwayAction;
  mails: readonly MailToPutAway[];
  /** For label: the label, or the folder where the server has no labels. */
  label?: { name: string; gmail: boolean };
  /** `from:<address>` when every mail is proven to be from that one address, else `mailbox:<own address>`. */
  scope: string;
  /** The one sender the scope names. */
  sender?: string;
  shown: EffectDraft['shown'];
  args: { readonly [name: string]: string | number | readonly number[] };
}

/** The labels the mail source found the last time it opened (src/keeper/sources/mail.ts). */
const KNOWN_LABELS = z.object({ gmail: z.boolean(), names: z.array(z.string()) });

/** The owner's own labels or folders. Throws Unfit when quail hasn't seen them, or can't read what it noted. */
function knownLabels(): z.infer<typeof KNOWN_LABELS> {
  const row = stateRows(['mail.labels']).get('mail.labels');
  let known: z.infer<typeof KNOWN_LABELS> | undefined;
  try {
    known = row && KNOWN_LABELS.safeParse(JSON.parse(row.value)).data;
  } catch {
    known = undefined;
  }
  if (!known) throw new Unfit("Quail doesn't know your labels yet. Try again once it has looked at your mail.");
  return known;
}

/** The label a call names, letter for letter as the server has it. Quail makes none. */
function labelNamed(asked: string | undefined): { name: string; gmail: boolean } {
  if (asked === undefined || isBlank(asked)) throw new Unfit('label is required for action=label: its name.');
  const name = asked.trim();
  const { gmail, names } = knownLabels();
  if (names.includes(name)) return { name, gmail };
  const what = gmail ? 'label' : 'folder';
  const there = names.slice(0, MOST_LABELS_SAID).map((n) => inOneLine(n));
  const choices = there.length ? `There are: ${there.join(', ')}.` : `You have none, and quail makes no ${what}s.`;
  throw new Unfit(`There is no ${what} "${headText(inOneLine(name), 60)}". ${choices}`);
}

/** That a mail went out of the Inbox, or was read, as the mail source noted it afterwards. */
const CHANGED = `SELECT rev, min(got) AS got FROM inbox WHERE source = 'mail' AND external = ? AND rev IN ('gone', 'read')
GROUP BY rev`;

const NOT_A_MAIL = (id: number) =>
  `There is no mail #${id} in the inbox. Use the inbox tool, and give a number it shows.`;

/**
 * The mail of an inbox row, for putting it away. Throws Unfit for a number that is no mail quail can find again by its
 * Message-ID, and, at the card, for one that has left the Inbox since: a mail that isn't there can't be put away now.
 */
function mailOfRow(id: number, atCard: boolean): MailToPutAway {
  const row = getDb().prepare('SELECT * FROM inbox WHERE id = ?').get(id);
  if (!row) throw new Unfit(NOT_A_MAIL(id));
  const item = parseInbox(row);
  if (!item) throw new Unfit(`Quail can't read mail #${id}, so it puts nothing away.`);
  if (item.source !== 'mail' || (item.kind !== 'mail.new' && item.kind !== 'mail.old')) throw new Unfit(NOT_A_MAIL(id));
  const data = mailIn.safeParse(item.data).data;
  if (!data) throw new Unfit(`Quail can't read mail #${id}, so it puts nothing away.`);
  if (!MESSAGE_ID.test(data.messageId))
    throw new Unfit(`Mail #${id} has no id quail can find it by, so it stays where it is.`);
  const changed = new Map(
    getDb()
      .prepare(CHANGED)
      .all(item.external)
      .map((r) => [String(r.rev), Number(r.got)]),
  );
  const [readAt, goneAt] = [changed.get('read'), changed.get('gone')];
  if (atCard && goneAt !== undefined) throw new Unfit(`Mail #${id} is not in the inbox any more.`);
  return {
    ...{ id, messageId: data.messageId, from: data.from.toLowerCase(), proven: personOf(item, data) !== undefined },
    ...{ subject: item.title, readFirst: data.read === true },
    ...(readAt !== undefined && { readAt }),
    ...(goneAt !== undefined && { goneAt }),
    ...(data.sorted && { sorted: data.sorted }),
  };
}

/** The mails a call names, once each, in the order of their numbers. */
function mailsOf(ids: readonly number[] | undefined, action: PutAwayAction, atCard: boolean): MailToPutAway[] {
  const asked = [...new Set(ids ?? [])].sort((a, b) => a - b);
  if (!asked.length) throw new Unfit(`ids is required for action=${action}: the numbers inbox shows.`);
  if (asked.length > MOST_MAILS)
    throw new Unfit(`That is ${asked.length} mails. Put away at most ${MOST_MAILS} at once.`);
  const mails = asked.map((id) => mailOfRow(id, atCard));
  const twice = mails.find((m, i) => mails.findIndex((o) => o.messageId === m.messageId) !== i);
  if (twice) throw new Unfit(`Mail #${twice.id} is the same mail as another of these. Give each once.`);
  return mails;
}

/** What the card says it does. */
function titleOf(
  action: PutAwayAction,
  count: string,
  sender: string | undefined,
  label?: { name: string; gmail: boolean },
) {
  if (action === 'archive') return `Archive ${count}${sender ? ` from ${sender}` : ''}`;
  if (action === 'read') return `Mark ${count} read`;
  const name = inOneLine(label?.name ?? '');
  return label?.gmail ? `Label ${count}: ${name}` : `Move ${count} to ${name}`;
}

/** Why a mail that is put away waits for the owner in the background, whatever they allowed (spec-autonomy 3.6). */
function asksOf(mails: readonly MailToPutAway[]): string | undefined {
  const why = [
    mails.length > MOST_PUT_AWAY ? `it is ${mails.length} mails at once` : undefined,
    mails.some((m) => m.from && correspondent(m.from)) ? 'you write to this person' : undefined,
    mails.some((m) => m.sorted === undefined || m.sorted === 'now') ? 'the mail looked urgent' : undefined,
  ].filter((reason) => reason !== undefined);
  return why.length ? why.join(', and ') : undefined;
}

/**
 * What a call that puts mails away is, from its arguments, the inbox's rows and the labels quail saw. Throws Unfit.
 * `atCard`: for a card, where a mail that has left the Inbox is refused. The performer works it out again, and lets the
 * server say what is where.
 */
export function planPutAway(a: MailArgs, own: string, { atCard }: { atCard: boolean }): PutAwayPlan {
  if (!isPutAway(a.action)) throw new Unfit(`action=${a.action} puts no mail away.`);
  timeFor(a);
  const action = a.action;
  const label = action === 'label' ? labelNamed(a.label) : undefined;
  const mails = mailsOf(a.ids, action, atCard);
  const senders = [...new Set(mails.map((m) => m.from))];
  const [only] = senders;
  // Only a sender the owner's server proved: anyone can write any From, and a yes for a shop is for the shop's mail.
  const sender = senders.length === 1 && isMailAddress(only) && mails.every((m) => m.proven) ? only : undefined;
  return {
    ...{ kind: action === 'label' ? 'mail.label' : 'mail.file', action, mails, ...(label && { label }) },
    ...{ scope: sender ? `from:${sender}` : `mailbox:${own.toLowerCase()}`, ...(sender && { sender }) },
    shown: {
      title: titleOf(action, countOf(mails.length, 'mail'), sender, label),
      rows: mails.map((m) => ({
        label: m.from ? inOneLine(m.from) : 'Unknown sender',
        value: headText(inOneLine(m.subject), MOST_SUBJECT) || '(no subject)',
      })),
    },
    args: { action, ids: mails.map((m) => m.id), ...(label && { label: label.name }) },
  };
}

/** The card of a call that puts mails away. Asked about in the background as asksOf() says; a chat asks anyway. */
function putAwayDraft(a: MailArgs, own: string, inBackground: boolean): EffectDraft {
  const plan = planPutAway(a, own, { atCard: true });
  const asks = inBackground ? asksOf(plan.mails) : undefined;
  return {
    ...{ kind: plan.kind, scope: plan.scope, recipients: [], args: plan.args, shown: plan.shown },
    ...(asks && { asks }),
  };
}

/** Why there can be no mail at all: the owner hasn't set theirs up. */
export const NOT_SET_UP = "Your mail isn't set up. Run quail mail setup.";

/**
 * What a call of `mail` would do (ToolDef.effect), and for the chat's `assistant` tool the same: from the arguments,
 * quail's rows, the settings and the files it names, without the network or a clock.
 */
export function mailDraft(
  a: MailArgs,
  ctx: Pick<ToolContext, 'config'> & Partial<Pick<ToolContext, 'background' | 'cwd' | 'hasRead'>>,
): EffectDraft | { problem: string } | undefined {
  const own = mailAccount(ctx.config)?.address;
  if (!own) return { problem: NOT_SET_UP };
  try {
    if (isPutAway(a.action)) return putAwayDraft(a, own, ctx.background !== undefined);
    const plan = planMail(a, own);
    const count = everyoneIn(plan).length;
    if (count > MOST_PEOPLE) return { problem: `That is ${count} people. ${MOST_PEOPLE_SAID}` };
    const { cwd = homedir(), hasRead } = ctx;
    const files = filesFor(
      plan.files.map((file) => resolvePath(cwd, file)),
      whyPrivate,
    );
    return 'problem' in files ? files : draftOf(plan, own, files, hasRead);
  } catch (e) {
    if (e instanceof Unfit) return { problem: e.message };
    throw e;
  }
}

/**
 * What a call brings into the conversation: what it looked up, whom the owner writes to and who is in a thread, which a
 * problem can name. Nobody else has seen that list.
 */
export const MAIL_LOOKED_UP: Label = { writers: ['owner'], holds: { mail: [] } };

/** The call in a few words, for its line in the transcript. */
function mailLabel(a: MailArgs): string {
  if (isPutAway(a.action)) return `${a.action} ${countOf(a.ids?.length ?? 0, 'mail')}`;
  const what = a.action === 'draft' ? 'draft' : 'send';
  if (a.draft !== undefined) return `${what} #${a.draft}`;
  if (a.thread && !isBlank(a.thread)) return `${what} reply`;
  return `${what} to ${headText(plainLine(a.to ?? ''), 60)}`;
}

/** What the owner is asked about, whole: who gets it stands on no other line of the question. */
function cardText(a: MailArgs, ctx: ToolContext): string | undefined {
  const draft = mailDraft(a, ctx);
  if (!draft || 'problem' in draft) return;
  const { title, rows, body, files = [] } = draft.shown;
  const lines = [...rows.map(({ label, value }) => `${label}: ${value}`), ...files.map(({ path }) => `File: ${path}`)];
  return [title, ...lines, '', body ?? ''].join('\n');
}

/**
 * The mail tool of a background session. A chat has none: there the `assistant` tool calls mailDraft(). Every call goes
 * through its row in `effects`, so run() is never called for one.
 */
export const mailTool = defineTool({
  name: 'mail',
  description: [
    "Writes the owner's mail.",
    'action=send sends one, action=draft leaves it in their Drafts.',
    'A reply: draft (a number from draft_reply), or thread and text. Code finds who gets it in the thread.',
    'A new mail: to, subject and text.',
    'files sends files with it: the owner is always asked first.',
    'at sends it later, at that time.',
    'action=archive takes mails out of the Inbox, action=read marks them read, action=label gives them a label (label): ids, the numbers inbox shows.',
  ].join(' '),
  schema: MAIL_SCHEMA,
  risk: 'write',
  traits: traitsFor({
    planMode: 'hidden',
    sendsOut: true,
    // So a rule that keeps a file from being read keeps it from being sent as well.
    underReadRules: true,
    readsFiles: (a) => (a.action === 'send' || a.action === 'draft' ? filesNamed(a.files) : []),
  }),
  brings: () => MAIL_LOOKED_UP,
  label: mailLabel,
  effect: mailDraft,
  refusal: mailRefusal,
  preview: async (a, ctx) => cardText(a, ctx),
  run: async () => throughItsRow(),
});
