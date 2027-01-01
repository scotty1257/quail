import { z } from 'zod';
import type { Json } from '../../autonomy/digest';
import { join, type Label, UNLABELLED } from '../../autonomy/label';
import { clockSaid } from '../../autonomy/said';
import type { Config } from '../../config';
import { MailTrouble, mailboxOf, mailSetupMark, type Trouble } from '../../mail/account';
import { mailOut } from '../../mail/data';
import {
  type Answered,
  type Fetched,
  type Had,
  type KeptBack,
  type MailFolders,
  type MailLink,
  nothingHad,
  type OwnMail,
  ownMail,
  saidNo,
  Withheld,
} from '../../mail/imap';
import { type Earlier, isOwners, type Person, receivedRow, sentPeople, sentRow } from '../../mail/parse';
import { dropStateRow, parseEffect, parseInbox, parseSource, putStateRow } from '../../store/assistant';
import { getDb, inTransaction } from '../../store/db';
import { LOOKED_BACK, noteWritten } from '../../store/nudges';
import { countOf } from '../../util/count';
import { within } from '../../util/within';
import type { InboxItem, NewItem, Source, SourceHealth } from '../types';
import { MINUTE_MS } from './looks';

/**
 * The owner's mail (6.2 of docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md): what comes into the Inbox,
 * what they send, and whether they dealt with something elsewhere that quail still wants to tell them about. The server
 * says at once when something changed, and quail only ever reads there.
 */

const DAY_MS = 24 * 60 * MINUTE_MS;

/** How far back the first look goes. What it finds there is no news. */
const FIRST_DAYS = 14;
/** How many mails the first look reads, and one after the server has numbered its mails anew. */
const MOST_AT_FIRST = 1000;
/** Of how many mails in Sent the first look notes whom they went to. */
const MOST_PEOPLE_MAILS = 500;
/** How many are read after quail was away. The older ones are left out, and it says so. */
const MOST_SINCE = 200;
/** How long a server can be out of reach before the page says so: a Mac that wakes up has no network for a moment. */
const QUIETLY_OFFLINE_MS = 10 * MINUTE_MS;
/** How often quail looks whether the owner has set their mail up again, once the server refused the password. */
const SET_UP_CHECK_MS = 30_000;
/**
 * How many looks in a row may fail since the server keeps a mail to itself. It can be a server that has a bad moment, and
 * the mail is lost to quail once it goes on. But it can also stay so, and then it would hold up all that came after it.
 */
const MOST_WITHHELD = 3;
/**
 * How often quail signs in where the server refuses that in words which don't call the password wrong. It may be wrong
 * all the same, and servers lock an account after a few tries. The fourth comes 5 minutes after the third, so what
 * passes soon has passed by then.
 */
const MOST_REFUSED = 4;
/** How many earlier mails of a conversation a mail is compared with. */
const MOST_BEFORE = 20;

const PLACE = z.object({ path: z.string(), validity: z.int(), last: z.int() });
const CURSOR = z.object({
  /** Whose mail it is, so that the numbers of one account are never taken for those of another. */
  of: z.string(),
  inbox: PLACE.optional(),
  sent: PLACE.optional(),
});
type Cursor = z.infer<typeof CURSOR>;

interface Needs {
  /** The mails quail still wants to say something about (IN_PLAY). */
  inPlay(): readonly { external: string; uid: number; validity: number }[];
  /** Addresses and '@domains' of 'unread' in `tones`. */
  neverRead(): readonly string[];
  /** The keeper's clock. */
  now?(): number;
  /** How long quail waits before it asks a server that said nothing. For tests. */
  wait?: number;
}

type Opened = Parameters<Source['open']>[0];

/** What to say once quail no longer signs in, by how the server refused it. */
const REFUSALS: Partial<Record<Trouble, string>> = {
  'password refused': 'Your mail server refuses the password. Make a new app password and run quail mail setup.',
  'IMAP is off':
    'Your mail server says IMAP is off. Turn it on in the settings of your mail account, then run quail mail setup.',
  'turned away':
    'Your mail server keeps turning quail away, so quail stopped trying. Check the password, then run quail mail setup.',
};
const SET_UP_AGAIN = 'your mail was set up again or removed';
const SENT_IS_STUCK =
  "Your mail server doesn't give out the mails in Sent. Quail keeps trying, and goes on reading your Inbox.";

