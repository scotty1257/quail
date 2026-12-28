import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { writePrivateFile } from '../privatefs';
import { siteOf } from './site';

/** A cookie of the browser, as far as it says whom it is sent to: `.example.com` to every host there, else to one. */
export interface Cookie {
  domain: string;
}

/**
 * How a site came to count: the owner `used` it by hand in quail's window, or a click or a redirect `led` there from
 * such a site. Only from the first kind does the next click make another one count.
 */
type How = 'used' | 'led';
const HOW = z.enum(['used', 'led']);

/** Hosts by name, and domains whose every host counts, by theirs with a dot before it. */
const RECORD = z.object({ hosts: z.record(z.string(), HOW), domains: z.record(z.string(), HOW) });
type Names = Record<string, How>;
interface Kept {
  hosts: Names;
  domains: Names;
}

/** Without a prototype, so that a host named like one of an object's own members isn't found in it. */
const names = (given: Names = {}): Names => Object.assign(Object.create(null), given);
const nothing = (): Kept => ({ hosts: names(), domains: names() });

/**
 * The record lies in the browser's profile folder: with the sign-ins it tells of, gone when they are, and a secret
 * location for quail's other tools, so no call can empty it unasked.
 */
export const recordFile = (profile: string) => join(profile, 'quail-signed-in.json');

/** The host of a public address, as the record keeps it; undefined for this Mac's servers and what is no web page. */
function publicHost(address: string): string | undefined {
  const site = siteOf(address);
  return site && !site.local ? new URL(address).hostname.replace(/\.$/, '') : undefined;
}

/** The names under which a country has its domains given out: `example.co.uk` is one domain, as `example.com` is. */
const UNDER_COUNTRY = /^(co|com|org|net|gov|gob|gouv|gv|edu|ac|go|or|ne|ltd|plc|nhs|sch|mil|web)$/;

/**
 * The domain a site's owner has, as a guess that is rather too wide (all of `github.io`). A site often signs people in
 * at one host (`www.example.com`) with a cookie for another alone (`api.example.com`), which no cookie's domain tells.
 */
function ownDomain(host: string): string | undefined {
  const parts = host.split('.');
  if (parts.length < 2 || isIP(host.replace(/^\[|\]$/g, ''))) return;
  const underCountry = parts.at(-1)?.length === 2 && UNDER_COUNTRY.test(parts.at(-2) ?? '');
  return `.${parts.slice(underCountry ? -3 : -2).join('.')}`;
}

const covers = (domain: string, host: string) => host === domain.slice(1) || host.endsWith(domain);

/**
 * The sites of quail's browser where the owner may be signed in, whose pages are private reads: signing in is done by
 * hand, so each one they used by hand in that window counts, with every site that shares a cookie's domain with it, that
 * a click or redirect led to from it, or that opened it in a window that can speak to its opener. Kept beside the sign-ins (recordFile), as they last from one quail to the
 * next. Servers of this Mac never count.
 *
 * It fails closed. Without a record that can be read, in a profile that was in use, every site with a cookie counts;
 * and when not even the cookies can be read, every public site does.
 *
 * What it can't see: someone who signs in without a single click or key in a page. Chrome's own dialog for that
 * (FedCM) is off (see flags in chrome.ts). Left are a passkey picked from the menu of a field the page itself gave the
 * focus, the browser's own question for a name and a password (HTTP Basic), and a hidden frame of a used site that signs
 * in to the page around it.
 */
export class SignedIn {
  private record: Kept;
  /** The record was lost, and the cookies haven't told yet which sites count instead. */
  private lost: boolean;

  constructor(
    private profile: string,
    private cookies: () => Promise<Cookie[]>,
  ) {
    const fresh = !existsSync(profile) || readdirSync(profile).length === 0;
    const read = fresh ? nothing() : readRecord(profile);
    this.lost = !read;
    this.record = read ?? nothing();
    // From the start, so that a profile without one is known to have lost it.
    if (fresh) this.save();
  }

  /** The owner used a page by hand: its site counts from now on. */
  usedByHand(address: string): void {
    this.add(publicHost(address), 'used');
  }

