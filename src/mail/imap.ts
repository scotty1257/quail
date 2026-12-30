import { buffer } from 'node:stream/consumers';
import { convert } from 'html-to-text';
import type { FetchMessageObject, FetchQueryObject, ImapFlow, MessageStructureObject, SearchObject } from 'imapflow';
import { readConfig } from '../config';
import { configPath } from '../paths';
import { capNesting } from '../tools/pagetext';
import { headText, normalizeText, plainLine } from '../util/text';
import { within } from '../util/within';
import {
  connectionOptions,
  isBusy,
  isGmail,
  isOwnFolder,
  type MailAccount,
  MailTrouble,
  mailAccount,
  type PackageError,
  readMailPassword,
  roleOf,
  troubleOf,
  whole,
} from './account';
import { headerLines, headerText, peopleIn } from './parse';

/*
 * The owner's mailbox, to read (6.2 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md). It is opened
 * with EXAMINE and mails are fetched with PEEK, so the server itself refuses to mark one as read. What it says is a
 * stranger's text, and what the package makes of a damaged answer looks like a whole one: where an answer isn't sure to
 * be complete, this throws, and whoever watches connects again and asks from where it was.
 */

/** One signed-in connection. It opens mailboxes to read: nothing here can mark, move or delete a mail. */
export interface MailLink {
  /** The paths by their special use (\Sent, \Drafts, \Archive or \All), INBOX always, and the owner's own folders. */
  folders(): Promise<MailFolders>;
  open(path: string): Promise<{ validity: number; next: number }>;
  /**
   * The mails with a higher UID, oldest first, at most `max` of the newest. `left` is how many older ones that leaves
   * out, and `upto` the highest UID there was, also of a mail that was skipped. Throws a Withheld when the server keeps
   * one to itself, or its text, unless it `takesLess`, and an error that saidNo knows when it is busy.
   */
  after(uid: number, max: number, o?: Only): Promise<Answered>;
  /** What the owner did with these elsewhere. A UID the server doesn't name any more is `gone`. */
  state(uids: readonly number[]): Promise<Map<number, 'unread' | 'read' | 'gone'>>;
  /** Resolves when the server says something changed since `after`, or after 2 minutes, when it is time to ask anyway. */
  change(signal: AbortSignal): Promise<void>;
  /** Why it ended; undefined when quail ended it. */
  readonly closed: Promise<Error | undefined>;
  close(): Promise<void>;
}

export interface MailFolders {
  inbox: string;
  sent?: string;
  drafts?: string;
  archive?: string;
  /** The owner's own folders, which Gmail calls labels. */
  labels: { gmail: boolean; names: string[] };
}

/** What `after` gives. */
export interface Answered {
  mails: Fetched[];
  left: number;
  upto: number;
  /** Those that the server names and doesn't give out. */
  withheld: KeptBack[];
  /** Those of `mails` whose text it keeps back. */
  withoutText: KeptBack[];
  /**
   * Whether the server gives out mails: true when one came with its text, and false when it kept some back and gave
   * none of the others whole. Then it may have a bad moment and give all of it later, so nobody should go on without
   * those unless it gives out one elsewhere. Undefined when this shows neither.
   */
  gives?: boolean;
  /**
   * The server gives out nothing of this folder: it kept back one mail after the other, or one that isn't new either.
   * Then there is nothing else in here, and `upto` is where it began, so that quail can ask for all of them again.
   */
  stopped?: true;
}

/** A mail that the server keeps back, or its text, with the time it came where the server says that. */
export interface KeptBack {
  at?: number;
}

/** Which of the mails `after` gives, and how much of each. */
interface Only {
  /** None that came before the day of this time. */
  since?: number;
  /** Mails from these addresses are left out, and nothing but their From is fetched. */
  skips?(from: readonly string[]): boolean;
  /** Without text, files and report. */
  headersOnly?: boolean;
  /** Goes on where the server names a mail and doesn't give it out, and has one whose text it keeps back without that. */
  takesLess?: boolean;
  /** What earlier looks at the same mails found out. This one adds to it. */
  had?: Had;
}

