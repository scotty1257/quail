import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FetchMessageObject, FetchQueryObject, ImapFlow, ListResponse } from 'imapflow';
import type SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { SentMessageInfo } from 'nodemailer/lib/smtp-connection';
import { NotDone } from '../autonomy/effect';
import { displayText, headText } from '../util/text';
import { connectionOptions, type MailAccount, type MailHost, readMailPassword, shortName } from './account';
import { isMailAddress } from './address';

/*
 * Both packages are loaded where they are used. quail is one bundle, so an import up here would load them each time it
 * starts, also while no mail is set up.
 */

/** A mail as quail sends it: plain text, to addresses that code chose. */
export interface OutgoingMail {
  /** `<first 32 characters of the effect's key>@<domain of the owner's address>`, without the angle brackets. */
  messageId: string;
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  /** Plain text. Nothing is sent as HTML, so nothing in it loads. */
  text: string;
  inReplyTo?: string;
  references?: readonly string[];
}

/** Which mails were moved or marked now, and which were so before. One that is in neither wasn't found. */
export interface Filed {
  done: readonly string[];
  already: readonly string[];
}

/**
 * What quail can do with the owner's mail, for src/autonomy/perform/mail.ts alone. Each thing connects, works and hangs
 * up. NotDone means that it certainly didn't happen; any other error means "maybe".
 */
export interface Outbox {
  /** `refused`: the addresses the server didn't take, when it took the mail for others. */
  send(m: OutgoingMail, signal: AbortSignal): Promise<{ refused: readonly string[] }>;
  /**
   * Whether a mail with this id is in Sent. Throws when quail can't look, also where there is no such folder, and never
   * NotDone: not knowing is no answer about the mail.
   */
  inSent(messageId: string): Promise<boolean>;
  /**
   * Saves it in Drafts or Sent, except in the Sent of Gmail, which keeps what it sends itself. For Sent it never throws
   * NotDone: the mail is out by then, whatever became of the copy.
   */
  append(folder: 'drafts' | 'sent', m: OutgoingMail): Promise<void>;
  /** Puts a draft in the bin. `gone`: there is none with this id. `changed`: it isn't as quail left it, so it stays. */
  removeDraft(messageId: string): Promise<'removed' | 'gone' | 'changed'>;
  /** Moves mails between Inbox and archive, or marks them. */
  file(messageIds: readonly string[], to: 'archive' | 'inbox' | 'read' | 'unread'): Promise<Filed>;
  /** Labels mails in Gmail, where they stay. Elsewhere it moves them to the folder of that name. `on: false`: back. */
  label(messageIds: readonly string[], name: string, on: boolean): Promise<Filed>;
}

/** Why quail didn't get in. */
export type Trouble =
  | 'password refused'
  | 'no such server'
  | 'no encryption'
  | 'certificate refused'
  | 'IMAP is off'
  | 'unreachable';

/**
 * Quail didn't get in, so nothing happened. The words are its own: what a package or a server says can hold the
 * password, so that stays behind here, and is no `cause` either.
 */
export class MailTrouble extends NotDone {
  readonly trouble: Trouble;
  /** The server it was about. */
  readonly at: MailHost;

  constructor(trouble: Trouble, at: MailHost, left: string) {
    super(troubleText(trouble, at.host, left));
    this.trouble = trouble;
    this.at = at;
  }
}

function troubleText(trouble: Trouble, host: string, left: string): string {
  if (trouble === 'password refused') return "The mail server didn't take the password. Run quail mail setup again.";
  if (trouble === 'no encryption') return `${host} offers no encrypted connection, so quail doesn't sign in there.`;
  if (trouble === 'certificate refused')
    return `${host} has no valid certificate for that name, so quail doesn't sign in there.`;
  if (trouble === 'IMAP is off')
    return 'The server says IMAP is off. Turn it on in the settings of your mail account, then run this again.';
  return `Quail couldn't reach the mail server. ${left}`;
}

/** Quail can't tell whether it happened. The words are quail's own, as in MailTrouble. */
class Unsure extends Error {}

const BROKE = "The connection to the mail server broke. Quail can't tell whether it did what it was asked.";
/** Said of a mail that a package held back, since the server had named its limit. */
const TOO_BIG = 'This mail is larger than your mail server takes.';

