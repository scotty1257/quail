import { z } from 'zod';
import { lengthSaid, startSaid } from '../../apple';
import { stampOf } from '../../calendar';
import { readConfig } from '../../config';
import { type MailAccount, mailAccount } from '../../mail/account';
import { mailIn } from '../../mail/data';
import { bytesOf } from '../../mail/files';
import { type Filed, type Filing, NoSentFolder, type Outbox, type OutgoingMail, openOutbox } from '../../mail/send';
import { configPath } from '../../paths';
import { parseDraft, parseInbox } from '../../store/assistant';
import { getDb } from '../../store/db';
import {
  everyoneIn,
  MAIL_FIELDS,
  type MailPlan,
  mailRows,
  messageIdOf,
  type PutAwayPlan,
  planMail,
  planPutAway,
  whyPrivate,
} from '../../tools/assistant/mail';
import { INVITE_ROW, inviteShown, inviteTells } from '../../tools/assistant/reminders';
import { countOf } from '../../util/count';
import { headText, inOneLine, plainLine } from '../../util/text';
import { within } from '../../util/within';
import { type EffectRow, NotDone, type Performer, type Receipt } from '../effect';
import { whenSaid } from '../said';
import { APPLE } from './apple';
import { argsOf, refOf } from './quail';

/**
 * Sends the owner's mail, with files too, and leaves their drafts (mail.send, mail.sendFiles, mail.draft). Who gets one
 * is worked out again from the rows of the inbox, and has to be what the card said. The Message-ID is made from the
 * row's key, so quail finds the mail again in Sent or Drafts: before it sends, after a crash, and in a database that
 * was put back from a copy.
 *
 * What each failure leaves: NotDone only before the server took the mail (the row is `failed`, and nothing went out).
 * Anything after that is "maybe", and run.ts asks look(), which says `done` only for a mail it finds.
 *
 * It also archives the owner's mails, marks them read and labels them (mail.file, mail.label), and takes that back.
 * Nothing is ever deleted: a mail goes between the Inbox and the archive or a folder, or a flag or a label goes on or
 * off. The receipt keeps which mails were changed now, so an Undo leaves alone what the owner had done before.
 *
 * And it invites people to an event (event.invite): the mail first, then the event in the owner's own calendar. What
 * can't be called back decides what the row says, and the receipt says how it stands with the other.
 */

/** How long one act may take: signing in to read, looking in Sent, signing in to send, sending, and keeping a copy. */
const ACT_MS = 150_000;
/** What a file adds to that: it goes out and into Sent, a third larger each time, on a line of one megabit a second. */
const BYTES_A_MS = 40;

const NOTHING_SENT = 'Nothing was sent.';
const LOOK_FAILED = "Quail couldn't look in Sent, so it sent nothing. Try again.";
const DRAFTS_LOOK_FAILED = "Quail couldn't look in Drafts, so it left nothing there. Try again.";
const STOPPED_BEFORE = `Quail was stopped before it sent anything. ${NOTHING_SENT}`;
const NO_SENT_FOLDER = 'Your mail account has no Sent folder, so no copy was kept.';
const NO_COPY = "Quail couldn't keep a copy in Sent.";
const SENT_ALREADY = "It was in Sent already, so quail didn't send it again.";
const NOT_AS_SHOWN = `What was to be sent isn't what the card shows. ${NOTHING_SENT}`;
const NOT_READY = `Quail couldn't get this mail ready to send. ${NOTHING_SENT}`;
const CANT_TELL_NEWS = "Quail couldn't tell whether somebody wrote in this thread since. Read it again.";

/** The arguments as the row keeps them. */
const MAIL_ROW = z.object(MAIL_FIELDS);

/** Made from the row's key: in the mail tool's file, since a wait for an answer needs it too (later.ts). */
export { messageIdOf };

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
 * Whether the plan is the row: the kind, who gets it, the subject, the whole text and which files, as the card has them. A
 * thread that had a new mail since, a row from another quail, or a draft for an account set up since, is no yes to what
 * would go now. What is in the files is compared as they are read (withFiles).
 */