/**
 * What quail knows of a folder's mails from looks that came to nothing. The next one goes on from there, or it would
 * never get further than a server lets it that answers only so much on a line.
 */
export interface Had {
  /** Those that the server gave whole, by UID. */
  mails: Map<number, Fetched>;
  /** In how many looks it said that it is busy when quail asked for these. */
  busy: Map<number, number>;
}
export const nothingHad = (): Had => ({ mails: new Map(), busy: new Map() });

/** The server names a mail and gives no headers of it, or no text, though it answers everything else. */
export class Withheld extends Error {
  /** `isDown`: it gives out no mail at all, of one folder or of both. */
  constructor(readonly isDown = false) {
    super("The mail server names a mail that it doesn't give out.");
  }
}

/** The server said no, and the line is as good as before. */
class Refused extends Error {}

/** It said no, and this is about itself: it says the same to whatever quail asks next. */
class Busy extends Error {
  constructor() {
    super('The mail server is busy.');
  }
}

/** Whether the server said no. Another folder, on a line of its own, may do as well as before. */
export const saidNo = (e: unknown): boolean => e instanceof Refused || e instanceof Busy;

export interface Fetched {
  uid: number;
  at: number;
  /** It has \Seen. */
  read: boolean;
  headers: [name: string, value: string][];
  /** The plain part, else the HTML part as text. At most 256 KB are fetched, and 20,000 characters kept. */
  text: string;
  /** There is more text than that, or it couldn't be found. */
  cut?: true;
  files: { name: string; type: string; bytes: number }[];
  /** A multipart/report: its message/delivery-status part, and the headers of the mail it is about. */
  report?: { text: string; returned: string };
}

/** How often quail asks by itself: a server need not say that something changed, and a line can go dead unnoticed. */
const ASK_MS = 2 * 60_000;
/**
 * When the package takes a line on which nothing is said for a dead one. That is long, since one of quail's two lines
 * says nothing while the other reads the mails of two weeks. The deadlines below notice a dead one far sooner.
 */
const QUIET_MS = 30 * 60_000;
const SIGN_IN_MS = 60_000;
/** How long one answer may take. The first of a look is a mere sign of life, which a dead line doesn't give. */
const ANSWER_MS = 2 * 60_000;
const SIGN_OF_LIFE_MS = 20_000;
const GOODBYE_MS = 2_000;

/** How many mails one command is about. */
const AT_ONCE = 50;
const MOST_BYTES = 256 * 1024;
const MOST_TEXT = 20_000;
/** How many plain and how many HTML parts are read of one mail. Each is a request, and a small mail can have thousands. */
const MOST_PARTS = 20;
/**
 * How many mails the server may keep back before quail asks for no more, when it has given out none. Then it is hardly a
 * matter of these mails, and each takes a few commands, which a server that is at its limit gets again at every look.
 */
const MOST_IN_VAIN = 10;
/** In how many looks the server says of one mail that it is busy before quail believes that this is about the mail. */
const MOST_BUSY = 3;
/** What a report and the headers it returns may take, each. Both are a few lines. */
const MOST_OF_A_REPORT = 64 * 1024;
const MOST_FILES = 50;

/** All that quail asks to see of a mail's headers. */
const HEADERS = [
  ...['From', 'To', 'Cc', 'Subject', 'Date', 'Message-ID', 'In-Reply-To', 'References', 'Authentication-Results'],
  ...['Auto-Submitted', 'List-Id', 'List-Unsubscribe', 'Precedence', 'Content-Type'],
];

const NO_ANSWER = 'The mail server ended the connection or gave no clear answer.';

