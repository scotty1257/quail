import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ImapFlow } from 'imapflow';
import { type Config, DEFAULTS, readConfig } from '../config';
import { removeEmptyTable, removeTomlKey, setTomlValue } from '../config/edit';
import { forgetMail } from '../keeper/sources/mail';
import { configPath, mailPasswordPath } from '../paths';
import { writePrivateFile } from '../privatefs';
import { tildify } from '../util/format';
import { saveFailure } from '../util/savefailure';
import {
  hostText,
  type MailAccount,
  type MailHost,
  MailTrouble,
  mailAccount,
  mailboxOf,
  passwordText,
  readMailPassword,
  shortName,
} from './account';
import { isMailAddress } from './address';
import { providerAt, providerOf } from './providers';
import { inMailbox, openOutbox, signInToSend } from './send';

/** How a setup, a test or a removal ended, as a sentence for the owner. The password is never in it. */
export interface MailResult {
  ok: boolean;
  text: string;
}

/** Hears how it is going, a line at a time. */
type Said = (line: string) => void;

/** Whose word on a sender the owner's own server gives, and how many of the newest mails it was looked for in. */
export interface SenderCheck {
  /** The name it signs with, for `mail.trust`. Empty: it doesn't always say. */
  trust: string;
  looked: number;
}

/** The newest mails from others that are asked for the server's word, and how many there must be to believe it. */
const NEWEST = 20;
const ENOUGH = 5;
/** So many are fetched, since the owner's own mails to themselves are among them. */
const FETCHED = 60;

/** The value of the topmost Authentication-Results that has a word on DMARC, or undefined. */
function dmarcLine(headers: string): string | undefined {
  const lines = headers
    .replace(/\r\n/g, '\n')
    .replace(/\n[ \t]+/g, ' ')
    .split('\n');
  return lines
    .flatMap((line) => /^authentication-results:(.*)$/i.exec(line)?.[1] ?? [])
    .map((value) => value.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\([^()]*\)/g, ' ')) // The sender's to fill.
    .find((value) => value.split(';').some((part) => /^\s*dmarc\s*=/i.test(part)));
}

/**
 * The name under which the owner's server says who a mail is really from. `mails` are the headers of the newest mails
 * from others. Anybody can write such a header into a mail, so a name counts only when it is on top in every one of
 * them. Names that differ in their first part alone (mx3.messagingengine.com) count as what they share. Empty when
 * there are too few, or one was without it: quail then believes no sender, which is the safe side.
 */
export function trustedName(mails: readonly string[]): string {
  if (mails.length < ENOUGH) return '';
  const names = mails.map((headers) => /^\s*([^\s;]+)/.exec(dmarcLine(headers) ?? '')?.[1]?.toLowerCase() ?? '');
  const ends = names.map((name) => name.slice(name.indexOf('.') + 1));
  const same = [names, ends].find((all) => all.every((name) => name === all[0]))?.[0] ?? '';
  // At least two parts: "net" alone would be the word of anybody there.
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(same) ? same : '';
}

/** What the Inbox showed. */
interface Look {
  mails: number;
  /** The server says at once when a mail comes. */
  tells: boolean;
  senders: SenderCheck;
}

async function look(client: ImapFlow, own: string): Promise<Look> {
  const { exists } = await client.mailboxOpen('INBOX', { readOnly: true });
  const newest = exists
    ? await client.fetchAll(`${Math.max(1, exists - FETCHED + 1)}:*`, {
        envelope: true,
        headers: ['authentication-results'],
      })
    : [];
  const fromOthers = newest
    .filter((m) => m.envelope?.from?.[0]?.address?.toLowerCase() !== own.toLowerCase())
    .sort((a, b) => b.seq - a.seq)
    .slice(0, NEWEST);
  return {
    mails: exists,
    tells: client.capabilities.has('IDLE'),
    senders: {
      trust: trustedName(fromOthers.map((m) => m.headers?.toString('latin1') ?? '')),
      looked: fromOthers.length,
    },
  };
}