/** What the two packages put on their errors. */
interface PackageError {
  code?: string;
  originalCode?: string;
  message?: string;
  authenticationFailed?: boolean;
  serverResponseCode?: string;
  responseStatus?: string;
  responseText?: string;
  tlsFailed?: boolean;
  command?: string;
  response?: string;
  responseCode?: number;
  rejected?: string[];
  rejectedErrors?: PackageError[];
}

const NO_SUCH_NAME = ['ENOTFOUND', 'ENODATA'];
const BAD_CERTIFICATE = /^(?:ERR_TLS_CERT|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(?:VERIFY|GET))/;
const NO_TLS = /^(?:EPROTO|ERR_SSL_|ERR_TLS_|ETLS)/;
/** A refusal that says nothing about the password (RFC 5530): the server is busy or broken. */
const NOT_NOW = ['UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG'];
const IMAP_OFF = /\bimap\b.*\b(?:disabled|off|not enabled)\b|\b(?:not enabled|disabled|enable)\b.*\bimap\b/i;

/** What an error on the way in means, for either package. */
export function troubleOf(error: unknown): Trouble {
  const e = (error ?? {}) as PackageError;
  const codes = [e.originalCode, e.code].filter((c) => c !== undefined);
  if (codes.some((c) => NO_SUCH_NAME.includes(c))) return 'no such server';
  if (codes.some((c) => BAD_CERTIFICATE.test(c))) return 'certificate refused';
  if (e.tlsFailed || codes.some((c) => NO_TLS.test(c))) return 'no encryption';
  if (e.authenticationFailed && IMAP_OFF.test(e.responseText ?? '')) return 'IMAP is off';
  if (e.authenticationFailed && !NOT_NOW.includes(e.serverResponseCode ?? '')) return 'password refused';
  if (e.code === 'EAUTH' && (e.responseCode ?? 0) >= 500) return 'password refused';
  return 'unreachable';
}

/** An open IMAP connection, and whether anything was asked of it that changes a mailbox. */
export interface Mailbox {
  client: ImapFlow;
  /** Set right before the first command that changes something: from then on a failure means "maybe". */
  changing: boolean;
}

/** Signs in to read, does `work` and hangs up, also when it fails. Throws only quail's own words. */
export async function inMailbox<T>(
  account: MailAccount,
  password: string,
  work: (box: Mailbox) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const { ImapFlow } = await import('imapflow');
  const client = new ImapFlow({
    ...connectionOptions(account).imap,
    auth: { user: account.user, pass: password },
    disableAutoIdle: true,
  });
  // One that comes when nobody waits any more would end quail, with the server's words on the screen.
  client.on('error', () => {});
  const hangUp = () => client.close();
  signal?.addEventListener('abort', hangUp, { once: true });
  const box: Mailbox = { client, changing: false };
  try {
    signal?.throwIfAborted();
    await client.connect().catch((e) => {
      throw new MailTrouble(troubleOf(e), account.imap, 'Nothing was changed.');
    });
    const result = await work(box);
    await client.logout().catch(() => {});
    return result;
  } catch (e) {
    if (e instanceof NotDone || e instanceof Unsure) throw e;
    throw box.changing
      ? new Unsure(BROKE)
      : new NotDone(
          'The mail server gave no clear answer before quail asked it to change anything. Nothing was changed.',
        );
  } finally {
    signal?.removeEventListener('abort', hangUp);
    hangUp();
  }
}

/**
 * One step of an SMTP connection. The package gives some failures to the callback and some only as an event, and a line
 * that quail cuts itself is neither: it just ends.
 */
function step<T>(
  smtp: SMTPConnection,
  run: (done: (e?: Error | null, value?: T) => void) => void,
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const broke = (e?: Error) => reject(e ?? new Error('ended'));
    smtp.once('error', broke);
    smtp.once('end', broke);
    run((e, value) => {
      smtp.off('error', broke);
      smtp.off('end', broke);
      if (e) reject(e);
      else resolve(value);
    });
  });
}