function isAsShown(e: EffectRow, plan: MailPlan, own: string): boolean {
  if (plan.kind !== e.kind || e.shown.body !== plan.text || !sameRows(e.shown.rows, mailRows(plan))) return false;
  const onCard = (e.shown.files ?? []).map(({ path }) => path);
  if (JSON.stringify(plan.files) !== JSON.stringify(onCard)) return false;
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
 * The mail with the files of its card, read here and nowhere else: what was compared with the card is what goes out, and
 * into Sent. Called once quail knows that the mail didn't go out before, since a file may have changed after that.
 * Throws NotDone.
 */
function withFiles(e: EffectRow, mail: OutgoingMail): OutgoingMail {
  if (!e.shown.files?.length) return mail;
  const files = e.shown.files.map((file) => {
    const why = whyPrivate(file.path);
    if (why) throw new NotDone(`${inOneLine(why)}, so quail doesn't send it. ${NOTHING_SENT}`);
    return { name: file.name, bytes: bytesOf(file) };
  });
  return { ...mail, files };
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

/**
 * Sends a mail that isn't in Sent yet, and keeps a copy there. `before`: what wasSent() said of it. `refused` are the
 * addresses the server didn't take, and `copy` what there is to say about the copy.
 */
async function sendIt(outbox: Outbox, mail: OutgoingMail, before: 'no' | 'no folder', signal: AbortSignal) {
  // A failure of this that isn't NotDone may have sent it: run.ts looks in Sent.
  const { refused } = await outbox.send(mail, signal);
  const copy = before === 'no folder' ? NO_SENT_FOLDER : await keptInSent(outbox, mail, signal);
  return { refused, copy };
}

/** Who of those a mail was sent to got it, and whom the server turned away: no other address can be named. */
function outcomeFor(everyone: readonly string[], refused: readonly string[]) {
  const turnedAway = everyone.filter((address) => refused.some((r) => r.toLowerCase() === address));
  return {
    got: everyone.filter((address) => !turnedAway.includes(address)),
    turnedAway,
    refusal: turnedAway.length ? `The mail server refused ${turnedAway.join(', ')}.` : undefined,
  };
}

/** One of quail's own lines of what went out: a subject is somebody's words, and could clear a terminal. */
const subjectSaid = (subject: string): string => headText(plainLine(subject), 200).replace(/[.\s]+$/, '');

/** The receipt of a mail that went out. Only addresses it was sent to can be named as refused. */
function sentReceipt(mail: OutgoingMail, refused: readonly string[], more: (string | undefined)[]): Receipt {
  const { got, turnedAway, refusal } = outcomeFor([...new Set([...mail.to, ...mail.cc])], refused);
  const said = [`Sent to ${got.join(', ')}: ${subjectSaid(mail.subject)}.`, refusal, ...more];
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
  if (before === 'yes') return sentReceipt(mail, [], [SENT_ALREADY]);
  goOn(signal);
  const { refused, copy } = await sendIt(outbox, withFiles(e, mail), before, signal);
  return sentReceipt(mail, refused, [copy]);
}

/** Who a row invites and to what, from its arguments. */
function invitationIn(e: EffectRow) {
  const row = argsOf(INVITE_ROW, e);
  const { span, rows } = inviteTells(row);
  return { row, span, rows, what: `${row.title}, ${startSaid(span)}, ${lengthSaid(span)}.` };
}

/**
 * The invitation a row sends, worked out again and only when it is what the card shows: the same people by the rules for
 * a new mail, the same words, and the same time by the same clock. Throws NotDone.
 */
function invitationOf(e: EffectRow): { account: MailAccount; mail: OutgoingMail } {
  const account = accountToSend();
  const { row, span, rows } = invitationIn(e);
  const subject = `Invitation: ${row.title}, ${startSaid(span)}`;
  const lines = [`You are invited to: ${row.title}`, '', ...rows.map(({ label, value }) => `${label}: ${value}`)];
  const text = [...lines, ...(row.notes ? ['', row.notes] : []), ''].join('\n');
  const to = everyoneIn(
    planMail({ action: 'send', to: row.invite.join(', '), subject: 'Invitation', text }, account.address),
  );
  const shown = inviteShown(row);
  const isAsShown =
    e.scope === `to:${to.join(',')}` &&
    JSON.stringify(row.invite) === JSON.stringify(to) &&
    JSON.stringify([...e.recipients].sort()) === JSON.stringify(to) &&
    e.shown.title === shown.title &&
    sameRows(e.shown.rows, shown.rows) &&
    e.shown.body === shown.body;
  if (!isAsShown) throw new NotDone(NOT_AS_SHOWN);
  const id = messageIdOf(e.key, account.address);
  const { title, place, notes } = row;
  const invite = { uid: id, made: new Date(e.made), from: account.address, to, title, place, notes, ...span };
  return { account, mail: { messageId: id, to, cc: [], subject, text, invite } };
}

/** How the event of an invitation that went out stands in the owner's own calendar. */
type InCalendar = { receipt: Receipt } | { said: string };

const CANT_TELL_CALENDAR: InCalendar = { said: "Quail can't tell whether it is in your own calendar. Look there." };
const notInCalendar = (why: string): InCalendar => ({ said: `It isn't in your own calendar. ${why}`.trim() });

/** How long the look for the event may take. run.ts gives the look for the mail and this one 30 seconds together. */
const CALENDAR_LOOK_MS = 10_000;

/** Looks for the event by the mark it has from the row's key. Never throws: what it finds changes nothing of the mail. */
async function lookInCalendar(e: EffectRow, signal?: AbortSignal): Promise<Receipt | 'no' | 'unsure'> {
  try {
    return (await within(CALENDAR_LOOK_MS, APPLE['event.add'].look(e), signal)) ?? 'unsure';
  } catch {
    return 'unsure';
  }
}

/**
 * Puts the event of an invitation that is out in the owner's own calendar, as event.add does. Never throws: the mail has
 * gone, so whatever goes wrong here is for the receipt to say. `isAgain`: the mail was out before, so the event may be
 * there already.
 */
async function putInCalendar(e: EffectRow, o: { signal: AbortSignal; now: number }, isAgain: boolean) {
  const before = isAgain ? await lookInCalendar(e, o.signal) : 'no';
  if (before === 'unsure') return CANT_TELL_CALENDAR;
  if (before !== 'no') return { receipt: before };
  if (o.signal.aborted) return notInCalendar('Quail was stopped before it could add it.');
  try {
    return { receipt: await APPLE['event.add'].act(e, o) };
  } catch (error) {
    // Its words are for a row that failed, which has a button to ask again. This one is done.
    if (error instanceof NotDone) return notInCalendar(error.message.replace(', then press Ask again.', '.'));
    const found = await lookInCalendar(e, o.signal);
    if (found === 'unsure') return CANT_TELL_CALENDAR;
    return found === 'no' ? notInCalendar("Calendar didn't add it.") : { receipt: found };
  }
}

/** The receipt of an invitation that went out, and of the event in the owner's calendar. */
function invitedReceipt(
  e: EffectRow,
  messageId: string,
  refused: readonly string[],
  more: (string | undefined)[],
  calendar: InCalendar,
): Receipt {
  const { got, turnedAway, refusal } = outcomeFor(e.recipients, refused);
  const isThere = 'receipt' in calendar;
  // The event's own receipt says what and when, so it is said once.
  const invited = `Invited ${got.join(', ')}${isThere ? '.' : `: ${invitationIn(e).what}`}`;
  const said = [invited, refusal, ...more, isThere ? calendar.receipt.text : calendar.said];
  return {
    text: said.filter(Boolean).join(' '),
    ref: {
      messageId,
      ...(turnedAway.length && { refused: turnedAway }),
      ...(isThere && calendar.receipt.ref !== undefined && { event: calendar.receipt.ref }),
    },
  };
}

/** Everything up to where the mail is handed over, as NotDone when it fails. */
function readyToInvite(e: EffectRow): ReturnType<typeof invitationOf> {
  try {
    return invitationOf(e);
  } catch (error) {
    if (!(error instanceof NotDone)) throw new NotDone(NOT_READY);
    throw error.message.endsWith(NOTHING_SENT) ? error : new NotDone(`${error.message} ${NOTHING_SENT}`);
  }
}

/**
 * Invites: the mail, and then the event. In this order nothing is in the calendar that nobody was invited to, and a mail
 * that may be out is the only thing a row can be `unknown` for.
 */
async function invite(e: EffectRow, o: { signal: AbortSignal; now: number }): Promise<Receipt> {
  const { account, mail } = readyToInvite(e);
  const outbox = await outboxFor(account, o.signal);
  const before = await wasSent(outbox, mail.messageId, o.signal);
  if (before === 'yes') return invitedReceipt(e, mail.messageId, [], [SENT_ALREADY], await putInCalendar(e, o, true));
  goOn(o.signal);
  const { refused, copy } = await sendIt(outbox, mail, before, o.signal);
  return invitedReceipt(e, mail.messageId, refused, [copy], await putInCalendar(e, o, false));
}

/**
 * Looks for the invitation in Sent, and only says how it stands with the event: one that quail didn't get to add isn't
 * added now, since looking changes nothing.
 */
async function lookForInvitation(e: EffectRow): Promise<Receipt | 'unsure'> {
  const account = accountNow();
  if (!account) return 'unsure';
  const id = messageIdOf(e.key, account.address);
  if (!(await isInSent(await openOutbox(account), id))) return 'unsure';
  const found = await lookInCalendar(e);
  if (found === 'unsure') return invitedReceipt(e, id, [], [], CANT_TELL_CALENDAR);
  return invitedReceipt(e, id, [], [], found === 'no' ? notInCalendar('Add it there.') : { receipt: found });
}

/** The owner says that the invitation went out. Quail may have died before it added the event, or after. */
const settledInvitation = (e: EffectRow, happened: boolean): Receipt | undefined =>
  happened ? { text: `${e.shown.title}: sent, you said. Look whether it is in your own calendar.` } : undefined;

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
  await outbox.append('drafts', withFiles(e, mail));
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
    return `${since.who} has written again since this was drafted (${secondSaid(since.got)}). Read it again.`;
  } catch {
    return CANT_TELL_NEWS;
  }
}