  /** A click or a redirect led to an address from a site that counts. */
  ledTo(address: string): void {
    this.add(publicHost(address), 'led');
  }

  /** Whether the owner used a site by hand, or one that shares its cookies' domain: where a click leads to others. */
  isUsed(address: string): boolean {
    const host = publicHost(address);
    return host !== undefined && (this.lost || this.how(host) === 'used');
  }

  /** Which of these addresses are of sites where the owner may be signed in now, by the name a yes is kept under. */
  async among(addresses: Iterable<string>): Promise<string[]> {
    const pages = [...addresses].flatMap((address) => {
      const host = publicHost(address);
      return host === undefined ? [] : [{ host, key: siteOf(address)?.key ?? host }];
    });
    if (!pages.length) return [];
    const known = await this.readCookies();
    return [...new Set(pages.filter(({ host }) => !known || this.how(host)).map(({ key }) => key))];
  }

  private how(host: string): How | undefined {
    const found = [
      this.record.hosts[host],
      ...Object.entries(this.record.domains).flatMap(([domain, how]) => (covers(domain, host) ? [how] : [])),
    ];
    return found.includes('used') ? 'used' : found.find(Boolean);
  }

  private add(host: string | undefined, how: How): void {
    if (host === undefined) return;
    const domain = ownDomain(host);
    this.keep({ [host]: how }, domain === undefined ? {} : { [domain]: how });
  }

  /**
   * Adds the domains of the cookies that the sites on record get now: signing in is what sets them, which is after the
   * hand was seen. False when they can't be read while they are all there is to go by.
   */
  async readCookies(): Promise<boolean> {
    const hosts = Object.keys(this.record.hosts);
    if (!this.lost && !hosts.length) return true;
    let cookies: Cookie[];
    try {
      cookies = await this.cookies();
    } catch {
      return false;
    }
    if (this.lost) return this.startOver(cookies);
    const domains = names();
    for (const { domain } of cookies)
      for (const host of domain.startsWith('.') ? hosts : [])
        if (covers(domain, host) && domains[domain] !== 'used') domains[domain] = this.how(host) ?? 'led';
    this.keep({}, domains);
    return true;
  }

  /** Makes a new record in place of the one that was lost: every site that has a cookie. */
  private startOver(cookies: Cookie[]): true {
    const [hosts, domains] = [names(), names()];
    for (const { domain } of cookies) (domain.startsWith('.') ? domains : hosts)[domain] = 'used';
    this.keep(hosts, domains);
    this.lost = false;
    this.save();
    return true;
  }

  /** Takes sites and domains in, a `used` over a `led`, and saves the record when that changed it. */
  private keep(hosts: Names, domains: Names): void {
    const isNews = (known: Names, [name, how]: [string, How]) => known[name] !== 'used' && known[name] !== how;
    const news = {
      hosts: Object.entries(hosts).filter((entry) => isNews(this.record.hosts, entry)),
      domains: Object.entries(domains).filter((entry) => isNews(this.record.domains, entry)),
    };
    if (!news.hosts.length && !news.domains.length) return;
    Object.assign(this.record.hosts, Object.fromEntries(news.hosts));
    Object.assign(this.record.domains, Object.fromEntries(news.domains));
    // One that was lost is written once the cookies have told what was in it; until then it stays lost.
    if (!this.lost) this.save();
  }

  private save(): void {
    const file = recordFile(this.profile);
    try {
      writePrivateFile(file, `${JSON.stringify(this.record, null, 2)}\n`);
    } catch {
      // The old one would say that less counts than does. Without any, the next quail goes by the cookies.
      rmSync(file, { force: true });
    }
  }
}

/** The record of a profile; undefined when it has none that can be read. */
function readRecord(profile: string): Kept | undefined {
  try {
    const { hosts, domains } = RECORD.parse(JSON.parse(readFileSync(recordFile(profile), 'utf8')));
    return { hosts: names(hosts), domains: names(domains) };
  } catch {
    return;
  }
}