/** One SMTP connection, signed in with `user`. */
async function connectToSend(account: MailAccount, user: string, password: string, signal: AbortSignal) {
  const { default: SMTPConnection } = await import('nodemailer/lib/smtp-connection');
  const smtp = new SMTPConnection(connectionOptions(account).smtp);
  smtp.on('error', () => {}); // As in inMailbox.
  const hangUp = () => smtp.close();
  signal.addEventListener('abort', hangUp, { once: true });
  smtp.once('end', () => signal.removeEventListener('abort', hangUp));
  try {
    signal.throwIfAborted();
    await step(smtp, (done) => smtp.connect(done));
    await step(smtp, (done) => smtp.login({ user, pass: password }, done));
    return smtp;
  } catch (e) {
    hangUp();
    throw new MailTrouble(troubleOf(e), account.smtp, 'Nothing was sent.');
  }
}

/**
 * Signs in to send, and says with which name. The server that sends may want the whole address where the one that
 * receives takes the part before the `@` (Apple says so of iCloud), or the other way round. The caller hangs up.
 */
export async function signInToSend(
  account: MailAccount,
  password: string,
  signal: AbortSignal,
): Promise<{ smtp: SMTPConnection; user: string }> {
  const { address, user } = account;
  const signInAs = async (name: string) => ({
    smtp: await connectToSend(account, name, password, signal),
    user: name,
  });
  try {
    return await signInAs(user);
  } catch (e) {
    if (!(e instanceof MailTrouble) || e.trouble !== 'password refused') throw e;
    return signInAs(user === address ? shortName(address) : address);
  }
}

const MOST_WORDS = 200;

