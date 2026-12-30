import { z } from 'zod';
import { stampOf } from '../../calendar';
import { readConfig } from '../../config';
import { type MailAccount, mailAccount } from '../../mail/account';
import { mailIn } from '../../mail/data';
import { NoSentFolder, type Outbox, type OutgoingMail, openOutbox } from '../../mail/send';
import { configPath } from '../../paths';
import { parseDraft, parseInbox } from '../../store/assistant';
import { getDb } from '../../store/db';
import { everyoneIn, MAIL_FIELDS, type MailPlan, mailRows, planMail } from '../../tools/assistant/mail';
import { headText, plainLine } from '../../util/text';
import { type EffectRow, NotDone, type Performer, type Receipt } from '../effect';
import { whenSaid } from '../said';
import { argsOf, refOf } from './quail';

/**
 * Sends the owner's mail and leaves their drafts (mail.send, mail.draft). Who gets one is worked out again from the rows
 * of the inbox, and has to be what the card said. The Message-ID is made from the row's key, so quail finds the mail
 * again in Sent or Drafts: before it sends, after a crash, and in a database that was put back from a copy.
 *
 * What each failure leaves: NotDone only before the server took the mail (the row is `failed`, and nothing went out).
 * Anything after that is "maybe", and run.ts asks look(), which says `done` only for a mail it finds.
 */

/** How long one act may take: signing in to read, looking in Sent, signing in to send, sending, and keeping a copy. */
const ACT_MS = 150_000;

const NOTHING_SENT = 'Nothing was sent.';
const LOOK_FAILED = "Quail couldn't look in Sent, so it sent nothing. Try again.";
const DRAFTS_LOOK_FAILED = "Quail couldn't look in Drafts, so it left nothing there. Try again.";
const STOPPED_BEFORE = `Quail was stopped before it sent anything. ${NOTHING_SENT}`;
const NO_SENT_FOLDER = 'Your mail account has no Sent folder, so no copy was kept.';
const NO_COPY = "Quail couldn't keep a copy in Sent.";
const NOT_AS_SHOWN = `What was to be sent isn't what the card shows. ${NOTHING_SENT}`;
const NOT_READY = `Quail couldn't get this mail ready to send. ${NOTHING_SENT}`;
const CANT_TELL_NEWS = "Quail couldn't tell whether somebody wrote in this thread since. Read it again.";

/** The arguments as the row keeps them. */
const MAIL_ROW = z.object(MAIL_FIELDS);

/**
 * `<first 32 characters of the key>@<domain of the owner's address>`, without the angle brackets (core 14). The mail
 * source knows a mail of quail's in Sent by it, and so the label of its words (src/keeper/sources/mail.ts, madeOf).
 */
export const messageIdOf = (key: string, own: string): string =>
  `${key.slice(0, 32)}@${own.slice(own.lastIndexOf('@') + 1).toLowerCase()}`;

/** The owner's account as the settings have it now: another quail may have set it up again since the row was made. */
function accountNow(): MailAccount | undefined {
  return mailAccount(readConfig(configPath()));
}

/** The same for an act, which the assistant has to be on for. Throws NotDone. */
function accountToSend(): MailAccount {
  if (!readConfig(configPath()).assistant.on) throw new NotDone(`The assistant is switched off. ${NOTHING_SENT}`);
  const account = accountNow();
  if (!account) throw new NotDone(`Your mail isn't set up any more. Run quail mail setup. ${NOTHING_SENT}`);
  return account;
}

/** What was planned for the row, worked out again. Throws NotDone when that can't be done. */
function planOf(e: EffectRow, own: string): MailPlan {
  const args = argsOf(MAIL_ROW, e);
  try {
    return planMail(args, own);
  } catch (error) {
    if (error instanceof NotDone) throw new NotDone(`${error.message} ${NOTHING_SENT}`);
    throw new NotDone(`Quail can't work out this mail again. ${NOTHING_SENT}`);
  }
}