/** Signs in to the owner's IMAP server. Throws a MailTrouble when that doesn't work. `wait` is for tests. */
export async function connectMail(
  account: MailAccount,
  password: string,
  signal: AbortSignal,
  { wait = ASK_MS }: { wait?: number } = {},
): Promise<MailLink> {
  const { ImapFlow } = await import('imapflow');
  const client = new ImapFlow({
    ...connectionOptions(account).imap,
    auth: { user: account.user, pass: password },
    disableAutoIdle: true,
    socketTimeout: QUIET_MS,
  });
  const link = new OpenLink(client, signal, wait);
  const late = setTimeout(() => link.hangUp(), SIGN_IN_MS);
  try {
    signal.throwIfAborted();
    await client.connect();
    return link;
  } catch (e) {
    link.hangUp();
    throw new MailTrouble(troubleOf(e), account.imap, 'Nothing was read.');
  } finally {
    clearTimeout(late);
  }
}

class OpenLink implements MailLink {
  readonly closed: Promise<Error | undefined>;
  /** Quail ended it, so that it is over is no trouble. */
  private isOurs = false;
  /** The server said something since quail last asked. */
  private isNews = false;
  private tell = () => {};

  constructor(
    private readonly client: ImapFlow,
    signal: AbortSignal,
    private readonly wait: number,
  ) {
    const news = () => {
      this.isNews = true;
      this.tell();
    };
    for (const event of ['exists', 'expunge', 'flags'] as const) client.on(event, news);
    // One that comes when nobody waits any more would end quail, with the server's words on the screen.
    client.on('error', () => {});
    const stop = () => this.hangUp();
    signal.addEventListener('abort', stop, { once: true });
    this.closed = new Promise((resolve) => {
      client.once('close', () => {
        signal.removeEventListener('abort', stop);
        resolve(this.isOurs ? undefined : new Error(NO_ANSWER));
        news(); // Whoever waits for some asks next, and hears that it is over.
      });
    });
  }

  hangUp(): void {
    this.isOurs = true;
    this.client.close();
  }

  async close(): Promise<void> {
    this.isOurs = true;
    if (this.client.usable) await within(GOODBYE_MS, this.client.logout()).catch(() => {});
    this.client.close();
  }

  /**
   * What the server answers, when that is all of it. An error of the package's holds the server's words, and those can
   * hold the password, so none leaves here, and it is no `cause` either. A NO is a Refused, or a Busy.
   */
  private async ask<T>(work: () => Promise<T>, ms = ANSWER_MS): Promise<T> {
    const late = setTimeout(() => this.client.close(), ms);
    try {
      return await whole(this.client, work);
    } catch (e) {
      if (isBusy(e as PackageError)) throw new Busy();
      throw (e as PackageError).responseStatus === 'NO' ? new Refused(NO_ANSWER) : new Error(NO_ANSWER);
    } finally {
      clearTimeout(late);
    }
  }

  async folders(): Promise<MailFolders> {
    const all = await this.ask(() => this.client.list());
    // The Inbox is always there, so a list without anything is no answer.
    if (!all.length) throw new Error(NO_ANSWER);
    const at = (use: string) => all.find((f) => roleOf(this.client, f) === use)?.path;
    const gmail = isGmail(this.client);
    return {
      inbox: all.find((f) => f.path.toUpperCase() === 'INBOX')?.path ?? 'INBOX',
      sent: at('\\Sent'),
      drafts: at('\\Drafts'),
      archive: at(gmail ? '\\All' : '\\Archive'), // Gmail's archive is All Mail.
      labels: { gmail, names: all.filter((f) => isOwnFolder(this.client, f)).map((f) => f.path) },
    };
  }

  async open(path: string): Promise<{ validity: number; next: number }> {
    const box = await this.ask(() => this.client.mailboxOpen(path, { readOnly: true }));
    const [validity, next] = [Number(box.uidValidity), box.uidNext];
    // Without these two quail can't tell which mails it has read.
    if (!(validity > 0 && next > 0)) throw new Error(NO_ANSWER);
    return { validity, next };
  }