const UNPROVEN =
  "Quail treats every sender as unproven: it can't answer anybody by itself, and mail doesn't interrupt you.";

/** The line on who vouches for senders. `saved` is the name quail goes by, whatever it found now. */
function sendersText({ trust, looked }: SenderCheck, saved: string): string {
  if (trust) return `Senders    ${trust} says who a mail is really from. It did in all of the newest ${looked}.`;
  const found =
    looked < ENOUGH
      ? 'There are too few mails yet to see whether your server says who one is from.'
      : "Your server doesn't always say who a mail is really from.";
  return `Senders    ${found}${saved ? '' : ` ${UNPROVEN}`}`;
}

/** What to add when the name quail goes by isn't the one it found now. One that ends in the saved name is covered. */
function otherName(found: string, saved: string): string | undefined {
  if (found === saved || (saved && found.endsWith(`.${saved}`))) return undefined;
  if (!saved) return 'That is new. Run quail mail setup again, and quail goes by it.';
  return `Quail still believes ${saved} about who a mail is from. Run quail mail setup again to change that.`;
}

const readingText = ({ mails, tells }: Look): string =>
  `works. ${mails.toLocaleString('en-US')} ${mails === 1 ? 'mail' : 'mails'} in the Inbox${
    tells
      ? ', and the server says at once when one comes.'
      : ". The server doesn't say when one comes, so quail looks every 2 minutes."
  }`;

/** What to tell the owner about a check that failed. */
function whyNot(e: unknown): string {
  if (!(e instanceof MailTrouble)) return (e as Error).message;
  if (e.trouble === 'password refused')
    return 'The server refused the password. Gmail and iCloud want an app password, not the one you sign in with.';
  if (e.trouble === 'no such server') return `There is no server called ${e.at.host}. Check the address.`;
  if (e.trouble !== 'unreachable') return e.message;
  return `Quail couldn't reach ${hostText(e.at)}. Check the server and your connection, then run this again.`;
}

const wasRefused = (e: unknown): boolean => e instanceof MailTrouble && e.trouble === 'password refused';

/**
 * Signs in to read and to send, and says how each went. `users` are the names to try, in order: some servers take only
 * the part of an address before the `@`. Gives the name that worked, for both where one does. Nothing is sent, moved or
 * marked.
 */
async function check(
  account: MailAccount,
  users: readonly string[],
  password: string,
  said: Said,
  signal: AbortSignal,
): Promise<{ user: string; senders: SenderCheck }> {
  const [user, ...others] = users;
  const as = { ...account, user };
  let found: Look;
  try {
    found = await inMailbox(as, password, ({ client }) => look(client, account.address), signal);
  } catch (e) {
    if (!wasRefused(e) || !others.length) throw e;
    return check(account, others, password, said, signal);
  }
  said(`Reading    ${readingText(found)}`);
  const { smtp, user: sender } = await signInToSend(as, password, signal);
  smtp.quit();
  said('Sending    works. Nothing was sent.');
  // Else each mail would begin with a name that is refused, and servers ban who is refused too often.
  const isForBoth = others.includes(sender) && (await takesToRead({ ...account, user: sender }, password, signal));
  return { user: isForBoth ? sender : user, senders: found.senders };
}

const takesToRead = (account: MailAccount, password: string, signal: AbortSignal): Promise<boolean> =>
  inMailbox(account, password, async () => true, signal).catch(() => false);

/** `check` as a result: `then` is what follows when it worked. */
async function checked(
  account: MailAccount,
  users: readonly string[],
  password: string,
  o: { said?: Said; signal: AbortSignal },
  then: (found: { user: string; senders: SenderCheck }) => string | undefined,
): Promise<MailResult> {
  try {
    const problem = then(await check(account, users, password, o.said ?? (() => {}), o.signal));
    if (problem) return { ok: false, text: problem };
  } catch (e) {
    if (o.signal.aborted) return { ok: false, text: 'Quail stopped before the mail servers had answered.' };
    return { ok: false, text: whyNot(e) };
  }
  return { ok: true, text: `Quail can read and send mail as ${account.address}.` };
}

