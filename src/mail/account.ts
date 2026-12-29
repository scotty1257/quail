import { readFileSync, statSync } from 'node:fs';
import type { ImapFlow, ImapFlowOptions, ListResponse } from 'imapflow';
import type { SMTPConnectionOptions } from 'nodemailer/lib/smtp-connection';
import { NotDone } from '../autonomy/effect';
import { type Config, readConfig } from '../config';
import { configPath, mailPasswordPath } from '../paths';
import { sha256 } from '../util/hash';
import { isMailAddress } from './address';

/** Where a mail server listens. */
export interface MailHost {
  host: string;
  port: number;
}

/** The owner's one mail account, from `[mail]`. The password is not in it. */
export interface MailAccount {
  address: string;
  /** What to sign in with, where it isn't the address. */
  user: string;
  imap: MailHost;
  smtp: MailHost;
}

/** The part of an address before the `@`, which some servers want for a name to sign in with. */
export const shortName = (address: string): string => address.slice(0, address.indexOf('@'));

/** `imap.example.com:993` as a host and a port, or undefined for anything else: `[mail]` is text the owner can edit. */
export function mailHost(text: string): MailHost | undefined {
  const [, six, name, digits] =
    /^(?:\[([0-9a-f:.]+)\]|([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)):(\d{1,5})$/i.exec(text) ?? [];
  const port = Number(digits);
  return port >= 1 && port <= 65535 ? { host: (six ?? name).toLowerCase(), port } : undefined;
}

/** A server as `[mail]` keeps it, which mailHost reads back. */
export const hostText = ({ host, port }: MailHost): string => `${host.includes(':') ? `[${host}]` : host}:${port}`;

/** The mail account in the settings, or undefined when there is none or a part of it can't be read. */
export function mailAccount(config: Config): MailAccount | undefined {
  const { address, user } = config.mail;
  const [imap, smtp] = [mailHost(config.mail.imap), mailHost(config.mail.smtp)];
  return isMailAddress(address) && imap && smtp ? { address, user: user || address, imap, smtp } : undefined;
}

/** Which mailbox an account is: the same address may be at another provider since. */
export const mailboxOf = ({ address, imap }: MailAccount): string => `${address} ${imap.host}`.toLowerCase();

/** What the password file holds: the password, and below it the account and the servers it is for. */
export const passwordText = ({ address, imap, smtp }: MailAccount, password: string): string =>
  `${password}\n${[address, hostText(imap), hostText(smtp)].join(' ').toLowerCase()}\n`;

/**
 * The password of `account`. It leaves this function for that account's servers alone: test/layering.test.ts says which
 * files may call it. A quail that runs on with the settings from before a new setup, or one whose config.toml names
 * another server since, gets none, or it would sign in with the password of one account at the server of another.
 */
export function readMailPassword(account: MailAccount): string {
  let text = '';
  try {
    text = readFileSync(mailPasswordPath(), 'utf8');
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code !== 'ENOENT')
      throw new Error(`Quail can't read the password of your mail (${code}). Run quail mail setup.`);
  }
  const [password] = text.split('\n');
  if (!password) throw new Error('Quail has no password for your mail. Run quail mail setup.');
  if (text !== passwordText(account, password))
    throw new Error(
      'The password quail has is for another mail account or server. Run quail mail setup, or restart quail if you just did.',
    );
  return password;
}

/** Changes when the owner sets up their mail again, also with the same password, or removes it. */
export function mailSetupMark(): string {
  const { mtimeMs, ino } = statSync(mailPasswordPath(), { throwIfNoEntry: false }) ?? {};
  const { mail } = readConfig(configPath());
  return sha256(JSON.stringify([mail, mtimeMs, ino]));
}

/** The ports where a mail server expects an encrypted connection from the first byte. */
const ENCRYPTED_AT_ONCE = [993, 465];
/** The names of this Mac, where what quail sends stays on it: Proton's bridge listens there, and so do the tests. */
const THIS_MAC = ['localhost', '127.0.0.1', '::1'];

const CONNECT_MS = 20_000;
const GREETING_MS = 15_000;
const SILENT_MS = 45_000;

/**
 * How quail connects to the two servers. The password is not in it. Encrypted, or not at all: from the first byte on
 * the ports for that, else with STARTTLS, without which quail hangs up before it signs in. Only a server on this Mac
 * may do without.
 *
 * Both packages carry on in plain text when STARTTLS is merely missing, unless they are told not to, and imapflow logs
 * to stdout unless `logger` is false. The certificate is checked whatever NODE_TLS_REJECT_UNAUTHORIZED says.
 */
export function connectionOptions({ imap, smtp }: Pick<MailAccount, 'imap' | 'smtp'>): {
  imap: ImapFlowOptions;
  smtp: SMTPConnectionOptions;
} {
  const wants = ({ host, port }: MailHost) => {
    if (ENCRYPTED_AT_ONCE.includes(port)) return 'at once';
    return THIS_MAC.includes(host) ? 'nothing' : 'starttls';
  };
  const both = {
    connectionTimeout: CONNECT_MS,
    greetingTimeout: GREETING_MS,
    socketTimeout: SILENT_MS,
    logger: false as const,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' as const },
  };
  const [reading, sending] = [wants(imap), wants(smtp)];
  return {
    imap: {
      ...both,
      ...imap,
      secure: reading === 'at once',
      ...(reading === 'at once' ? {} : { doSTARTTLS: reading === 'starttls' }),
      // What it tells the server about this Mac otherwise: its system, and the version of that.
      clientInfo: { name: 'quail', version: '', vendor: '', 'support-url': '', os: '' },
    },
    smtp: {
      ...both,
      ...smtp,
      secure: sending === 'at once',
      ...(sending === 'starttls' ? { requireTLS: true } : {}),
      ...(sending === 'nothing' ? { ignoreTLS: true } : {}),
      dnsTimeout: CONNECT_MS,
      // Else the Mac's own name, which the server writes into the headers everybody who gets the mail can read.
      name: '[127.0.0.1]',
    },
  };
}