  async after(
    uid: number,
    max: number,
    { since, skips, headersOnly, takesLess, had = nothingHad() }: Only = {},
  ): Promise<Answered> {
    await this.ask(() => this.client.noop(), SIGN_OF_LIFE_MS);
    // Before the question: what comes in from here on may not be in the answer.
    this.isNews = false;
    const found = await this.uids({ uid: `${uid + 1}:*`, ...(since !== undefined && { since: new Date(since) }) });
    // `5:*` also names the newest mail when its UID is lower than 5 (RFC 3501, 6.4.8).
    const uids = found.filter((u) => u > uid).sort((a, b) => a - b);
    const newest = uids.slice(Math.max(0, uids.length - max));
    const before = newest.flatMap((u) => had.mails.get(u) ?? []).filter((mail) => !skips?.(sendersOf(mail.headers)));
    const asked = new Set(newest.filter((u) => !had.mails.has(u)));

    const o = { withParts: !headersOnly, skips, had };
    const other = () => this.other((u) => asked.has(u) && !had.mails.has(u), o);
    // Where it gave out some at an earlier look, many in vain are no sign that it gives out none.
    const kept = nothingKept(before.length > 0);
    const mails = await this.read([...asked], { ...o, other, ...(takesLess && { kept }) }).catch((e: unknown) => {
      // Where it takes less, this comes only after many in vain.
      if (takesLess && e instanceof Withheld) return undefined;
      throw e;
    });
    const stopped = { ...NO_MAILS, upto: uid, gives: false, stopped: true as const };
    if (!mails) return stopped;
    const isKept = isAnyKept(kept);
    const isGiven = mails.some((mail) => isWhole(mail, o));
    // Whatever the server calls it: it is no matter of these mails when it now keeps back another too.
    const sign = isKept ? await other() : undefined;
    if (sign === 'kept' && isGiven) throw new Busy();
    if (sign === 'kept') {
      had.mails.clear(); // Else the next look asks for all the others too, of a folder that is down.
      return stopped;
    }

    // What the owner did since with those that quail read at an earlier look.
    const states = await this.state(before.map((mail) => mail.uid));
    const all = [...before.map((mail) => ({ ...mail, read: mail.read || states.get(mail.uid) === 'read' })), ...mails];
    const isGiving = isGiven || sign === 'given';
    return {
      ...{ mails: all.sort((a, b) => a.uid - b.uid), left: uids.length - newest.length, upto: uids.at(-1) ?? uid },
      ...{ withheld: kept.mails, withoutText: kept.texts },
      // Headers alone are no sign that it gives out texts too.
      gives: isKept && !isGiving ? false : (isGiving && !headersOnly) || undefined,
    };
  }

  /**
   * What the server does with the newest mail that isn't in question: gives it out, or keeps it back too. Undefined
   * where there is none, or it shows neither.
   */
  private async other(
    isInQuestion: (uid: number) => boolean,
    { withParts, skips }: Pick<Reading, 'withParts' | 'skips'>,
  ): Promise<'given' | 'kept' | undefined> {
    const uid = (await this.uids({ uid: '1:*' }))
      .filter((u) => !isInQuestion(u))
      .sort((a, b) => a - b)
      .at(-1);
    if (uid === undefined) return undefined;
    const kept = nothingKept();
    const mails = await this.read([uid], { withParts, skips, kept, had: nothingHad() });
    if (isAnyKept(kept)) return 'kept';
    return mails.some((mail) => isWhole(mail, { withParts })) ? 'given' : undefined;
  }