/** What quail remembers of a mailbox from one time it signs in to the next. */
interface Memory {
  /** Which mailbox (mailboxOf). Nothing of this is true of another one. */
  of: string;
  /** Since when quail can't reach the server, over all the times it tried again. */
  downSince?: number;
  /** The mails that were left out, which the page says for a day. */
  leftOut?: { said: string; until: number };
  /** How many looks in a row failed since the server kept a mail to itself. */
  withheld: number;
  /**
   * The server gave out no mail at the last look, or none of one folder. What it keeps back at the next one can be the
   * end of that, so quail waits for it once more.
   */
  wasDown: boolean;
  /** How often the server refused to sign quail in since it last let quail in. */
  refused: number;
  /** What the looks have read since the last one that was written down, by folder. */
  had: Map<string, Had>;
}
const noMemory = (of: string): Memory => ({ of, withheld: 0, wasDown: false, refused: 0, had: new Map() });

export function mailSource(_config: Config, { now = Date.now, ...needs }: Needs): Source {
  let lookNow = () => {};
  let memory = noMemory('');
  /**
   * Set while quail's last word is that something is wrong: how often it has broken off for another reason since. The
   * keeper lets that word stand, whatever quail breaks off for later.
   */
  let trouble: { breaks: number } | undefined;

  async function open(o: Opened): Promise<void> {
    const mark = mailSetupMark();
    const say = (health: SourceHealth) => {
      trouble = health.state === 'ok' ? undefined : { breaks: 0 };
      o.health(health);
    };
    const deny = async (said: string) => {
      memory.refused = 0;
      say({ state: 'denied', said });
      await untilSetUpAgain(mark, needs.wait ?? SET_UP_CHECK_MS, o.signal);
    };
    let own: OwnMail;
    try {
      own = ownMail(needs);
    } catch (e) {
      memory.had.clear(); // They may have removed the account, and with it all that quail has of their mail.
      return deny((e as Error).message);
    }
    const of = mailboxOf(own.account);
    // Without a cursor, quail has forgotten the mailbox since it left something out there, and reads it anew.
    if (memory.of !== of || (memory.leftOut && !o.cursor)) memory = noMemory(of);
    try {
      // One line after the other, so that a wrong password is tried once.
      const link = await own.connect(o.signal);
      memory.refused = 0;
      const watch = await openFolders(link, own, o, { ...needs, now, mark, had: memory.had });
      while (!o.signal.aborted) {
        // Made before the look: one that is asked for during it may be about something that came after it had read.
        const rest = new AbortController();
        lookNow = () => rest.abort();
        const found = await watch.look(memory.withheld >= MOST_WITHHELD, memory.wasDown);
        memory.downSince = undefined;
        memory.withheld = 0;
        memory.wasDown = found.isSentStuck;
        const said = leftOutSaid(found, now());
        if (said) memory.leftOut = { said, until: now() + DAY_MS };
        if (memory.leftOut && memory.leftOut.until <= now()) memory.leftOut = undefined;
        const says = [memory.leftOut?.said, found.isSentStuck && SENT_IS_STUCK].filter(Boolean).join(' ');
        say(says ? { state: 'limited', said: says } : { state: 'ok' });
        await watch.change(AbortSignal.any([o.signal, rest.signal]));
        rest.abort();
      }
    } catch (e) {
      if (e instanceof Withheld) {
        memory.withheld += 1;
        memory.wasDown = e.isDown;
        // Read anew, they show whether the server gives out any.
        for (const { mails } of memory.had.values()) mails.clear();
      }
      if (o.signal.aborted) throw e;
      if (!(e instanceof MailTrouble)) {
        // What was wrong before isn't why it breaks off now, and the owner would never hear of that. Not at the first
        // time: a line can break once more when the network is back, and that is nothing to tell them.
        if (trouble && ++trouble.breaks > 1) say({ state: 'starting' });
        throw e;
      }
      const refusal = REFUSALS[e.trouble];
      if (refusal) memory.refused += 1;
      // Not a second time with the same password: servers lock an account after a few.
      if (refusal && (e.trouble === 'password refused' || memory.refused >= MOST_REFUSED)) return await deny(refusal);
      if (e.trouble === 'IMAP is off') say({ state: 'denied', said: refusal });
      else {
        memory.downSince ??= now();
        const isLong = now() - memory.downSince >= QUIETLY_OFFLINE_MS;
        say({ state: 'offline', ...(isLong && { said: offlineSaid(e, now()) }) });
      }
      throw e;
    } finally {
      lookNow = () => {};
    }
  }
  return { name: 'mail', holds: ['mail'], look: () => lookNow(), open };
}

