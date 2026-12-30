import { z } from 'zod';
import { throughItsRow } from '../../apple';
import { type EffectDraft, NotDone } from '../../autonomy/effect';
import type { Kind } from '../../autonomy/kinds';
import { type Label, unseenBy } from '../../autonomy/label';
import type { InboxItem } from '../../keeper/types';
import { mailAccount } from '../../mail/account';
import { isMailAddress } from '../../mail/address';
import { type MailIn, mailIn } from '../../mail/data';
import { parseDraft, parseInbox } from '../../store/assistant';
import { getDb } from '../../store/db';
import { headText, holdsUnseen, inOneLine, isBlank, plainLine } from '../../util/text';
import { defineTool, type ToolContext, traitsFor } from '../registry';

/**
 * The owner's mail, for a session of the assistant's (docs/superpowers/specs/2026-12-27-assistant/spec-autonomy.md, 3.6
 * and 4.4): a reply in a thread, a new mail, or a draft left in their Drafts. Security-sensitive: who gets a mail is
 * worked out by code from the rows of the inbox and the owner's correspondents, never taken from what a model writes,
 * and src/autonomy/perform/mail.ts works it out again from the same rows before it sends.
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

export const MAIL_FIELDS = {
  action: z.enum(['send', 'draft']),
  draft: z.number().int().min(1).optional().describe('A reply that draft_reply wrote, by its number'),
  thread: z.string().optional().describe('For a reply: the thread, as inbox shows it'),
  to: z
    .string()
    .optional()
    .describe('For a new mail: addresses, or the name of someone the owner writes to, separated by commas'),
  cc: z.string().optional().describe('For a reply: "all" for everyone in the thread. For a new mail: addresses'),
  subject: z.string().optional().describe("For a new mail, or in place of the draft's. A reply has its thread's"),
  text: z.string().optional().describe('The whole text of the mail, in plain text'),
};

const MAIL_SCHEMA = z.object(MAIL_FIELDS);
export type MailArgs = z.infer<typeof MAIL_SCHEMA>;

/** What a mail is, as code worked it out from a call and the rows it names. */
export interface MailPlan {
  kind: Extract<Kind, 'mail.send' | 'mail.draft'>;
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  text: string;
  /** For a reply: the thread, and the mail it answers. */
  reply?: { thread: string; inReplyTo: string; references: readonly string[] };
  /** The draft it is, with the label of its words when those are the draft's alone. */
  draft?: { id: number; made: number; label?: Label };
  /** The arguments that count, as the card shows them (EffectDraft.args). */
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
  const kind = a.action === 'draft' ? 'mail.draft' : 'mail.send';
  const cc = isAll(a.cc) ? 'all' : undefined;
  if (a.draft !== undefined) {
    const draft = draftRow(a.draft);
    const [subject, text] = [subjectGiven(a.subject), given('text', a.text, MOST_TEXT)];
    const reply = replyIn(draft.thread, isAll(a.cc), own);
    const isAsWritten = subject === undefined && text === undefined;
    return {
      ...{ kind, ...reply, subject: subject ?? reply.subject, text: text ?? textOf(draft.text) },
      draft: { id: a.draft, made: draft.made, ...(isAsWritten && { label: draft.label }) },
      args: filled({ action: a.action, draft: a.draft, cc, subject, text }),
    };
  }
  if (a.thread !== undefined && !isBlank(a.thread)) {
    const thread = a.thread.trim();
    const text = textOf(a.text);
    return { kind, ...replyIn(thread, isAll(a.cc), own), text, args: filled({ action: a.action, thread, cc, text }) };
  }
  const to = people(addressesIn(a.to), own);
  if (!to.length) throw new Unfit('to is required for a new mail: an address, or the name of someone you write to.');
  const copied = people(addressesIn(a.cc), own).filter((address) => !to.includes(address));
  const subject = subjectGiven(a.subject);
  if (subject === undefined) throw new Unfit('subject is required for a new mail.');
  const text = textOf(a.text);
  const args = filled({ action: a.action, to: to.join(', '), cc: copied.join(', ') || undefined, subject, text });
  return { kind, to, cc: copied, subject, text, args };
}