/** A server's own words, on one line and short, for a sentence of quail's. */
const itsWords = (response: string | undefined): string =>
  headText(
    displayText(response ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    MOST_WORDS,
  ).replace(/[.\s]+$/, '');

const listed = (names: readonly string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/**
 * Whether the server certainly didn't take the mail: quail never came to hand over the text, or got a no for it. A line
 * that dropped after the text says neither. Nor does 421, which is how a server says that it is going away.
 */
export function notTaken(error: unknown, handedOver: boolean): boolean {
  const { command, responseCode = 0 } = (error ?? {}) as PackageError;
  return !handedOver || (command === 'DATA' && responseCode >= 400 && responseCode !== 421);
}

/** The error to give for a mail that failed on its way out, in quail's words and the server's. */
function sendingFailed(error: unknown, handedOver: boolean): Error {
  if (!notTaken(error, handedOver))
    return new Unsure(
      "The connection broke after the mail was handed over. Quail can't tell whether the server took it.",
    );
  const e = (error ?? {}) as PackageError;
  if (e.code === 'EMESSAGE' && e.command === 'MAIL FROM') return new NotDone(`${TOO_BIG} Nothing was sent.`);
  if (!e.responseCode) return new NotDone('The connection to the mail server broke. Nothing was sent.');
  if (!e.rejected?.length) return new NotDone(`The mail server refused the mail: ${itsWords(e.response)}.`);
  const words = itsWords(e.rejectedErrors?.[0]?.response ?? e.response);
  return new NotDone(`The mail server refused ${listed(e.rejected)}: ${words}.`);
}

/** Hands the mail over. `size` lets a server that finds it too big say so before the text. */
async function handOver(
  smtp: SMTPConnection,
  from: string,
  to: readonly string[],
  mail: Buffer,
): Promise<{ refused: readonly string[] }> {
  // The package reads this only once the server has said "go on", so it tells whether the text went out: the error of a
  // line that dropped is the same before and after.
  let handedOver = false;
  const text = new Readable({
    read() {
      handedOver = true;
      this.push(mail);
      this.push(null);
    },
  });
  try {
    const sent = await step<SentMessageInfo>(smtp, (done) =>
      smtp.send({ from, to: [...to], size: mail.length }, text, done),
    );
    smtp.quit();
    return { refused: sent?.rejected ?? [] };
  } catch (e) {
    smtp.close();
    throw sendingFailed(e, handedOver);
  }
}

/** A Message-ID without its angle brackets. */
const ID = /^[^\s<>\p{Cc}]{3,250}$/u;

/** What is wrong with a mail that no server should see, or undefined. */
function problemOf(m: OutgoingMail): string | undefined {
  const people = [...m.to, ...m.cc];
  if (!people.length) return 'This mail is to nobody.';
  const wrong = people.find((address) => !isMailAddress(address));
  if (wrong !== undefined) return `${itsWords(wrong)} is not a mail address quail can send to.`;
  if (/\p{Cc}/u.test(m.subject)) return 'The subject of this mail has a line break in it.';
  const ids = [m.messageId, ...(m.inReplyTo === undefined ? [] : [m.inReplyTo]), ...(m.references ?? [])];
  return ids.every((id) => ID.test(id)) ? undefined : "The id of this mail, or of one it answers, isn't one.";
}

/** The bytes of a mail. Throws NotDone for one that can't be written. */
async function written(from: string, m: OutgoingMail): Promise<Buffer> {
  const problem = problemOf(m);
  if (problem) throw new NotDone(problem);
  // An object, since a string would be read for names and further addresses.
  const person = (address: string) => ({ name: '', address });
  try {
    const { default: MailComposer } = await import('nodemailer/lib/mail-composer');
    return await new MailComposer({
      from: person(from),
      to: m.to.map(person),
      cc: m.cc.map(person),
      subject: m.subject,
      text: m.text,
      messageId: `<${m.messageId}>`,
      ...(m.inReplyTo ? { inReplyTo: `<${m.inReplyTo}>` } : {}),
      ...(m.references?.length ? { references: m.references.map((id) => `<${id}>`) } : {}),
      newline: 'win',
      // Whatever a text names, the package opens no file and loads no address for it.
      disableFileAccess: true,
      disableUrlAccess: true,
    })
      .compile()
      .build();
  } catch {
    throw new NotDone("Quail couldn't write this mail. Nothing was sent.");
  }
}

/**
 * The header a draft carries so that quail can tell later whether the owner has changed it. It doesn't name quail: a
 * mail program may leave it in when the owner sends the draft.
 */
const DRAFT_MARK = 'X-Draft-Check';

/** A fingerprint of what the owner could have changed in a draft: who gets it, its subject and its text. */
function fingerprint(raw: Buffer): string {
  const text = raw.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  const headers = text
    .slice(0, end)
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n')
    .filter((line) => /^(?:to|cc|bcc|subject):/i.test(line));
  const body = text.slice(end + 4).trimEnd();
  return createHash('sha256')
    .update([...headers, '', body].join('\n'), 'latin1')
    .digest('hex');
}

const markedDraft = (raw: Buffer): Buffer =>
  Buffer.concat([Buffer.from(`${DRAFT_MARK}: ${fingerprint(raw)}\r\n`), raw]);

/** Whether a draft is still as quail left it. Without the mark another program has written it anew. */
function isAsLeft(raw: Buffer | undefined): boolean {
  const mark = raw && new RegExp(`^${DRAFT_MARK}: ([0-9a-f]{64})\\r$`, 'im').exec(raw.toString('latin1'))?.[1];
  return !!mark && mark === fingerprint(raw);
}

/** Far more than quail writes. A longer one is cut, so it doesn't match its mark: the owner put files into it. */
const MOST_OF_A_DRAFT = 1_000_000;

const isGmail = (client: ImapFlow): boolean => client.capabilities.has('X-GM-EXT-1');

/** The folders by what they are for, and the owner's own by name. */
interface Folders {
  sent?: string;
  drafts?: string;
  trash?: string;
  /** Where a mail lies that is out of the Inbox and not deleted. */
  archive?: string;
  /** The path of a folder the owner made, by its exact name. */
  own(name: string): string | undefined;
}

/**
 * What the mail program uses a folder for, such as `\\Sent`; undefined for one of the owner's. Where the server marks
 * none, the package goes by the name, in many languages and however deep the folder is. quail takes that for a folder at
 * the top alone: "Clients/Archive" is the owner's. So is every label in Gmail, which marks its own folders.
 */
function roleOf(client: ImapFlow, f: ListResponse): string | undefined {
  if (f.specialUseSource === 'extension') return f.specialUse;
  const isAtTop = !f.parentPath || f.parentPath + f.delimiter === client.namespace?.prefix;
  return isAtTop && !isGmail(client) ? f.specialUse : undefined;
}

async function foldersOf(client: ImapFlow): Promise<Folders> {
  const all = await client.list();
  const at = (use: string) => all.find((f) => roleOf(client, f) === use)?.path;
  const isOwn = (f: ListResponse) =>
    !roleOf(client, f) && !f.flags.has('\\Noselect') && !/^(?:INBOX$|\[(?:Gmail|Google ?Mail)\])/i.test(f.path);
  return {
    sent: at('\\Sent'),
    drafts: at('\\Drafts'),
    trash: at('\\Trash'),
    archive: at(isGmail(client) ? '\\All' : '\\Archive'), // Gmail's archive is All Mail.
    own: (name) => all.find((f) => f.path === name && isOwn(f))?.path,
  };
}

const noArchive = (client: ImapFlow): NotDone =>
  new NotDone(
    isGmail(client)
      ? "Gmail doesn't show quail All Mail. Turn it on in Gmail, under Labels."
      : 'Your mail server has no archive.',
  );

const NO_DRAFTS = 'Your mail server has no folder for drafts.';

const INBOX = 'INBOX';

/**
 * What `ask` gives, if the server did all of it. One that handles only so many mails in a command may do a part and say
 * so (RFC 9738). The package returns that part as if it were everything, and tells by this event alone.
 */
async function whole<T>(client: ImapFlow, ask: () => Promise<T>): Promise<T> {
  let isPart = false;
  const hear = () => {
    isPart = true;
  };
  client.on('messageLimit', hear);
  try {
    const answer = await ask();
    if (isPart) throw new Error('only a part');
    return answer;
  } finally {
    client.off('messageLimit', hear);
  }
}

/**
 * The mails with exactly this Message-ID in the open folder: a server finds every id that contains it. Throws when its
 * answer is damaged or not whole: taken for "there is none", it would let a mail go out twice.
 */
async function mailsWith(client: ImapFlow, id: string, more: Pick<FetchQueryObject, 'source' | 'labels'> = {}) {
  if (!ID.test(id)) return [];
  const mails = await whole(client, async () => {
    const uids = await client.search({ header: { 'message-id': `<${id}>` } }, { uid: true, strict: true });
    if (uids === false || uids === undefined) throw new Error('no answer to a search');
    if (!uids.length) return [];
    const found = await client.fetchAll(uids, { uid: true, flags: true, envelope: true, ...more }, { uid: true });
    if (uids.some((uid) => !found.some((m) => m.uid === uid && m.envelope))) throw new Error('a mail is missing');
    return found;
  });
  return mails.filter((m) => m.envelope?.messageId === `<${id}>`);
}

const senderOf = (m: FetchMessageObject): string => m.envelope?.from?.[0]?.address?.toLowerCase() ?? '';

/** Mails by their Message-ID. */
type Found = Map<string, FetchMessageObject[]>;

/**
 * mailsWith for each of `ids`, in each of `folders`. An id is only what the sender wrote: one that mails of two senders
 * share, in whichever of these folders, names neither, or a mail from a shop could have the bank's warning put away with
 * it. The last folder stays open.
 */
async function foundIn(
  client: ImapFlow,
  folders: readonly string[],
  ids: readonly string[],
  more?: { labels: true },
): Promise<Found[]> {
  const found: Found[] = [];
  for (const folder of folders) {
    await client.mailboxOpen(folder);
    const here: Found = new Map();
    for (const id of ids) {
      const mails = await mailsWith(client, id, more);
      if (mails.length) here.set(id, mails);
    }
    found.push(here);
  }
  const isShared = (id: string) => new Set(found.flatMap((f) => f.get(id) ?? []).map(senderOf)).size > 1;
  for (const id of ids.filter(isShared)) for (const here of found) here.delete(id);
  return found;
}

const uidsOf = (found: Iterable<FetchMessageObject[]>): number[] => [...found].flat().map((m) => m.uid);

/** Asks for one change to the open folder. The package answers false for a no and for a line that dropped alike. */
async function change(box: Mailbox, uids: readonly number[], ask: () => Promise<unknown>): Promise<void> {
  if (!uids.length) return;
  box.changing = true;
  if (!(await whole(box.client, ask))) throw new Unsure(BROKE);
}

/**
 * Moves mails out of the open folder. Without MOVE the package copies, marks as deleted and expunges, which without
 * UIDPLUS takes every mail with it that the owner had marked as deleted: then quail doesn't.
 */
async function move(box: Mailbox, uids: readonly number[], to: string): Promise<void> {
  const { client } = box;
  if (!client.capabilities.has('MOVE') && !client.capabilities.has('UIDPLUS'))
    throw new NotDone("Your mail server can't move one mail alone, so quail leaves it where it is.");
  await change(box, uids, () => client.messageMove([...uids], to, { uid: true }));
}

/**
 * Moves mails between the Inbox and `folder`. Both are looked through first, so the move is the last thing asked and its
 * answer says how all of it went. The Inbox comes first both ways, since Gmail's archive also holds what is in the
 * Inbox. Coming back from there is a copy: taking a mail out of All Mail is deleting it.
 */
async function moveMails(box: Mailbox, ids: readonly string[], folder: string, way: 'out' | 'back'): Promise<Filed> {
  const { client } = box;
  const [inbox, elsewhere] = await foundIn(client, [INBOX, folder], ids);
  for (const id of inbox.keys()) elsewhere.delete(id);
  const [done, already] = way === 'out' ? [inbox, elsewhere] : [elsewhere, inbox];
  const uids = uidsOf(done.values());
  if (uids.length) {
    await client.mailboxOpen(way === 'out' ? INBOX : folder);
    if (way === 'out') await move(box, uids, folder);
    else if (isGmail(client)) await change(box, uids, () => client.messageCopy(uids, INBOX, { uid: true }));
    else await move(box, uids, INBOX);
  }
  return { done: ids.filter((id) => done.has(id)), already: ids.filter((id) => already.has(id)) };
}

/** Puts something on mails of the open folder or takes it off, and says which had it so before. */
async function mark(
  box: Mailbox,
  found: Found,
  has: (m: FetchMessageObject) => boolean,
  what: { flag: string; on: boolean; label?: true },
): Promise<Filed> {
  const isSo = (id: string) => (found.get(id) ?? []).every((m) => has(m) === what.on);
  const [already, done] = [[...found.keys()].filter(isSo), [...found.keys()].filter((id) => !isSo(id))];
  const uids = uidsOf(done.map((id) => found.get(id) ?? []));
  const options = { uid: true, useLabels: what.label === true };
  await change(box, uids, () =>
    what.on
      ? box.client.messageFlagsAdd(uids, [what.flag], options)
      : box.client.messageFlagsRemove(uids, [what.flag], options),
  );
  return { done, already };
}

/** Marks mails as read or unread, wherever they are of the Inbox and the archive. */
async function markRead(box: Mailbox, ids: readonly string[], archive: string | undefined, on: boolean) {
  const filed: { done: string[]; already: string[] } = { done: [], already: [] };
  const folders = [INBOX, ...(archive ? [archive] : [])];
  const found = await foundIn(box.client, folders, ids);
  for (const [i, folder] of folders.entries()) {
    for (const id of [...filed.done, ...filed.already]) found[i].delete(id);
    if (!found[i].size) continue;
    await box.client.mailboxOpen(folder);
    const here = await mark(box, found[i], (m) => m.flags?.has('\\Seen') === true, { flag: '\\Seen', on });
    filed.done.push(...here.done);
    filed.already.push(...here.already);
  }
  return { done: ids.filter((id) => filed.done.includes(id)), already: ids.filter((id) => filed.already.includes(id)) };
}

async function file(box: Mailbox, ids: readonly string[], to: 'archive' | 'inbox' | 'read' | 'unread'): Promise<Filed> {
  const { archive } = await foldersOf(box.client);
  if (to === 'read' || to === 'unread') return markRead(box, ids, archive, to === 'read');
  if (!archive) throw noArchive(box.client);
  return moveMails(box, ids, archive, to === 'archive' ? 'out' : 'back');
}

async function label(box: Mailbox, ids: readonly string[], name: string, on: boolean): Promise<Filed> {
  const { client } = box;
  const folders = await foldersOf(client);
  const own = folders.own(name);
  if (!own) throw new NotDone(`There is no ${isGmail(client) ? 'label' : 'folder'} "${itsWords(name)}" in your mail.`);
  if (!isGmail(client)) return moveMails(box, ids, own, on ? 'out' : 'back');
  if (!folders.archive) throw noArchive(client);
  const [found] = await foundIn(client, [folders.archive], ids, { labels: true });
  return mark(box, found, (m) => m.labels?.has(own) === true, { flag: own, on, label: true });
}

async function append(box: Mailbox, folder: 'drafts' | 'sent', mail: Buffer): Promise<void> {
  const { client } = box;
  if (folder === 'sent' && isGmail(client)) return;
  const path = (await foldersOf(client))[folder];
  if (!path) throw new NotDone(folder === 'sent' ? 'Your mail server has no folder for sent mail.' : NO_DRAFTS);
  const [raw, flags] = folder === 'sent' ? [mail, ['\\Seen']] : [markedDraft(mail), ['\\Draft', '\\Seen']];
  box.changing = true;
  const saved = await client.append(path, raw, flags).catch((e: PackageError) => {
    if (e.serverResponseCode === 'APPENDLIMIT') throw new NotDone(`${TOO_BIG} Nothing was saved.`);
    if (e.responseStatus === 'NO' || e.responseStatus === 'BAD')
      throw new NotDone(`The mail server didn't keep the mail: ${itsWords(e.responseText)}.`);
    throw e;
  });
  if (!saved) throw new Unsure(BROKE);
}

async function removeDraft(box: Mailbox, id: string): Promise<'removed' | 'gone' | 'changed'> {
  const { client } = box;
  const { drafts, trash } = await foldersOf(client);
  if (!drafts) throw new NotDone(NO_DRAFTS);
  await client.mailboxOpen(drafts);
  const mails = await mailsWith(client, id, { source: { maxLength: MOST_OF_A_DRAFT } });
  if (!mails.length) return 'gone';
  if (!mails.every((m) => isAsLeft(m.source))) return 'changed';
  const uids = uidsOf([mails]);
  if (trash) await move(box, uids, trash);
  else if (client.capabilities.has('UIDPLUS')) await change(box, uids, () => client.messageDelete(uids, { uid: true }));
  else throw new NotDone("Your mail server can't delete one mail alone, so quail leaves the draft where it is.");
  return 'removed';
}

/** `work`, whose failure says nothing about whether the mail it is about went out. */
const neverCertain = <T>(work: Promise<T>): Promise<T> =>
  work.catch((e: Error) => {
    throw e instanceof NotDone ? new Unsure(e.message) : e;
  });

/** The owner's outgoing mail. Reads the password once; throws NotDone when there is none for this account. */
export async function openOutbox(account: MailAccount): Promise<Outbox> {
  const password = passwordOrNotDone(account);
  const inbox = <T>(work: (box: Mailbox) => Promise<T>) => inMailbox(account, password, work);
  // Sent gets the bytes that went out, date and all. The outbox of an effect writes one mail.
  let last: { of: string; raw: Buffer } | undefined;
  const bytesOf = async (m: OutgoingMail) => {
    const of = JSON.stringify(m);
    if (last?.of !== of) last = { of, raw: await written(account.address, m) };
    return last.raw;
  };
  return {
    async send(m, signal) {
      const mail = await bytesOf(m);
      const { smtp } = await signInToSend(account, password, signal);
      return handOver(smtp, account.address, [...new Set([...m.to, ...m.cc])], mail);
    },
    inSent: (id) =>
      neverCertain(
        inbox(async ({ client }) => {
          const { sent } = await foldersOf(client);
          if (!sent)
            throw new Unsure(
              "Your mail server has no folder for sent mail, so quail can't tell whether this one went out before.",
            );
          await client.mailboxOpen(sent, { readOnly: true });
          return (await mailsWith(client, id)).length > 0;
        }),
      ),
    async append(folder, m) {
      const mail = await bytesOf(m);
      const saving = inbox((box) => append(box, folder, mail));
      await (folder === 'sent' ? neverCertain(saving) : saving);
    },
    removeDraft: (id) => inbox((box) => removeDraft(box, id)),
    file: (ids, to) => inbox((box) => file(box, [...new Set(ids)], to)),
    label: (ids, name, on) => inbox((box) => label(box, [...new Set(ids)], name, on)),
  };
}

function passwordOrNotDone(account: MailAccount): string {
  try {
    return readMailPassword(account);
  } catch (e) {
    throw new NotDone((e as Error).message);
  }
}