/** Why quail didn't get in. */
export type Trouble =
  | 'password refused'
  | 'no such server'
  | 'no encryption'
  | 'certificate refused'
  | 'IMAP is off'
  /** It refuses for now, to judge by its words alone: too many connections, or a limit. */
  | 'turned away'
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
  if (trouble === 'turned away') return `The mail server doesn't let quail in just now, so try again later. ${left}`;
  return `Quail couldn't reach the mail server. ${left}`;
}

/** What the two packages put on their errors. */
export interface PackageError {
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
/**
 * A refusal that says the server is busy, a part of it is down, or quail asked too much (RFC 5530, but for the last,
 * which isn't in it). Gmail says OVERQUOTA of commands and bytes too, and not of the mailbox alone.
 */
const BUSY = ['UNAVAILABLE', 'INUSE', 'LIMIT', 'OVERQUOTA', 'THROTTLED'];
/** One that says nothing about the password: it is that, or the server is broken. */
const NOT_NOW = [...BUSY, 'SERVERBUG'];
/** The same in words, from a server that has no code for it: "[ALERT] Too many simultaneous connections." */
const NOT_NOW_SAID = /\b(?:connections?|limits?|later|again in|temporar(?:y|ily))\b/i;
const saysNotNow = ({ serverResponseCode = 'ALERT', responseText = '' }: PackageError): boolean =>
  serverResponseCode === 'ALERT' && NOT_NOW_SAID.test(responseText);
const IMAP_OFF = /\bimap\b.*\b(?:disabled|off|not enabled)\b|\b(?:not enabled|disabled|enable)\b.*\bimap\b/i;
/** "Invalid credentials", "The password is incorrect". */
const WRONG_PASSWORD =
  /\b(?:invalid|incorrect|wrong|bad)\b.*\b(?:password|credentials|login)\b|\b(?:password|credentials|login)\b.*\b(?:invalid|incorrect|wrong|bad)\b/i;

/** Why the server refused to sign quail in. One that calls the password wrong means that, whatever it says beside it. */
function refusalOf(e: PackageError): Trouble {
  const { serverResponseCode: code = '', responseText: said = '' } = e;
  const isNotNow = NOT_NOW.includes(code);
  if (!isNotNow && WRONG_PASSWORD.test(said)) return 'password refused';
  if (IMAP_OFF.test(said)) return 'IMAP is off';
  if (isNotNow) return 'unreachable';
  return saysNotNow(e) ? 'turned away' : 'password refused';
}

/** What an error on the way in means, for either package. */
export function troubleOf(error: unknown): Trouble {
  const e = (error ?? {}) as PackageError;
  const codes = [e.originalCode, e.code].filter((c) => c !== undefined);
  if (codes.some((c) => NO_SUCH_NAME.includes(c))) return 'no such server';
  if (codes.some((c) => BAD_CERTIFICATE.test(c))) return 'certificate refused';
  if (e.tlsFailed || codes.some((c) => NO_TLS.test(c))) return 'no encryption';
  if (e.authenticationFailed) return refusalOf(e);
  if (e.code === 'EAUTH' && (e.responseCode ?? 0) >= 500) return 'password refused';
  return 'unreachable';
}

/**
 * Whether the server says that it does nothing for now, whatever quail asks. That needn't be true: it can say so of one
 * mail, such as one over a limit for a mail. SERVERBUG isn't among them, since servers say it of one they can't read.
 * ETHROTTLE is what the package makes of Microsoft's "Request is throttled".
 */
export const isBusy = (e: PackageError): boolean =>
  BUSY.includes(e.serverResponseCode ?? '') || e.code === 'ETHROTTLE' || saysNotNow(e);

/** Gmail keeps a mail once and shows it under each of its labels, where others have folders. */
export const isGmail = (client: ImapFlow): boolean => client.capabilities.has('X-GM-EXT-1');

/**
 * What the mail program uses a folder for, such as `\\Sent`; undefined for one of the owner's. Where the server marks
 * none, the package goes by the name, in many languages and however deep the folder is. quail takes that for a folder at
 * the top alone: "Clients/Archive" is the owner's. So is every label in Gmail, which marks its own folders.
 */
export function roleOf(client: ImapFlow, f: ListResponse): string | undefined {
  if (f.specialUseSource === 'extension') return f.specialUse;
  const isAtTop = !f.parentPath || f.parentPath + f.delimiter === client.namespace?.prefix;
  return isAtTop && !isGmail(client) ? f.specialUse : undefined;
}

/** Whether it is a folder or a label that the owner made, and none a mail program has a use for. */
export const isOwnFolder = (client: ImapFlow, f: ListResponse): boolean =>
  !roleOf(client, f) && !f.flags.has('\\Noselect') && !/^(?:INBOX$|\[(?:Gmail|Google ?Mail)\])/i.test(f.path);

/**
 * What `ask` gives, if the server did all of it. One that handles only so many mails in a command may do a part and say
 * so (RFC 9738). The package returns that part as if it were everything, and tells by this event alone.
 */
export async function whole<T>(client: ImapFlow, ask: () => Promise<T>): Promise<T> {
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