/** Everyone a mail goes to, in lower case and in order, as a scope and a grant name them. */
export const everyoneIn = ({ to, cc }: Pick<MailPlan, 'to' | 'cc'>): string[] => [...new Set([...to, ...cc])].sort();

/** The rows of a card for a mail: who gets it, and its subject. */
export function mailRows({ to, cc, subject }: Pick<MailPlan, 'to' | 'cc' | 'subject'>): EffectDraft['shown']['rows'] {
  return [
    { label: 'To', value: to.join(', ') },
    ...(cc.length ? [{ label: 'Cc', value: cc.join(', ') }] : []),
    { label: 'Subject', value: subject },
  ];
}

/** Why a draft is asked about each time: the owner's mail program sends it with one press, and shows no card of quail's. */
export const DRAFT_ASKS =
  "a draft is one press away from being sent, and quail didn't write this one from its thread alone";

/**
 * Whether a draft may be left without asking: draft_reply wrote it, unchanged, as a reply to its thread's people as
 * code finds them, and its words hold nothing that one of them has not seen (spec-autonomy 3.6).
 */
const isOwnDraft = (plan: MailPlan): boolean =>
  !!plan.reply && !!plan.draft?.label && !unseenBy(plan.draft.label, [...plan.to, ...plan.cc]).length;

/** The card and the place of a planned mail. */
function draftOf(plan: MailPlan, own: string): EffectDraft {
  const everyone = everyoneIn(plan);
  const isDraft = plan.kind === 'mail.draft';
  return {
    kind: plan.kind,
    scope: isDraft ? `drafts:${own.toLowerCase()}` : `to:${everyone.join(',')}`,
    recipients: isDraft ? [] : everyone,
    args: plan.args,
    shown: {
      title: `${isDraft ? 'Leave a draft to' : 'Send a mail to'} ${plan.to.join(', ')}`,
      rows: mailRows(plan),
      body: plan.text,
    },
    ...(plan.draft?.label && { content: plan.draft.label }),
    ...(isDraft && !isOwnDraft(plan) && { asks: DRAFT_ASKS }),
  };
}

const MOST_PEOPLE_SAID = `A mail goes to at most ${MOST_PEOPLE} people.`;

/** Why there can be no mail at all: the owner hasn't set theirs up. */
export const NOT_SET_UP = "Your mail isn't set up. Run quail mail setup.";

/**
 * What a call of `mail` would do (ToolDef.effect), and for the chat's `assistant` tool the same: from the arguments,
 * quail's rows and the settings, without the network or a clock.
 */
export function mailDraft(
  a: MailArgs,
  ctx: Pick<ToolContext, 'config'>,
): EffectDraft | { problem: string } | undefined {
  const own = mailAccount(ctx.config)?.address;
  if (!own) return { problem: NOT_SET_UP };
  try {
    const plan = planMail(a, own);
    const count = everyoneIn(plan).length;
    if (count > MOST_PEOPLE) return { problem: `That is ${count} people. ${MOST_PEOPLE_SAID}` };
    return draftOf(plan, own);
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
  const what = a.action === 'draft' ? 'draft' : 'send';
  if (a.draft !== undefined) return `${what} #${a.draft}`;
  if (a.thread && !isBlank(a.thread)) return `${what} reply`;
  return `${what} to ${headText(plainLine(a.to ?? ''), 60)}`;
}

/** What the owner is asked about, whole: who gets it stands on no other line of the question. */
function cardText(a: MailArgs, ctx: ToolContext): string | undefined {
  const draft = mailDraft(a, ctx);
  if (!draft || 'problem' in draft) return;
  const { title, rows, body } = draft.shown;
  return [title, ...rows.map(({ label, value }) => `${label}: ${value}`), '', body ?? ''].join('\n');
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
  ].join(' '),
  schema: MAIL_SCHEMA,
  risk: 'write',
  traits: traitsFor({ planMode: 'hidden', sendsOut: true }),
  brings: () => MAIL_LOOKED_UP,
  label: mailLabel,
  effect: mailDraft,
  preview: async (a, ctx) => cardText(a, ctx),
  run: async () => throughItsRow(),
});