  /** These mails, oldest first, without those that are gone by now or to be left out. */
  private async read(uids: readonly number[], { skips, ...o }: Reading): Promise<Fetched[]> {
    const { kept, had } = o;
    const inVain = kept?.inVain;
    const wanted = skips ? await this.notFrom(skips, uids, { ...o, withParts: false }) : uids;
    if (kept) kept.inVain = inVain; // That it gives out who a mail is from is no sign of the rest.
    const mails: Fetched[] = [];
    for await (const row of this.rows(wanted, { headers: HEADERS, flags: true, internalDate: true }, o)) {
      const mail = await this.mailOf(row, o);
      if (!mail) continue;
      mails.push(mail);
      if (!isWhole(mail, o)) continue;
      had.mails.set(mail.uid, mail);
      if (kept) kept.inVain = undefined;
    }
    return mails.sort((a, b) => a.uid - b.uid);
  }

  async state(uids: readonly number[]): Promise<Map<number, 'unread' | 'read' | 'gone'>> {
    const states = new Map<number, 'unread' | 'read' | 'gone'>();
    for (const some of inTurn(uids)) {
      const rows = (await this.fetch(some, { flags: true }, (row) => !!row.flags)) ?? NO_ROWS;
      for (const [uid, { flags }] of rows) {
        if (flags?.has('\\Deleted')) states.set(uid, 'gone');
        else states.set(uid, flags?.has('\\Seen') ? 'read' : 'unread');
      }
      const missing = some.filter((uid) => !rows.has(uid));
      const there = missing.length ? await this.uids({ uid: missing.join(',') }) : [];
      for (const uid of missing) if (!there.includes(uid)) states.set(uid, 'gone');
    }
    return states;
  }

  async change(signal: AbortSignal): Promise<void> {
    if (this.isNews) return;
    const news = new Promise<void>((resolve) => {
      this.tell = resolve;
    });
    // It goes on until the next command. Where the server has none of it, the package would ask in a circle.
    if (this.client.capabilities.has('IDLE')) this.client.idle().catch(() => {});
    await within(this.wait, news, signal);
  }

  /** The UIDs that match, or an error when that isn't sure to be all of them. */
  private uids(query: SearchObject): Promise<number[]> {
    return this.ask(async () => {
      const found = await this.client.search(query, { uid: true, strict: true });
      if (!found) throw Object.assign(new Error(), { responseStatus: 'NO' }); // All that the package says of one.
      return found;
    });
  }

  /**
   * What the server answers about these mails. That it is busy is a no to one of them like any other, where it has said
   * so of that one at look after look and gives out another at the same moment.
   */
  private async askOf<T>(uids: readonly number[], { had, other }: Patience, work: () => Promise<T>): Promise<T> {
    try {
      return await this.ask(work);
    } catch (e) {
      if (!(e instanceof Busy)) throw e;
      const timesOf = (uid: number) => had.busy.get(uid) ?? 0;
      // One of which it said so is asked for alone.
      if (timesOf(uids[0]) >= MOST_BUSY && (await other?.()) === 'given') throw new Refused(NO_ANSWER);
      for (const uid of uids) had.busy.set(uid, timesOf(uid) + 1);
      throw e;
    }
  }

  /**
   * What the server says of these mails, by UID. It may speak of others in between, or say less than it was asked.
   * Undefined when it says no, which can be because of one of them.
   */
  private async fetch(
    uids: readonly number[],
    query: FetchQueryObject,
    isAnswer: (row: FetchMessageObject) => boolean,
    o: Patience = { had: nothingHad() },
  ): Promise<Map<number, FetchMessageObject> | undefined> {
    const rows = await this.askOf(uids, o, () =>
      this.client.fetchAll(uids.join(','), { uid: true, ...query }, { uid: true }),
    ).catch((e: unknown) => {
      if (e instanceof Refused) return undefined;
      throw e;
    });
    return rows && new Map(rows.filter((row) => uids.includes(row.uid) && isAnswer(row)).map((row) => [row.uid, row]));
  }