/** What a look left out: older mails, since there were too many, and those or the texts the server keeps to itself. */
interface LeftOut extends Pick<Found, 'left' | 'withheld' | 'withoutText'> {
  /** The server gives out nothing of Sent. Quail is still where it was there, so nothing of it is lost. */
  isSentStuck: boolean;
}

function leftOutSaid({ left, withheld, withoutText }: LeftOut, now: number): string {
  const sayOf = (some: readonly KeptBack[], say: (which: string, it: string, its: string) => string) => {
    const [first, ...more] = some;
    if (!first) return '';
    if (more.length) return say(countOf(some.length, 'mail'), 'them', 'their');
    return say(first.at === undefined ? '1 mail' : `the mail of ${clockSaid(first.at, now)}`, 'it', 'its');
  };
  return [
    left ? `Quail was away for a while and left out ${countOf(left, 'older mail')}.` : '',
    sayOf(
      withheld,
      (which, it) =>
        `Your mail server doesn't give out ${which}, so quail left ${it} out. Look for ${it} in your mail program.`,
    ),
    sayOf(
      withoutText,
      (which, it, its) =>
        `Quail kept ${which} without ${its} text, since your mail server doesn't give that out. Look for ${it} in your mail program.`,
    ),
  ]
    .filter(Boolean)
    .join(' ');
}

function offlineSaid({ trouble, message }: MailTrouble, now: number): string {
  // These two don't pass by themselves, and say what is wrong.
  if (trouble === 'no encryption' || trouble === 'certificate refused') return message;
  const looked = parseSource(getDb().prepare("SELECT * FROM sources WHERE name = 'mail'").get())?.looked;
  return `Can't reach your mail server.${looked === undefined ? '' : ` Last read at ${clockSaid(looked, now)}.`}`;
}

/** Resolves when quail stops watching, and rejects once the owner has set up their mail again, so it is opened anew. */
async function untilSetUpAgain(mark: string, wait: number, signal: AbortSignal): Promise<void> {
  const never = new Promise<void>(() => {});
  while (!signal.aborted) {
    if (mailSetupMark() !== mark) throw new Error(SET_UP_AGAIN);
    await within(wait, never, signal);
  }
}

/** One of the two folders quail watches, on a line of its own. */
interface Folder {
  link: MailLink;
  path: string;
  validity: number;
  /** The UID that the next mail had when quail opened it. */
  next: number;
  /** Up to where quail has read, in this folder or the one that was for it before, with these numbers or earlier ones. */
  place?: Cursor['inbox'];
}

/** What a look found in a folder. */
interface Found extends Omit<Answered, 'upto'> {
  /** Mails with a higher UID came after quail first looked. */
  oldUpTo: number;
  /** The highest UID quail has now dealt with. */
  last: number;
}
const NOTHING: Found = { mails: [], oldUpTo: 0, last: 0, left: 0, withheld: [], withoutText: [] };
/** Of a folder that the server gives out nothing of. */
const STOPPED: Found = { ...NOTHING, stopped: true };

type Watcher = Needs & Pick<Memory, 'had'> & { now(): number; mark: string };

/** Opens the Inbox on `link`, and signs in for Sent on a line of its own. */
async function openFolders(link: MailLink, own: OwnMail, o: Opened, needs: Watcher): Promise<Watch> {
  const of = mailboxOf(own.account);
  const saved = CURSOR.safeParse(o.cursor).data;
  const cursor: Cursor = saved?.of === of ? saved : { of };
  const openFolder = async (link: MailLink, path: string, place: Folder['place']): Promise<Folder> => ({
    ...{ link, path, place },
    ...(await link.open(path)),
  });
  const connectAgain = () =>
    own.connect(o.signal).catch((e: unknown) => {
      // The server took this password a moment ago, so what it refuses is one more line.
      if (!(e instanceof MailTrouble) || e.trouble !== 'password refused') throw e;
      throw new MailTrouble('unreachable', e.at, 'Nothing was read.');
    });
  const { labels, ...paths } = await link.folders();
  const inbox = await openFolder(link, paths.inbox, cursor.inbox);
  const { sent } = paths;
  const sentLink = sent ? await connectAgain() : undefined;
  const openSent = async () => (sent && sentLink ? openFolder(sentLink, sent, cursor.sent) : undefined);
  return new Watch(o, needs, own, { cursor, isOther: !!saved && saved.of !== of }, labels, inbox, openSent);
}

