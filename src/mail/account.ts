import { readFileSync } from 'node:fs';
import type { ImapFlowOptions } from 'imapflow';
import type { SMTPConnectionOptions } from 'nodemailer/lib/smtp-connection';
import type { Config } from '../config';
import { mailPasswordPath } from '../paths';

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

/** One name at one domain, in ASCII, with nothing in it that could end a header or a command or start another address. */
const ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i;

/** Whether `text` is one plain mail address, `ana@example.com`: no name before it, no letters outside ASCII. */
export const isMailAddress = (text: string): boolean => text.length <= 254 && ADDRESS.test(text);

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