  /**
   * These mails, without those that are gone by now. The newest come first, whatever order the server gives them in: one
   * that kept back many gives out a mail again with one of those. Each that is missing is asked for alone, since a
   * server can say no to all of them because of one. So is each at which it said that it is busy, after all the others:
   * where that is because of one mail, the others are read by then.
   *
   * The package leaves out a mail whose parts it can't make sense of, and anybody can send one: that one comes without
   * its parts, and never holds up the others. Where the server says no to the parts, it can give them later.
   */
  private async *rows(uids: readonly number[], query: FetchQueryObject, o: HowMuch) {
    const { withParts, kept } = o;
    const { busy } = o.had;
    const hasHeaders = (row: FetchMessageObject) => !!row.headers;
    const queryWithParts = { ...query, bodyStructure: withParts };
    const together = inTurn(uids.filter((uid) => !busy.has(uid)));
    const alone = uids.filter((uid) => busy.has(uid)).map((uid) => [uid]);
    for (const some of [...alone, ...together].reverse()) {
      const rows = (await this.fetch(some, queryWithParts, hasHeaders, o)) ?? NO_ROWS;
      yield* [...rows.values()].sort((a, b) => b.uid - a.uid);
      const missing = some.filter((uid) => !rows.has(uid));
      const there = missing.length ? await this.uids({ uid: missing.join(',') }) : [];
      for (const uid of there.sort((a, b) => b - a)) {
        const answer = await this.fetch([uid], queryWithParts, hasHeaders, o);
        const less = withParts && !answer?.has(uid) ? await this.fetch([uid], query, hasHeaders, o) : undefined;
        const row = answer?.get(uid) ?? less?.get(uid);
        if (!row) {
          goOnWithout(kept).mails.push({ at: await this.cameAt(uid, o) });
          continue;
        }
        if (!answer) goOnWithout(kept).texts.push({ at: timeOf(row.internalDate) });
        yield row;
      }
    }
  }

  /** When a mail came, which a server can know of one that it gives nothing else of. */
  private async cameAt(uid: number, o: HowMuch): Promise<number | undefined> {
    const rows = await this.fetch([uid], { internalDate: true }, (row) => !!row.internalDate, o);
    return timeOf(rows?.get(uid)?.internalDate);
  }

  private async notFrom(skips: (from: readonly string[]) => boolean, uids: readonly number[], o: HowMuch) {
    const wanted: number[] = [];
    for await (const row of this.rows(uids, { headers: ['From'] }, o)) {
      if (!skips(sendersOf(headersOf(row)))) wanted.push(row.uid);
      if (o.kept) o.kept.inVain = undefined;
    }
    return wanted.sort((a, b) => a - b);
  }

  /** The mail with its text, or undefined when it is gone by now. */
  private async mailOf(row: FetchMessageObject, o: HowMuch): Promise<Fetched | undefined> {
    const { withParts, kept } = o;
    const mail: Fetched = {
      uid: row.uid,
      at: timeOf(row.internalDate) ?? Date.now(),
      read: row.flags?.has('\\Seen') ?? false,
      headers: headersOf(row),
      text: '',
      files: [],
    };
    if (!withParts) return mail;
    if (!row.bodyStructure) return { ...mail, cut: true };
    const leaves = leavesOf(row.bodyStructure);
    mail.files = leaves.filter(isFile).slice(0, MOST_FILES).map(fileOf);
    try {
      const report =
        row.bodyStructure.type === 'multipart/report' ? await this.reportOf(row.uid, leaves, o) : undefined;
      return { ...mail, ...(await this.textOf(row.uid, leaves, o)), ...(report && { report }) };
    } catch (e) {
      if (!(e instanceof Withheld)) throw e;
      if (!(await this.uids({ uid: String(row.uid) })).length) return undefined;
      goOnWithout(kept).texts.push({ at: timeOf(row.internalDate) });
      return { ...mail, cut: true };
    }
  }