class Watch {
  private isFirst = true;
  private sent?: Folder;

  constructor(
    private readonly o: Opened,
    private readonly needs: Watcher,
    private readonly own: OwnMail,
    /** Where quail was when it signed in, and whether what it keeps is of another account. */
    private readonly was: { cursor: Cursor; isOther: boolean },
    private readonly labels: MailFolders['labels'],
    private readonly inbox: Folder,
    /** Undefined where the server has no such folder. */
    private readonly openSent: () => Promise<Folder | undefined>,
  ) {}

  /** Resolves when it is time to look again. */
  async change(signal: AbortSignal): Promise<void> {
    await Promise.race([this.inbox, ...(this.sent ? [this.sent] : [])].map(({ link }) => link.change(signal)));
  }

  /**
   * Reads what is new and writes it down. Gives what it left out: of mails that the server keeps to itself only where
   * `takesLess` and the server gives out another in the same look, and gave out some at the look before (`wasDown`).
   * Else such a one ends it. Where the server gives out nothing of Sent, that folder waits and the Inbox doesn't.
   */
  async look(takesLess: boolean, wasDown: boolean): Promise<LeftOut> {
    // Sent first: a mail that answers one of the owner's is known for that only when theirs is there.
    // Where the last look got nothing of it, a mail kept back there no longer holds up the Inbox.
    const { written, sent } = await this.inSent(takesLess || wasDown);
    const received = await this.newIn(this.inbox, IN, takesLess);
    const all = [written, sent, received];
    // One that gives out nothing has a bad moment, and may give all of it later. Else it is a matter of these mails.
    const signs = all.map(({ gives }) => gives);
    const isDown = received.stopped || (signs.includes(false) && !signs.includes(true));
    const isAnyKept = all.some(({ withheld, withoutText }) => withheld.length > 0 || withoutText.length > 0);
    if (received.stopped || (isAnyKept && (isDown || wasDown))) throw new Withheld(isDown);
    const changed = await this.changed();
    inTransaction(() => {
      if (this.o.signal.aborted) return;
      // Whoever removes the account deletes the password first and the mails last, so none is written after that.
      if (mailSetupMark() !== this.needs.mark) throw new Error(SET_UP_AGAIN);
      if (this.isFirst) this.begin();
      // Where Sent waits, the next look reads them again, and they would count twice.
      if (!sent.stopped)
        for (const mail of written.mails) noteWritten(this.recipients(mail), Math.min(mail.at, this.needs.now()));
      // One by one, since each is read in the light of those before it.
      for (const makeRow of this.inOrder(sent, received)) this.o.write([makeRow()]);
      this.o.write(changed, this.cursorAfter(sent, received));
    });
    if (this.sent) this.sent.place = placeAfter(this.sent, sent);
    this.inbox.place = placeAfter(this.inbox, received);
    if (sent.stopped) this.needs.had.delete(nameOf(this.inbox));
    else this.needs.had.clear();
    this.isFirst = false;
    return {
      left: sent.left + received.left,
      withheld: [...sent.withheld, ...received.withheld],
      withoutText: [...sent.withoutText, ...received.withoutText],
      isSentStuck: !!sent.stopped,
    };
  }

  /** What the first look since quail signed in has to put right. */
  private begin(): void {
    if (this.was.isOther) forgetMail();
    putStateRow('mail.labels', JSON.stringify(this.labels), this.needs.now());
  }

  private cursorAfter(sent: Found, received: Found): Json {
    // A Sent folder the server doesn't name today keeps its place, or its mails would be counted a second time.
    const sentPlace = this.sent ? placeAfter(this.sent, sent) : this.was.cursor.sent;
    const inbox = placeAfter(this.inbox, received);
    return { of: this.was.cursor.of, ...(inbox && { inbox }), ...(sentPlace && { sent: sentPlace }) };
  }