const contentOf = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);

/** Makes a file hold `text`, or be gone. One that does already isn't touched: it may be one that can't be written. */
function setContent(path: string, text: string | undefined): void {
  if (contentOf(path) === text) return;
  if (text === undefined) rmSync(path, { force: true });
  else writePrivateFile(path, text);
}

/** The password file before a new setup. One that can't be read is no use to anybody, so it counts as none. */
function passwordBefore(): string | undefined {
  try {
    return contentOf(mailPasswordPath());
  } catch {
    return undefined;
  }
}

/** `work` on the file at `path`, whose error says for the owner which file it was. */
function saving<T>(path: string, work: () => T): T {
  try {
    return work();
  } catch (e) {
    throw new Error(saveFailure(path, e));
  }
}

/**
 * Writes `[mail]` and the password, both or neither. The password before goes first and the new one comes last: should
 * quail die in between, it has none. Throws a sentence for the owner.
 */
function save(account: MailAccount, password: string, trust: string): void {
  const values = {
    address: account.address,
    user: account.user === account.address ? '' : account.user,
    imap: hostText(account.imap),
    smtp: hostText(account.smtp),
    trust,
  };
  const [path, secret] = [configPath(), mailPasswordPath()];
  const [config, before] = [saving(path, () => contentOf(path)), passwordBefore()];
  const withMail = saving(path, () =>
    Object.entries(values).reduce((text, [key, value]) => setTomlValue(text, 'mail', key, value), config ?? ''),
  );
  try {
    saving(secret, forgetPassword);
    saving(path, () => writePrivateFile(path, withMail));
    saving(secret, () => writePrivateFile(secret, passwordText(account, password)));
  } catch (e) {
    setContent(path, config);
    if (before !== undefined) setContent(secret, before);
    throw e;
  }
}

/** Why the account couldn't be saved, or undefined when it was. */
function saveProblem(account: MailAccount, password: string, trust: string): string | undefined {
  try {
    save(account, password, trust);
  } catch (e) {
    return `${(e as Error).message} Nothing was saved.`;
  }
}

/** The mailbox in the settings now. Undefined when there is none, or the settings can't be read. */
function savedMailbox(): string | undefined {
  try {
    const account = mailAccount(readConfig(configPath()));
    return account && mailboxOf(account);
  } catch {
    return undefined; // Saving says what is wrong with them.
  }
}

/** Deletes what quail kept of the mailbox before, when the one just saved is another. What went wrong, as a sentence. */
function forgetProblem(before: string | undefined, account: MailAccount): string | undefined {
  if (before === mailboxOf(account)) return undefined;
  try {
    forgetMail();
  } catch (e) {
    return `Saved. Quail couldn't delete what it kept of the mail before: ${(e as Error).message}`;
  }
}

/**
 * Sets the owner's mail up: finds the servers by the address unless they are given, signs in both ways, and only then
 * saves the account to `[mail]` and the password to a file that only the owner can read. Behind the terminal's form and
 * the page's.
 */
export async function setUpMail(o: {
  address: string;
  password: string;
  user?: string;
  imap?: MailHost;
  smtp?: MailHost;
  said?(line: string): void;
  signal: AbortSignal;
}): Promise<MailResult> {
  const address = o.address.trim();
  if (!isMailAddress(address)) return { ok: false, text: 'That is not a mail address, such as me@example.com.' };
  const known = providerOf(address);
  const [imap, smtp] = [o.imap ?? known?.imap, o.smtp ?? known?.smtp];
  if (!imap || !smtp) {
    const domain = address.slice(address.indexOf('@') + 1);
    return { ok: false, text: `Quail doesn't know the mail servers of ${domain}. Give both, as host:port.` };
  }
  // Google shows an app password in groups of four. Another server's password may have a space of its own.
  const password = providerAt(imap) ? o.password.replace(/\s/g, '') : o.password;
  if (!password.trim() || /[\r\n\0]/.test(password)) return { ok: false, text: 'That is no password.' };
  const account = { address, user: address, imap, smtp };
  const users = o.user ? [o.user] : [address, shortName(address)];
  return checked(account, users, password, o, ({ user, senders }) => {
    o.said?.(sendersText(senders, senders.trust));
    const before = savedMailbox();
    const problem = saveProblem({ ...account, user }, password, senders.trust);
    if (problem) return problem;
    o.said?.(`Saved. The password is in ${tildify(mailPasswordPath())}, which only you can read.`);
    return forgetProblem(before, account);
  });
}