  /** What the mail says: its plain parts, or where they say nothing, the HTML ones. */
  private async textOf(uid: number, leaves: readonly Leaf[], o: HowMuch): Promise<Pick<Fetched, 'text' | 'cut'>> {
    let isCut = false;
    let left = MOST_BYTES;
    const read = async (type: string) => {
      const texts: string[] = [];
      const parts = leaves.filter((one) => one.type === type && !isFile(one));
      if (parts.length > MOST_PARTS) isCut = true;
      for (const leaf of parts.slice(0, MOST_PARTS)) {
        const { text, bytes } = left > 0 ? await this.download(uid, leaf, left, o) : { text: '', bytes: 0 };
        left -= bytes;
        if (left <= 0) isCut = true;
        texts.push(text);
      }
      return texts;
    };
    const plain = normalizeText((await read('text/plain')).join('\n\n')).trim();
    const text = plain || normalizeText((await read('text/html')).map(textOfHtml).join('\n\n')).trim();
    const kept = headText(text, MOST_TEXT);
    return { text: kept, ...((isCut || kept !== text) && { cut: true }) };
  }

  private async reportOf(uid: number, leaves: readonly Leaf[], o: HowMuch): Promise<Fetched['report']> {
    const status = leaves.find(({ type }) => type === 'message/delivery-status');
    const returned = leaves.find(({ type }) => type === 'text/rfc822-headers' || type === 'message/rfc822');
    if (!status || !returned) return undefined;
    const { text } = await this.download(uid, status, MOST_OF_A_REPORT, o);
    const mail = await this.download(uid, returned, MOST_OF_A_REPORT, o);
    // Where the whole mail comes back, what its text says is none of its headers.
    return { text, returned: mail.text.split(/\r?\n\r?\n/, 1)[0] };
  }

  /** The first bytes of a part, decoded. Throws a Withheld when there are some and the server doesn't give them. */
  private async download(uid: number, leaf: Leaf, maxBytes: number, o: HowMuch) {
    const given = await this.askOf([uid], o, async () => {
      const { content } = await this.client.download(String(uid), leaf.part, { uid: true, maxBytes });
      return content && (await buffer(content));
    }).catch((e: unknown) => {
      // It said no to this part, or stopped in the middle of it. A line that broke, or a server that is busy, is no
      // matter of this mail's.
      if (!this.client.usable || e instanceof Busy) throw e;
      return undefined;
    });
    if (!given && leaf.bytes) throw new Withheld();
    return { text: given?.toString('utf8') ?? '', bytes: given?.length ?? 0 };
  }
}

const NO_MAILS = { mails: [], left: 0, withheld: [], withoutText: [] };
const NO_ROWS: ReadonlyMap<number, FetchMessageObject> = new Map();

/** What tells a server that is busy from one that says so of one mail. */
interface Patience {
  had: Had;
  /** Whether it gives out one that isn't in question. */
  other?(): Promise<'given' | 'kept' | undefined>;
}

/** How much of some mails is read, and where it is noted what the server keeps to itself. Without that it is an error. */
interface HowMuch extends Patience {
  withParts: boolean;
  kept?: Kept;
}
type Reading = HowMuch & Pick<Only, 'skips'>;

/** Whether the server gave all that quail asked for. One without any text shows nothing. */
const isWhole = ({ text }: Fetched, { withParts }: Pick<HowMuch, 'withParts'>): boolean => !withParts || text !== '';

interface Kept {
  /** The mails that the server names and doesn't give out. */
  mails: KeptBack[];
  /** Others whose text it keeps back. */
  texts: KeptBack[];
  /** How many it kept back of those that quail has asked for by now, or undefined once it gave out one. */
  inVain?: number;
}
const nothingKept = (hasGiven = false): Kept => ({ mails: [], texts: [], ...(!hasGiven && { inVain: 0 }) });
const isAnyKept = ({ mails, texts }: Kept): boolean => mails.length > 0 || texts.length > 0;

/** Where to note one that the server keeps back. Throws when quail doesn't go on without it. */
function goOnWithout(kept: Kept | undefined): Kept {
  if (!kept || kept.inVain === MOST_IN_VAIN) throw new Withheld();
  if (kept.inVain !== undefined) kept.inVain += 1;
  return kept;
}