const sameRows = (a: readonly { label: string; value: string }[], b: readonly { label: string; value: string }[]) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether the plan is the row: the kind, who gets it, the subject and the whole text, as the card has them. A thread that
 * had a new mail since, a row from another quail, or a draft for an account set up since, is no yes to what would go now.
 */
function isAsShown(e: EffectRow, plan: MailPlan, own: string): boolean {
  if (plan.kind !== e.kind || e.shown.body !== plan.text || !sameRows(e.shown.rows, mailRows(plan))) return false;
  if (plan.kind === 'mail.draft') return e.scope === `drafts:${own.toLowerCase()}` && e.recipients.length === 0;
  const everyone = everyoneIn(plan);
  return (
    e.scope === `to:${everyone.join(',')}` && JSON.stringify([...e.recipients].sort()) === JSON.stringify(everyone)
  );
}

/**
 * The mail a row sends, from the settings as they are now. Throws NotDone, whatever went wrong: nothing has gone out
 * yet, so an unreadable config or database must not leave the row `unknown`.
 */
function outgoingOf(e: EffectRow): { account: MailAccount; mail: OutgoingMail } {
  try {
    return workedOut(e);
  } catch (error) {
    throw error instanceof NotDone ? error : new NotDone(NOT_READY);
  }
}

function workedOut(e: EffectRow): { account: MailAccount; mail: OutgoingMail } {
  const account = accountToSend();
  const plan = planOf(e, account.address);
  if (!isAsShown(e, plan, account.address)) throw new NotDone(NOT_AS_SHOWN);
  const mail: OutgoingMail = {
    messageId: messageIdOf(e.key, account.address),
    ...{ to: plan.to, cc: plan.cc, subject: plan.subject, text: plan.text },
    ...(plan.reply && { inReplyTo: plan.reply.inReplyTo, references: plan.reply.references }),
  };
  return { account, mail };
}

/**
 * `work`, or NotDone as soon as `signal` stops it. Only for what comes before the mail is handed over: what goes on
 * afterwards only reads, or signs in.
 */
function beforeSending<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new NotDone(STOPPED_BEFORE));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * Whether the mail went out before: it is in Sent. A database that was put back has the same key, and so the same id,
 * while its row's number is another's. A look that fails sends nothing; a server without Sent can't be asked.
 */
async function wasSent(outbox: Outbox, id: string, signal: AbortSignal): Promise<'yes' | 'no' | 'no folder'> {
  try {
    return (await beforeSending(outbox.inSent(id), signal)) ? 'yes' : 'no';
  } catch (e) {
    if (e instanceof NoSentFolder) return 'no folder';
    if (signal.aborted) throw new NotDone(STOPPED_BEFORE);
    throw new NotDone(LOOK_FAILED);
  }
}

/**
 * Keeps a copy in Sent where the server doesn't (Gmail does). The mail is out by then, so neither a failure nor being
 * stopped makes the row anything but `done`: it says so and goes on.
 */
async function keptInSent(outbox: Outbox, mail: OutgoingMail, signal: AbortSignal): Promise<string | undefined> {
  const stopped = new Promise<string>((resolve) => {
    if (signal.aborted) resolve(NO_COPY);
    signal.addEventListener('abort', () => resolve(NO_COPY), { once: true });
  });
  const saved = outbox.append('sent', mail).then(
    () => undefined,
    () => NO_COPY,
  );
  return Promise.race([saved, stopped]);
}

/** One of quail's own lines of what went out: a subject is somebody's words, and could clear a terminal. */
const subjectSaid = (subject: string): string => headText(plainLine(subject), 200).replace(/[.\s]+$/, '');