const NOT_SET_UP: MailResult = { ok: false, text: 'No mail account is set up. Run quail mail setup.' };

/** Signs in both ways again with what is saved, and changes nothing. */
export async function testMail(config: Config, o: { said?: Said; signal: AbortSignal }): Promise<MailResult> {
  const account = mailAccount(config);
  if (!account) return NOT_SET_UP;
  let password: string;
  try {
    password = readMailPassword(account);
  } catch (e) {
    return { ok: false, text: (e as Error).message };
  }
  return checked(account, [account.user], password, o, ({ senders }) => {
    o.said?.(sendersText(senders, config.mail.trust));
    const other = otherName(senders.trust, config.mail.trust);
    if (other) o.said?.(other);
    return undefined;
  });
}

/** Sends the owner a mail from themselves, for `quail mail test --send`: the one way to see that one arrives. */
export async function sendTryMail(config: Config, signal: AbortSignal): Promise<MailResult> {
  const account = mailAccount(config);
  if (!account) return NOT_SET_UP;
  const { address } = account;
  try {
    const outbox = await openOutbox(account);
    await outbox.send(
      {
        messageId: `${randomBytes(16).toString('hex')}@${address.slice(address.indexOf('@') + 1)}`,
        to: [address],
        cc: [],
        subject: 'Quail can send mail',
        text: 'You asked quail for this mail with quail mail test --send. It arrived, so sending works.\n',
      },
      signal,
    );
  } catch (e) {
    return { ok: false, text: (e as Error).message };
  }
  return { ok: true, text: `Sent to ${address}. Look in your Inbox.` };
}

/** Deletes the password: the file, what it links to, and what a crash in the middle of writing it left beside it. */
function forgetPassword(): void {
  const path = mailPasswordPath();
  const real = existsSync(path) ? realpathSync(path) : path;
  for (const file of [real, path]) {
    const folder = dirname(file);
    const leftOver = (name: string) => name.startsWith(`.${basename(file)}.`) && name.endsWith('.tmp');
    const names = existsSync(folder) ? readdirSync(folder).filter(leftOver) : [];
    for (const gone of [file, ...names.map((name) => join(folder, name))]) rmSync(gone, { force: true });
  }
}

/** The settings without `[mail]` and with the source off. */
function withoutMail(config: string): string {
  let text = config;
  for (const key of Object.keys(DEFAULTS.mail)) text = removeTomlKey(text, 'mail', key);
  return removeTomlKey(removeEmptyTable(text, 'mail'), 'sources', 'mail');
}

/**
 * Forgets the owner's mail: the password first, then `[mail]`, and the source is off. What quail kept of it goes last:
 * a quail that is reading just now writes no more once the password is gone.
 */
export function removeMail(config: Config): MailResult {
  const isSetUp = existsSync(mailPasswordPath()) || Object.values(config.mail).some(Boolean);
  const account = mailAccount(config);
  const page = account && (providerAt(account.imap) ?? providerOf(account.address))?.page;
  try {
    forgetPassword();
    const settings = contentOf(configPath());
    if (settings !== undefined) setContent(configPath(), withoutMail(settings));
    forgetMail();
  } catch (e) {
    const gone = existsSync(mailPasswordPath()) ? '' : 'The password is deleted. ';
    return { ok: false, text: `${gone}${(e as Error).message}` };
  }
  if (!isSetUp) return { ok: true, text: 'No mail account was set up.' };
  return {
    ok: true,
    text: page
      ? `Removed. The app password still works until you delete it at ${page}.`
      : 'Removed. The password still works at your mail provider, until you change it there.',
  };
}