/**
 * A moment to the second. It makes a later change another reason: a yes to a card that said one is no yes to what came
 * after it (Performer.stale).
 */
function secondSaid(ms: number): string {
  const stamp = stampOf(new Date(ms));
  return `${whenSaid(stamp.slice(0, 'YYYY-MM-DD HH:MM'.length))}${stamp.slice('YYYY-MM-DD HH:MM'.length)}`;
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
  return (await isInSent(outbox, mail.messageId)) ? sentReceipt(mail, [], []) : 'unsure';
}

/** Whether the mail is in Sent, where there is such a folder: without one nothing will ever show it. */
async function isInSent(outbox: Outbox, id: string): Promise<boolean> {
  try {
    return await outbox.inSent(id);
  } catch (error) {
    if (error instanceof NoSentFolder) return false;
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

const takes = ({ shown }: EffectRow) => {
  const size = (shown.files ?? []).reduce((sum, file) => sum + file.size, 0);
  return { ms: ACT_MS + Math.ceil(size / BYTES_A_MS) };
};

const NOTHING_CHANGED = 'Nothing was changed.';

/** The account to put mails away in: the assistant has to be on. Throws NotDone. */
function accountToChange(): MailAccount {
  if (!readConfig(configPath()).assistant.on) throw new NotDone(`The assistant is switched off. ${NOTHING_CHANGED}`);
  const account = accountNow();
  if (!account) throw new NotDone(`Your mail isn't set up any more. Run quail mail setup. ${NOTHING_CHANGED}`);
  return account;
}

/**
 * The mails a row puts away, worked out again from its arguments and the inbox's rows, and only when they are what its
 * card shows: the same mails from the same senders, the same label, the same place. Throws NotDone.
 */
function putAwayOf(e: EffectRow, own: string): PutAwayPlan {
  let plan: PutAwayPlan;
  try {
    plan = planPutAway(argsOf(MAIL_ROW, e), own, { atCard: false });
  } catch (error) {
    if (error instanceof NotDone) throw new NotDone(`${error.message} ${NOTHING_CHANGED}`);
    throw new NotDone(`Quail can't work out these mails again. ${NOTHING_CHANGED}`);
  }
  const isAsShown =
    plan.kind === e.kind &&
    plan.scope === e.scope &&
    e.recipients.length === 0 &&
    plan.shown.title === e.shown.title &&
    sameRows(plan.shown.rows, e.shown.rows);
  if (!isAsShown) throw new NotDone(`These aren't the mails the card shows. ${NOTHING_CHANGED}`);
  return plan;
}

/** The sender of each mail by its Message-ID, as the receipt keeps it for Undo. */
const sendersOf = (plan: PutAwayPlan): Record<string, string> =>
  Object.fromEntries(plan.mails.map((m) => [m.messageId, m.from]));

/** Puts the mails away (`on`), or takes that back. */
function filedAs(
  outbox: Outbox,
  how: { action: PutAwayPlan['action']; label?: string },
  ids: readonly string[],
  on: boolean,
  o: Filing,
): Promise<Filed> {
  if (how.action === 'archive') return outbox.file(ids, on ? 'archive' : 'inbox', o);
  if (how.action === 'read') return outbox.file(ids, on ? 'read' : 'unread', o);
  if (how.label === undefined) throw new NotDone(`Quail can't tell which label this was. ${NOTHING_CHANGED}`);
  return outbox.label(ids, how.label, on, o);
}

/** What a receipt says was done, and of the mails it wasn't done to. */
function verbsOf(plan: PutAwayPlan): { did: (count: string) => string; so: string; gone: string } {
  const label = inOneLine(plan.label?.name ?? '');
  if (plan.action === 'archive')
    return { did: (n) => `Archived ${n}`, so: 'archived already', gone: 'not in the inbox any more' };
  if (plan.action === 'read')
    return { did: (n) => `Marked ${n} read`, so: 'read already', gone: 'not in the inbox or the archive any more' };
  if (plan.label?.gmail)
    return {
      did: (n) => `Labelled ${n}: ${label}`,
      so: `labelled ${label} already`,
      gone: 'not in your mail any more',
    };
  return { did: (n) => `Moved ${n} to ${label}`, so: `in ${label} already`, gone: 'not in the inbox any more' };
}

const howMany = (n: number): string => (n === 1 ? 'One was' : `${n} were`);

/** The receipt of mails put away: how many, and what of the rest. `ref` is what Undo goes by. */
function putAwayReceipt(plan: PutAwayPlan, filed: Filed): Receipt {
  const all = plan.mails.length;
  const { did, so, gone } = verbsOf(plan);
  const unclear = filed.unclear?.length ?? 0;
  const missing = all - filed.done.length - filed.already.length - unclear;
  const head =
    filed.done.length === all
      ? `${did(countOf(all, 'mail'))}${plan.sender && plan.action === 'archive' ? ` from ${plan.sender}` : ''}.`
      : `${did(`${filed.done.length || 'none'} of ${countOf(all, 'mail')}`)}.`;
  const said = [
    head,
    filed.already.length ? `${howMany(filed.already.length)} ${so}.` : undefined,
    missing ? `${howMany(missing)} ${gone}.` : undefined,
    unclear ? `${howMany(unclear)} left alone: ${UNCLEAR}.` : undefined,
  ];
  return {
    text: said.filter(Boolean).join(' '),
    ref: { done: [...filed.done], already: [...filed.already], from: sendersOf(plan) },
  };
}

/** Why a mail was left alone that is at the server: its id names another mail as well, or one of nobody quail knows. */
const UNCLEAR = "quail couldn't tell for sure which mail its id names";

/** Said when the server had none of the mails: nothing was changed. */
const NONE_THERE = {
  archive: 'These mails are not in the inbox any more.',
  read: 'These mails are not in the inbox or the archive any more.',
  label: 'These mails are not in your mail any more.',
} as const;

/**
 * The mails and the outbox to put them away with. Throws NotDone, whatever went wrong: nothing has been asked of the
 * server yet, so an unreadable config or database must not leave the row `unknown`.
 */
async function readyToPutAway(e: EffectRow): Promise<{ plan: PutAwayPlan; outbox: Outbox }> {
  try {
    const account = accountToChange();
    return { plan: putAwayOf(e, account.address), outbox: await openOutbox(account) };
  } catch (error) {
    throw error instanceof NotDone
      ? error
      : new NotDone(`Quail couldn't get ready to put these mails away. ${NOTHING_CHANGED}`);
  }
}

async function putAway(e: EffectRow, { signal }: { signal: AbortSignal }): Promise<Receipt> {
  const { plan, outbox } = await readyToPutAway(e);
  if (signal.aborted) throw new NotDone(`Quail was stopped before it changed anything. ${NOTHING_CHANGED}`);
  const ids = plan.mails.map((m) => m.messageId);
  // From here on a failure that isn't NotDone may have changed some: run.ts asks look(), which can't tell.
  const filed = await filedAs(outbox, { action: plan.action, label: plan.label?.name }, ids, true, {
    from: new Map(Object.entries(sendersOf(plan))),
    signal,
  });
  if (!filed.done.length && !filed.already.length)
    throw new NotDone(
      filed.unclear?.length ? `Quail left these mails alone: ${UNCLEAR}. ${NOTHING_CHANGED}` : NONE_THERE[plan.action],
    );
  return putAwayReceipt(plan, filed);
}

/**
 * Whether it happened is nothing quail can find out afterwards: that a mail is archived doesn't say who archived it, and
 * a Message-ID is only what its sender wrote. So a row whose answer got lost waits for the owner's word (settled).
 */
const lookPutAway = async (): Promise<'unsure'> => 'unsure';

/**
 * Whether the inbox's rows show that a mail was so before the act: read, or out of the Inbox, noted by the mail source
 * before the yes. Of a Gmail label they can tell nothing.
 */
function wasSoBefore(plan: PutAwayPlan, m: PutAwayPlan['mails'][number], since: number): boolean {
  const before = (at: number | undefined) => at !== undefined && at <= since;
  if (plan.action === 'read') return m.readFirst || before(m.readAt);
  return plan.label?.gmail ? false : before(m.goneAt);
}

/**
 * The owner looked and says it happened. Every mail of the card is taken for changed now, but for one the rows show was
 * so before: Undo then puts back what the card would have changed, and leaves alone what the owner had done.
 */
function settledPutAway(e: EffectRow, happened: boolean): Receipt | undefined {
  if (!happened) return undefined;
  const account = accountNow();
  if (!account) return undefined;
  try {
    const plan = putAwayOf(e, account.address);
    const before = (m: PutAwayPlan['mails'][number]) => wasSoBefore(plan, m, e.decided ?? e.made);
    const filed = {
      done: plan.mails.filter((m) => !before(m)).map((m) => m.messageId),
      already: plan.mails.filter(before).map((m) => m.messageId),
    };
    return { ...putAwayReceipt(plan, filed), text: `${e.shown.title}: done, you said.` };
  } catch {
    return undefined;
  }
}

const PUT_AWAY = z.object({
  done: z.array(z.string()),
  already: z.array(z.string()),
  from: z.record(z.string(), z.string()),
});
const PUT_AWAY_ARGS = z.object({ action: z.enum(['archive', 'read', 'label']), label: z.string().optional() });

/**
 * Takes back what was done to the mails the receipt names, and nothing else: one the owner had archived before stays
 * archived. From the row alone: the inbox's rows may be forgotten by now. `changed`: none of them is where quail left
 * it, so nothing was touched.
 */
async function takeBack(e: EffectRow): Promise<'undone' | 'changed'> {
  const { done, from } = refOf(PUT_AWAY, e);
  const how = PUT_AWAY_ARGS.safeParse(e.args).data;
  if (!how) throw new Error("Quail can't read what it was to do.");
  if (!done.length) return 'undone';
  const account = accountNow();
  if (!account) throw new Error("Your mail isn't set up, so quail can't reach these mails.");
  const outbox = await openOutbox(account);
  const filed = await filedAs(outbox, { action: how.action, label: how.label?.trim() }, done, false, {
    from: new Map(Object.entries(from)),
  });
  return filed.done.length || filed.already.length ? 'undone' : 'changed';
}

const IDS = z.object({ ids: z.array(z.int()) });

/** Since when each mail of a row was read or put away, as the mail source noted it. */
const CHANGED_SINCE = `SELECT count(DISTINCT c.external) AS n, max(c.got) AS got FROM inbox m
JOIN inbox c ON c.source = 'mail' AND c.external = m.external AND c.rev IN ('gone', 'read')
WHERE m.id IN (SELECT value FROM json_each(:ids)) AND c.got > :since`;

/**
 * Why a card that puts mails away is out of date: one of its mails was read or put away since it was made, by the owner
 * or by quail. Asked again, the tool refuses a mail that has left the Inbox. Fails closed, as stale() does.
 */
function putAwayStale(e: EffectRow): string | undefined {
  try {
    const ids = IDS.safeParse(e.args).data?.ids;
    if (!ids) return "Quail can't tell which mails these are. Read it again.";
    const row = getDb()
      .prepare(CHANGED_SINCE)
      .get({ ids: JSON.stringify(ids), since: e.made });
    const n = Number(row?.n ?? 0);
    if (!n) return undefined;
    const which = n === 1 ? 'One of these mails has' : `${n} of these mails have`;
    return `${which} been read or put away since this was asked (${secondSaid(Number(row?.got))}). Read it again.`;
  } catch {
    return "Quail couldn't tell whether these mails changed since. Read it again.";
  }
}

/** Puts mails away and takes them back: mail.file and mail.label. */
const PUTS_AWAY: Performer = {
  stale: putAwayStale,
  takes,
  act: putAway,
  look: lookPutAway,
  undo: takeBack,
  settled: settledPutAway,
};

/**
 * Has no undo: what the people got can't be taken back, and a row that says `undone` would say that it was. Taking the
 * event out of the calendar alone would leave them invited to nothing, so that is for the owner to do and to tell them.
 */
const INVITES: Performer = {
  takes: (e) => ({ ms: ACT_MS + (APPLE['event.add'].takes?.(e).ms ?? 0) + CALENDAR_LOOK_MS }),
  act: invite,
  look: lookForInvitation,
  settled: settledInvitation,
};

/** The kinds that write the owner's mail, or put it away. */
export const MAIL = {
  'mail.send': { stale, takes, act: send, look },
  'mail.sendFiles': { stale, takes, act: send, look },
  'mail.draft': { stale, takes, act: leaveDraft, look, undo: removeDraft },
  'mail.file': PUTS_AWAY,
  'mail.label': PUTS_AWAY,
  'event.invite': INVITES,
} as const satisfies Record<string, Performer>;