/** The receipt of a mail that went out. Only addresses it was sent to can be named as refused. */
function sentReceipt(mail: OutgoingMail, refused: readonly string[], more: (string | undefined)[]): Receipt {
  const everyone = [...new Set([...mail.to, ...mail.cc])];
  const turnedAway = everyone.filter((address) => refused.some((r) => r.toLowerCase() === address));
  const got = everyone.filter((address) => !turnedAway.includes(address));
  const said = [
    `Sent to ${got.join(', ')}: ${subjectSaid(mail.subject)}.`,
    turnedAway.length ? `The mail server refused ${turnedAway.join(', ')}.` : undefined,
    ...more,
  ];
  return {
    text: said.filter(Boolean).join(' '),
    ref: { messageId: mail.messageId, ...(turnedAway.length && { refused: turnedAway }) },
  };
}

const draftReceipt = (mail: OutgoingMail, more?: string): Receipt => ({
  text: [`Left a draft to ${mail.to.join(', ')}: ${subjectSaid(mail.subject)}.`, more].filter(Boolean).join(' '),
  ref: { messageId: mail.messageId },
});

/** The outbox, before anything is handed over: any failure to open it is NotDone. */
async function outboxFor(account: MailAccount, signal: AbortSignal): Promise<Outbox> {
  try {
    return await beforeSending(openOutbox(account), signal);
  } catch (error) {
    throw error instanceof NotDone ? error : new NotDone(NOT_READY);
  }
}

/** Stops an act that hasn't handed anything over yet: then nothing went out, which NotDone says. */
function goOn(signal: AbortSignal): void {
  if (signal.aborted) throw new NotDone(STOPPED_BEFORE);
}

async function send(e: EffectRow, { signal }: { signal: AbortSignal }): Promise<Receipt> {
  const { account, mail } = outgoingOf(e);
  const outbox = await outboxFor(account, signal);
  const before = await wasSent(outbox, mail.messageId, signal);
  if (before === 'yes') return sentReceipt(mail, [], ["It was in Sent already, so quail didn't send it again."]);
  goOn(signal);
  // From here on a failure that isn't NotDone may have sent it: run.ts looks in Sent.
  const { refused } = await outbox.send(mail, signal);
  const copy = before === 'no folder' ? NO_SENT_FOLDER : await keptInSent(outbox, mail, signal);
  return sentReceipt(mail, refused, [copy]);
}

/** Whether the draft is there already. A look that fails leaves nothing, and says why where it can. */
async function isInDrafts(outbox: Outbox, id: string, signal: AbortSignal): Promise<boolean> {
  try {
    return await beforeSending(outbox.inDrafts(id), signal);
  } catch (e) {
    if (signal.aborted) throw new NotDone(STOPPED_BEFORE);
    throw e instanceof NotDone ? e : new NotDone(DRAFTS_LOOK_FAILED);
  }
}

async function leaveDraft(e: EffectRow, { signal }: { signal: AbortSignal }): Promise<Receipt> {
  const { account, mail } = outgoingOf(e);
  const outbox = await outboxFor(account, signal);
  if (await isInDrafts(outbox, mail.messageId, signal)) return draftReceipt(mail, 'It was in Drafts already.');
  goOn(signal);
  await outbox.append('drafts', mail);
  return draftReceipt(mail);
}

const DRAFTED_IN = z.object({ thread: z.string() });

/** The thread a row answers, and since when anything new there is news to it: since it, or its draft, was made. */
function threadOf(e: EffectRow): { thread: string; since: number } | undefined {
  const args = MAIL_ROW.safeParse(e.args).data;
  if (!args) return undefined;
  if (args.draft !== undefined) {
    const draft = parseDraft(getDb().prepare('SELECT * FROM drafts WHERE id = ?').get(args.draft));
    const thread = DRAFTED_IN.safeParse(draft?.args).data?.thread;
    return draft && thread ? { thread, since: Math.min(e.made, draft.made) } : undefined;
  }
  const thread = args.thread?.trim();
  return thread ? { thread, since: e.made } : undefined;
}