function timeOf(date: Date | string | undefined): number | undefined {
  const at = new Date(date ?? Number.NaN).getTime();
  return Number.isNaN(at) ? undefined : at;
}

/** The UIDs in as many commands as it takes. */
const inTurn = (uids: readonly number[]): number[][] =>
  Array.from({ length: Math.ceil(uids.length / AT_ONCE) }, (_, i) => uids.slice(i * AT_ONCE, (i + 1) * AT_ONCE));

const headersOf = (row: FetchMessageObject): Fetched['headers'] => headerLines(row.headers?.toString('utf8') ?? '');

const sendersOf = (headers: Fetched['headers']): string[] =>
  peopleIn(headers.filter(([name]) => name === 'from').map(([, value]) => value)).map(({ address }) => address);

/** A part of a mail that has no parts itself. */
interface Leaf {
  part: string;
  type: string;
  name: string;
  /** What it is for: `attachment` or `inline`. */
  use: string;
  /** Another part shows it, as HTML does a picture. */
  isShown: boolean;
  bytes: number;
}

/** The parts of a mail in order. A mail in it is one part: its text is not this sender's. */
function leavesOf(node: MessageStructureObject): Leaf[] {
  const type = node.type.toLowerCase();
  if (node.childNodes?.length && type !== 'message/rfc822') return node.childNodes.flatMap(leavesOf);
  const size = node.size ?? 0;
  return [
    {
      part: node.part ?? '1',
      type,
      name: plainLine(headerText(node.dispositionParameters?.filename ?? node.parameters?.name ?? '')),
      use: node.disposition?.toLowerCase() ?? '',
      isShown: !!node.id && type.startsWith('image/'),
      // base64 makes four characters of three bytes, and breaks the line after 76.
      bytes: node.encoding?.toLowerCase() === 'base64' ? Math.floor((size * 3 * 76) / (4 * 78)) : size,
    },
  ];
}

const isFile = ({ type, name, use, isShown }: Leaf): boolean =>
  use === 'attachment' || type === 'message/rfc822' || (name !== '' && !isShown);

const fileOf = ({ name, type, bytes }: Leaf): Fetched['files'][number] => ({ name, type, bytes });

const ownLine = { format: 'block', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } };
const HTML = {
  wordwrap: false as const,
  selectors: [
    { selector: 'a', options: { ignoreHref: true } },
    { selector: 'img', format: 'skip' },
    // Tables lay out most mails, so a cell is a line rather than a word that runs into the next.
    ...['td', 'th'].map((selector) => ({ selector, ...ownLine })),
    ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((selector) => ({ selector, options: { uppercase: false } })),
    // What the owner doesn't see in their mail program, nobody else should read as said to them.
    ...['[hidden]', '[style*="display:none" i]', '[style*="display: none" i]'].map((selector) => ({
      selector,
      format: 'skip',
    })),
  ],
};

/** Line by line: a pattern for the spaces at each end takes time with the square of a run of them. */
const textOfHtml = (html: string): string =>
  convert(capNesting(html), HTML)
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

/** The owner's account as it is set up at this moment, and the way into it. */
export interface OwnMail {
  account: MailAccount;
  /** The name of the server whose word on who sent a mail counts. */
  trust: string;
  connect(signal: AbortSignal): Promise<MailLink>;
}

/**
 * Reads the settings and the password anew: whoever watches runs for days, and the owner may have set up another
 * account since. Throws a sentence for the owner when there is none.
 */
export function ownMail(o?: { wait?: number }): OwnMail {
  const config = readConfig(configPath());
  const account = mailAccount(config);
  if (!account) throw new Error('No mail account is set up. Run quail mail setup.');
  const password = readMailPassword(account);
  return {
    account,
    trust: config.mail.trust,
    connect: (signal) => connectMail(account, password, signal, o),
  };
}
