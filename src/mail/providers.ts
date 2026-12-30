import type { MailHost } from './account';

/** A mail provider quail knows the servers of. */
export interface Provider {
  name: string;
  domains: readonly string[];
  imap: MailHost;
  smtp: MailHost;
  /** What password it wants, and where to make one. */
  password: string;
  /** Where the owner makes that password, and deletes it. */
  page: string;
}

/** Checked against each one's help pages on 27 December 2026. */
export const PROVIDERS: readonly Provider[] = [
  {
    name: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    imap: { host: 'imap.gmail.com', port: 993 },
    smtp: { host: 'smtp.gmail.com', port: 465 },
    password:
      'It needs an app password, not your Google password. Make one at myaccount.google.com/apppasswords, with 2-Step Verification on.',
    page: 'myaccount.google.com/apppasswords',
  },
  {
    name: 'iCloud Mail',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    imap: { host: 'imap.mail.me.com', port: 993 },
    smtp: { host: 'smtp.mail.me.com', port: 587 },
    password:
      'It needs an app-specific password, not your Apple password. Make one at account.apple.com, under Sign-In and Security.',
    page: 'account.apple.com',
  },
  {
    name: 'Fastmail',
    domains: ['fastmail.com', 'fastmail.fm'],
    imap: { host: 'imap.fastmail.com', port: 993 },
    smtp: { host: 'smtp.fastmail.com', port: 465 },
    password:
      'It needs an app password, not your Fastmail password. Make one at fastmail.com, in Settings, under Privacy & Security.',
    page: 'fastmail.com',
  },
];

/** The provider of an address, by its domain. */
export function providerOf(address: string): Provider | undefined {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return PROVIDERS.find((p) => p.domains.includes(domain));
}

/** The provider behind a server that receives: a domain of the owner's own can be kept at one too. */
export const providerAt = (imap: MailHost): Provider | undefined => PROVIDERS.find((p) => p.imap.host === imap.host);