  /**
   * What is new in Sent, and at first whom the owner wrote to. Where the server says no to all of that folder, or that
   * it is busy, the folder waits: it can say so of this one alone, and says it of the Inbox too when it means both.
   */
  private async inSent(takesLess: boolean): Promise<{ written: Found; sent: Found }> {
    try {
      this.sent ??= await this.openSent();
      if (!this.sent) return { written: NOTHING, sent: NOTHING };
      const written = this.sent.place ? NOTHING : await this.writtenBefore(this.sent, takesLess);
      return { written, sent: written.stopped ? written : await this.newIn(this.sent, OUT, takesLess) };
    } catch (e) {
      if (!saidNo(e)) throw e;
      return { written: NOTHING, sent: STOPPED };
    }
  }

  /** What earlier looks found out about the mails of a folder. */
  private hadOf(folder: Folder, what = ''): Had {
    const name = nameOf(folder) + what;
    const had = this.needs.had.get(name) ?? nothingHad();
    this.needs.had.set(name, had);
    return had;
  }

  /** The newest mails that were in Sent before quail first looked. Later ones are news, and whoever reads those counts them. */
  private async writtenBefore(folder: Folder, takesLess: boolean): Promise<Found> {
    const { link, next } = folder;
    const had = this.hadOf(folder, ' headers');
    const found = await link.after(0, MOST_PEOPLE_MAILS, { headersOnly: true, takesLess, had });
    return { ...NOTHING, ...found, left: 0, mails: found.mails.filter(({ uid }) => uid < next) };
  }

  private async newIn(folder: Folder, kinds: string, takesLess: boolean): Promise<Found> {
    const { link, path, validity, next, place } = folder;
    const o = { skips: kinds === IN ? this.skips() : undefined, takesLess, had: this.hadOf(folder) };
    if (place?.path === path && place.validity === validity) {
      const { upto, ...found } = await link.after(place.last, MOST_SINCE, o);
      return { ...found, oldUpTo: 0, last: upto };
    }
    const since = place ? newestMail(kinds) : this.needs.now() - FIRST_DAYS * DAY_MS;
    const { upto, ...found } = await link.after(0, MOST_AT_FIRST, { ...o, since });
    const last = Math.max(next - 1, upto);
    // With new numbers, or under a new name, it has read most of them before: one that is there is no second row.
    return place ? { ...found, oldUpTo: 0, last } : { ...found, left: 0, oldUpTo: next - 1, last };
  }

  /** The senders whose mail the owner told quail never to read, as `after` asks for them. */
  private skips(): ((from: readonly string[]) => boolean) | undefined {
    const never = new Set(this.needs.neverRead().map((who) => who.toLowerCase()));
    if (!never.size) return undefined;
    return (from) => from.some((address) => never.has(address) || never.has(address.slice(address.lastIndexOf('@'))));
  }

  /** What makes the rows of these mails, the oldest first. */
  private inOrder(sent: Found, received: Found): (() => NewItem)[] {
    const { trust, account } = this.own;
    const around = (mail: Fetched, { oldUpTo }: Found) => ({
      ...{ now: this.needs.now(), before: earlierIn, isOld: mail.uid <= oldUpTo, trust },
    });
    const { address } = account;
    const { validity } = this.inbox;
    const all = [
      ...sent.mails.map((mail) => ({
        at: mail.at,
        makeRow: () => sentRow(mail, { ...around(mail, sent), address, madeOf: (id) => this.madeOf(id) }),
      })),
      ...received.mails.map((mail) => ({
        at: mail.at,
        makeRow: () => receivedRow(mail, { ...around(mail, received), validity, sentTo }),
      })),
    ];
    return all.sort((a, b) => a.at - b.at).map(({ makeRow }) => makeRow);
  }

  /** Whom the owner sent a mail in Sent, but for themselves. */
  private recipients(mail: Fetched): Person[] {
    const { address: self } = this.own.account;
    if (!isOwners(mail, { address: self, trust: this.own.trust })) return [];
    return sentPeople(mail).filter(({ address }) => address !== self.toLowerCase());
  }

  /**
   * The label of a mail that quail sent for the owner: those of the effect it was, whose key its Message-ID is made of
   * (14.1 of the core spec). One that looks like it and has no effect may have anybody's words in it.
   */
  private madeOf(messageId: string): Label | undefined {
    const [, key, domain] = /^([0-9a-f]{32})@(.+)$/.exec(messageId) ?? [];
    if (!key || domain.toLowerCase() !== this.own.account.address.split('@')[1].toLowerCase()) return undefined;
    const effect = parseEffect(getDb().prepare('SELECT * FROM effects WHERE key GLOB ?').get(`${key}*`));
    return effect ? join(effect.control, effect.content) : UNLABELLED;
  }