const NEWER_IN_THREAD = `SELECT * FROM inbox WHERE source = 'mail' AND thread = ? AND kind IN ('mail.new', 'mail.old')
AND got > ? ORDER BY got DESC, id DESC`;

/**
 * Who wrote in the row's thread after it was drafted, but for the owner, and when quail got it; undefined when nobody
 * did. When it came, not the Date the sender wrote in it: a sender could date a second mail as their first.
 */
function writtenSince(e: EffectRow): { who: string; got: number } | undefined {
  const asked = threadOf(e);
  if (!asked) return undefined;
  const own = accountNow()?.address.toLowerCase();
  for (const row of getDb().prepare(NEWER_IN_THREAD).all(asked.thread, asked.since)) {
    const from = mailIn.safeParse(parseInbox(row)?.data).data?.from.toLowerCase();
    if (from !== own) return { who: from || 'Somebody', got: Number(row.got) };
  }
  return undefined;
}

/**
 * Why a reply is out of date: somebody wrote in its thread after it was drafted (core 14). Asked before every claim.
 * Fails closed: what it can't read is a reason too, and always the same one, so a yes to it counts and the next claim
 * doesn't ask again for it alone.
 */
function stale(e: EffectRow): string | undefined {
  try {
    const since = writtenSince(e);
    if (!since) return undefined;
    // The time, to the second, makes a later mail another reason: a yes to this one is no yes to what came after it.
    const stamp = stampOf(new Date(since.got));
    const when = `${whenSaid(stamp.slice(0, 'YYYY-MM-DD HH:MM'.length))}${stamp.slice('YYYY-MM-DD HH:MM'.length)}`;
    return `${since.who} has written again since this was drafted (${when}). Read it again.`;
  } catch {
    return CANT_TELL_NEWS;
  }
}

/** What a row's card says of a mail: whom it was for, and its subject. */
function shownMail(e: EffectRow): OutgoingMail {
  const value = (label: string) => e.shown.rows.find((row) => row.label === label)?.value;
  const list = (label: string) => value(label)?.split(', ') ?? [];
  return { messageId: '', to: list('To'), cc: list('Cc'), subject: value('Subject') ?? '', text: '' };
}

/**
 * Looks for the row's mail by its id, where it would be, and by nothing else: who wrote in its thread since changes
 * nothing about what went. Not finding it is no answer, as quail may have died between sending and saving.
 */
async function look(e: EffectRow): Promise<Receipt | 'unsure'> {
  const account = accountNow();
  if (!account) return 'unsure';
  const outbox = await openOutbox(account);
  const mail = { ...shownMail(e), messageId: messageIdOf(e.key, account.address) };
  if (e.kind === 'mail.draft') return (await outbox.inDrafts(mail.messageId)) ? draftReceipt(mail) : 'unsure';
  try {
    return (await outbox.inSent(mail.messageId)) ? sentReceipt(mail, [], []) : 'unsure';
  } catch (error) {
    if (error instanceof NoSentFolder) return 'unsure'; // and always will be
    throw error;
  }
}

const LEFT = z.object({ messageId: z.string() });

/** Takes a draft back. One the owner changed, or that their mail program saved anew, stays. */
async function removeDraft(e: EffectRow): Promise<'undone' | 'changed'> {
  const { messageId } = refOf(LEFT, e);
  const account = accountNow();
  if (!account) throw new Error("Your mail isn't set up, so quail can't reach the draft.");
  const came = await (await openOutbox(account)).removeDraft(messageId);
  return came === 'changed' ? 'changed' : 'undone';
}

const takes = () => ({ ms: ACT_MS });

/** The kinds that write the owner's mail. */
export const MAIL = {
  'mail.send': { stale, takes, act: send, look },
  'mail.draft': { stale, takes, act: leaveDraft, look, undo: removeDraft },
} as const satisfies Record<string, Performer>;