  /** What the owner did elsewhere with the mails quail still has something to say about. It asks about no others. */
  private async changed(): Promise<NewItem[]> {
    const mails = this.needs
      .inPlay()
      .filter(({ validity }) => validity === this.inbox.validity)
      .flatMap(({ external, uid }) => {
        const [mail, ...later] = rowsOf(external);
        const seen = later.map(({ rev }) => rev);
        return mail && !seen.includes('gone') ? [{ uid, mail, wasRead: isRead(mail) || seen.includes('read') }] : [];
      });
    const states = await this.inbox.link.state([...new Set(mails.map(({ uid }) => uid))]);
    return mails.flatMap(({ uid, mail, wasRead }) => {
      const state = states.get(uid);
      return state === 'gone' || (state === 'read' && !wasRead) ? [changedRow(mail, state, this.needs.now())] : [];
    });
  }
}

/** The kinds of the rows from each folder. */
const [IN, OUT] = [JSON.stringify(['mail.new', 'mail.old']), JSON.stringify(['mail.sent'])];

/** A folder as its mails are numbered now. */
const nameOf = ({ path, validity }: Folder): string => `${validity} ${path}`;

/** Where quail is in a folder after a look: where it was, when it stopped asking there. */
const placeAfter = ({ path, validity, place }: Folder, { last, stopped }: Found): Folder['place'] =>
  stopped ? place : { path, validity, last };

/** The day before the newest mail quail knows of: servers and mails don't agree on the time to the minute. */
function newestMail(kinds: string): number {
  const row = getDb()
    .prepare(
      `SELECT coalesce((SELECT max(at) FROM inbox WHERE source = 'mail' AND kind IN (SELECT value FROM json_each(?))),
         (SELECT looked FROM sources WHERE name = 'mail'), 0) AS at`,
    )
    .get(kinds);
  return Math.max(0, Number(row?.at) - DAY_MS);
}

/** What quail has of one mail: its row, and then what happened to it. */
const rowsOf = (external: string): InboxItem[] =>
  getDb()
    .prepare("SELECT * FROM inbox WHERE source = 'mail' AND external = ? ORDER BY rev <> '', id")
    .all(external)
    .flatMap((row) => parseInbox(row) ?? []);

const isRead = ({ data }: InboxItem): boolean => (data as { read?: unknown } | undefined)?.read === true;

/** Only the owner can do this, in their mail program. The subject is still that of who wrote the mail. */
const changedRow = ({ external, thread, title, label }: InboxItem, rev: 'read' | 'gone', at: number): NewItem => ({
  ...{ source: 'mail', external, rev, kind: `mail.${rev}`, at, who: 'owner', thread, title, label },
});

/** The newest mails quail has of a conversation, the oldest of them first. */
const earlierIn = (thread: string): Earlier[] =>
  getDb()
    .prepare("SELECT * FROM inbox WHERE source = 'mail' AND thread = ? AND body IS NOT NULL ORDER BY id DESC LIMIT ?")
    .all(thread, MOST_BEFORE)
    .flatMap((row) => parseInbox(row) ?? [])
    .map(({ title, body = '', label }) => ({ title, body, writers: label.writers }))
    .reverse();

/** Whom the owner sent the mail with this Message-ID, or nobody when quail doesn't know of one that is surely theirs. */
function sentTo(messageId: string): readonly string[] {
  const { data, who } = rowsOf(`out:${messageId}`)[0] ?? {};
  const mail = who === 'owner' ? mailOut.safeParse(data).data : undefined;
  return mail ? [...mail.to, ...mail.cc] : [];
}

/**
 * Deletes all that quail keeps of the owner's mail: the mails, whom they write to, their folders, up to where it has
 * read, and that it looked back in them. The row in `sources` stays, since a source that is open writes into it.
 */
export function forgetMail(): void {
  inTransaction(() => {
    getDb().exec(`DELETE FROM inbox WHERE source = 'mail'; DELETE FROM correspondents;
      UPDATE sources SET cursor = NULL, looked = NULL, said = NULL, state = 'starting' WHERE name = 'mail'`);
    dropStateRow('mail.labels');
    dropStateRow(LOOKED_BACK);
  });
}
