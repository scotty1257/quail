import { createServer, type Server, type Socket } from 'node:net';
import type { MailAccount } from '../../src/mail/account';

/*
 * Both ends of a mail provider on localhost: IMAP with IDLE, and SMTP. What a test sees of it is the mailbox: what came
 * in, what was sent, and every command quail gave. It has no TLS and offers none, so what quail does about that is seen
 * here too.
 */

/** A mail as a test writes it. */
export interface FakeMail {
  from: string;
  to?: string;
  subject: string;
  text?: string;
  html?: string;
  at?: Date;
  headers?: readonly [string, string][];
  /** One without a name says nothing of itself: neither that, nor that it is attached. One with a name says so. */
  files?: readonly { name?: string; type: string; bytes: Buffer; use?: 'inline' }[];
  /**
   * Makes it the report of a mail that came back: its message/delivery-status part, and the headers of that mail, or all
   * of it where `isWhole`.
   */
  report?: { status: string; returned: string; isWhole?: boolean };
}

interface Part {
  type: string;
  name?: string;
  bytes: Buffer;
  use?: string;
}

interface Kept {
  uid: number;
  at: Date;
  flags: Set<string>;
  headers: [string, string][];
  parts: Part[];
  /** Gmail's labels. The same set in every folder that shows this mail, which is how one is told from another. */
  labels: Set<string>;
  /** What the parts are wrapped in, when there is more than one. */
  wrapped: string;
  /** What was saved with APPEND, byte for byte. */
  raw?: Buffer;
}

const CRLF = '\r\n';
const quoted = (s?: string) => (s === undefined ? 'NIL' : `"${s.replace(/[\\"]/g, '\\$&')}"`);
const literal = (b: Buffer) => Buffer.concat([Buffer.from(`{${b.length}}${CRLF}`), b]);

const headerOf = (k: Kept, name: string) => k.headers.find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];

const headerText = (k: Kept) => k.headers.map(([n, v]) => `${n}: ${v}${CRLF}`).join('') + CRLF;

/** Parts go as base64, as a real mail's do, so whoever reads one has to decode it. An empty one has not even a line. */
const encoded = (p: Part) =>
  Buffer.from(p.bytes.length ? p.bytes.toString('base64').replace(/.{76}/g, `$&${CRLF}`) + CRLF : '');

const partHead = (p: Part) =>
  [
    `Content-Type: ${p.type}${p.type.startsWith('text/') ? '; charset=utf-8' : ''}${p.name ? `; name=${quoted(p.name)}` : ''}`,
    'Content-Transfer-Encoding: base64',
    '',
  ].join(CRLF);

/** What a server adds of a mail in a mail: its envelope, its one part, and its lines. */
const INNER = ` (${Array(10).fill('NIL').join(' ')}) ("text" "plain" NIL NIL NIL "7bit" 5 1) 3`;

const structure = (p: Part) => {
  const [type, sub] = p.type.split('/');
  const params = [...(type === 'text' ? ['"charset" "utf-8"'] : []), ...(p.name ? [`"name" ${quoted(p.name)}`] : [])];
  const body = encoded(p);
  const lines = type === 'text' ? ` ${body.toString().split(CRLF).length - 1}` : '';
  const inner = p.type === 'message/rfc822' ? INNER : lines;
  const named = p.name ? `("filename" ${quoted(p.name)})` : 'NIL';
  const more = p.name === undefined ? '' : ` NIL ("${p.use ?? 'attachment'}" ${named}) NIL NIL`;
  return `("${type}" "${sub}" ${params.length ? `(${params.join(' ')})` : 'NIL'} NIL NIL "base64" ${body.length}${inner}${more})`;
};

const address = (text?: string) => {
  const m = /^(?:"?(.*?)"?\s*<)?([^<>@\s]+)@([^<>\s]+?)>?$/.exec(text?.trim() ?? '');
  return m ? `((${quoted(m[1] || undefined)} NIL ${quoted(m[2])} ${quoted(m[3])}))` : 'NIL';
};

const partsOf = (mail: FakeMail): Part[] => {
  const text = mail.text !== undefined || mail.html === undefined;
  return [
    ...(text ? [{ type: 'text/plain', bytes: Buffer.from(mail.text ?? '') }] : []),
    ...(mail.html !== undefined ? [{ type: 'text/html', bytes: Buffer.from(mail.html) }] : []),
    ...(mail.report
      ? [
          { type: 'message/delivery-status', bytes: Buffer.from(mail.report.status) },
          {
            type: mail.report.isWhole ? 'message/rfc822' : 'text/rfc822-headers',
            bytes: Buffer.from(mail.report.returned),
          },
        ]
      : []),
    ...(mail.files ?? []),
  ];
};

/** One folder. */
export class FakeBox {
  uidValidity = 1;
  uidNext = 1;
  mails: Kept[] = [];
  /** What each open connection is told: nothing for "look again", or a line such as "2 EXPUNGE". */
  readonly watchers = new Set<(line?: string) => void>();
  readonly path: string;
  readonly use?: string;

  constructor(path: string, use?: string) {
    this.path = path;
    this.use = use;
  }

  /** A mail comes in. Gives its UID. */
  add(mail: FakeMail): number {
    const at = mail.at ?? new Date();
    const own: [string, string][] = [
      ['From', mail.from],
      ['To', mail.to ?? 'me@example.com'],
      ['Subject', mail.subject],
      ['Date', at.toUTCString()],
      ['Message-ID', `<${this.uidNext}.${this.path.replace(/\W/g, '')}@fake.example>`],
    ];
    const given = new Set(mail.headers?.map(([n]) => n.toLowerCase()));
    return this.keep({
      at,
      flags: new Set(),
      headers: [...(mail.headers ?? []), ...own.filter(([n]) => !given.has(n.toLowerCase()))],
      parts: partsOf(mail),
      labels: new Set(),
      wrapped: mail.report ? 'multipart/report; report-type=delivery-status' : 'multipart/mixed',
    });
  }

  /** Saves what APPEND gave, byte for byte. */
  save(raw: Buffer, flags: readonly string[]): number {
    const text = raw.toString();
    const at = text.indexOf(CRLF + CRLF);
    const headers = text
      .slice(0, at)
      .replace(/\r\n[ \t]+/g, ' ')
      .split(CRLF)
      .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()] as [string, string]);
    const parts = [{ type: 'text/plain', bytes: Buffer.from(text.slice(at + 4)) }];
    return this.keep({ at: new Date(), flags: new Set(flags), headers, parts, labels: new Set(), wrapped: '', raw });
  }

  /** Puts a mail that is somewhere in here too, unless it is here already (Gmail shows one mail in several folders). */
  show(mail: Omit<Kept, 'uid'>): void {
    if (!this.mails.some((k) => k.labels === mail.labels)) this.keep(mail);
  }

  /** The owner reads it on their phone. */
  read(uid: number): void {
    const n = this.mails.findIndex((k) => k.uid === uid);
    this.mails[n].flags.add('\\Seen');
    for (const tell of this.watchers) tell(`${n + 1} FETCH (UID ${uid} FLAGS (${[...this.mails[n].flags].join(' ')}))`);
  }

  /** The owner archives or deletes it on their phone. */
  take(uid: number): void {
    const n = this.mails.findIndex((k) => k.uid === uid);
    this.mails.splice(n, 1);
    for (const tell of this.watchers) tell(`${n + 1} EXPUNGE`);
  }

  /** The Message-IDs in here, without the angle brackets. */
  ids(): string[] {
    return this.mails.map((k) => (headerOf(k, 'Message-ID') ?? '').replace(/^<|>$/g, ''));
  }

  private keep(mail: Omit<Kept, 'uid'>): number {
    const uid = this.uidNext++;
    this.mails.push({ ...mail, uid });
    for (const tell of this.watchers) tell();
    return uid;
  }
}

/** One owner's mail: the folders, what may sign in, and how the server behaves. */
export class FakeMailbox {
  user = 'me@example.com';
  /** Other names that IMAP takes for the same owner. */
  readonly aliases: string[] = [];
  password = 'app-password';
  /** What SMTP wants instead of these two, where that differs. */
  toSend: { user?: string; password?: string } = {};
  boxes = [
    new FakeBox('INBOX'),
    new FakeBox('Sent', '\\Sent'),
    new FakeBox('Drafts', '\\Drafts'),
    new FakeBox('Archive', '\\Archive'),
    new FakeBox('Trash', '\\Trash'),
  ];
  capabilities = ['IMAP4rev1', 'IDLE', 'UIDPLUS', 'MOVE', 'SPECIAL-USE'];
  /** What each folder but the Inbox starts with, and what parts a folder from the one it is in: some servers have `INBOX.`. */
  namespace = { prefix: '', delimiter: '/' };
  /** What SMTP says it can, in its answer to EHLO. */
  extensions = ['PIPELINING', '8BITMIME', 'AUTH PLAIN'];
  /** What IMAP answers to a password it doesn't take. */
  noEntry = '[AUTHENTICATIONFAILED] Invalid credentials';
  /** The same for SMTP. */
  noSending = '535 5.7.8 Username and Password not accepted';
  /** What SMTP took, whole. */
  readonly sent: { from: string; to: string[]; raw: string }[] = [];
  /** Recipients SMTP refuses with 550. */
  readonly refuses = new Set<string>();
  /** The line drops at DATA, before the text. */
  dropAtData = false;
  /** SMTP takes the text and the line then drops, without an answer. */
  dropAfterData = false;
  /** What SMTP answers to the text instead of taking it, such as `554 5.7.1 Looks like spam`; '' for no answer at all. */
  toText?: string;
  /** An IMAP command that is answered with NO, such as `MOVE`. */
  refusesCommand?: string;
  /** An IMAP command at which the line drops, without an answer. */
  dropAtCommand?: string;
  /** An IMAP command that gets no answer at all. */
  silentAtCommand?: string;
  /** How many mails it handles in one command, such as `{ SEARCH: 3 }`: the newest, and it says so (RFC 9738). */
  atMost: Partial<Record<string, number>> = {};
  /** What IMAP says to a search in place of what it found, such as `SEARCH x1`; '' for an OK alone. */
  toSearch?: string;
  /** Whether a FETCH that asks for `items` says nothing of a mail that is there. */
  leavesOut: (uid: number, items: string) => boolean = () => false;
  /** Whether it says NO to a whole FETCH because of this mail, one of those that were asked for. */
  refusesFor: (uid: number, items: string) => boolean = () => false;
  /** What it says then, and that it is no NO but a BAD where it is one. */
  refusal: readonly [said: string, how?: 'BAD'] = ['[SERVERBUG] Internal error occurred'];
  /** What else it says while it answers a FETCH, behind the mails, such as `2 FETCH (UID 2 FLAGS ())`. */
  saysToo: (items: string) => string[] = () => [];
  /** Every IMAP command, to check that nothing was marked, moved or removed. */
  readonly asked: string[] = [];
  /** An SMTP command that gets no answer at all, such as `RCPT`. */
  silentAtSmtp?: string;
  /** Every SMTP command. */
  readonly askedToSend: string[] = [];

  box(path: string): FakeBox | undefined {
    return this.boxes.find((b) => b.path.toLowerCase() === path.toLowerCase());
  }

  /** Behaves as Gmail does: a mail is in All Mail and shows in a folder for each of its labels, and Sent fills itself. */
  asGmail(...labels: string[]): this {
    this.capabilities = [...this.capabilities, 'X-GM-EXT-1'];
    this.boxes = [
      new FakeBox('INBOX'),
      new FakeBox('[Gmail]/All Mail', '\\All'),
      new FakeBox('[Gmail]/Sent Mail', '\\Sent'),
      new FakeBox('[Gmail]/Drafts', '\\Drafts'),
      new FakeBox('[Gmail]/Trash', '\\Trash'),
      ...labels.map((label) => new FakeBox(label)),
    ];
    return this;
  }

  /** A mail comes into the Inbox, and with Gmail into All Mail. Gives its Message-ID without the angle brackets. */
  arrives(mail: FakeMail): string {
    const inbox = this.boxes[0];
    inbox.add(mail);
    this.boxes.find((b) => b.use === '\\All')?.show(inbox.mails[inbox.mails.length - 1]);
    return inbox.ids()[inbox.mails.length - 1];
  }

  /** SMTP took a mail. */
  took(mail: { from: string; to: string[]; raw: string }): void {
    this.sent.push(mail);
    if (this.isGmail()) this.boxes.find((b) => b.use === '\\Sent')?.save(Buffer.from(mail.raw), ['\\Seen']);
  }

  isGmail(): boolean {
    return this.capabilities.includes('X-GM-EXT-1');
  }
}

/** "a (b c) "d e" {3}..." as words and lists. */
type Token = string | Token[];

function tokens(text: string): Token[] {
  let i = 0;
  const inQuotes = () => {
    let s = '';
    for (i++; i < text.length && text[i] !== '"'; i++) {
      if (text[i] === '\\') i++;
      s += text[i];
    }
    i++;
    return s;
  };
  // BODY.PEEK[HEADER.FIELDS (A B)] is one word.
  const word = () => {
    let depth = 0;
    let s = '';
    for (; i < text.length && (depth || !' ()'.includes(text[i])); i++) {
      if (text[i] === '[') depth++;
      if (text[i] === ']') depth--;
      s += text[i];
    }
    return s;
  };
  const list = (): Token[] => {
    const out: Token[] = [];
    while (i < text.length) {
      const c = text[i];
      if (c === ' ') i++;
      else if (c === ')') {
        i++;
        return out;
      } else if (c === '(') {
        i++;
        out.push(list());
      } else out.push(c === '"' ? inQuotes() : word());
    }
    return out;
  };
  return list();
}

const inSet = (set: string, n: number, max: number) =>
  set.split(',').some((r) => {
    const [a, b = a] = r.split(':').map((x) => (x === '*' ? max : Number(x)));
    return n >= Math.min(a, b) && n <= Math.max(a, b);
  });

/** The IMAP side of one connection: bytes in, bytes out. */
class ImapTalk {
  private held = Buffer.alloc(0);
  private command = '';
  private box?: FakeBox;
  private known = 0;
  private idle?: string;
  private on = false;
  private readOnly = false;
  /** What changed while no command allowed it to be said. */
  private late: string[] = [];
  private readonly watch = (line?: string) => {
    if (line) this.late.push(line);
    if (this.idle) this.news();
  };
  private readonly m: FakeMailbox;
  private readonly say: (b: Buffer | string) => void;
  private readonly hangUp: () => void;

  constructor(m: FakeMailbox, say: (b: Buffer | string) => void, hangUp: () => void) {
    this.m = m;
    this.say = say;
    this.hangUp = hangUp;
  }

  start(): void {
    this.say(`* OK [CAPABILITY ${this.m.capabilities.join(' ')}] fake ready${CRLF}`);
  }

  end(): void {
    this.box?.watchers.delete(this.watch);
  }

  feed(bytes: Buffer): void {
    this.held = Buffer.concat([this.held, bytes]);
    for (;;) {
      const wants = /\{(\d+)(\+?)\}$/.exec(this.command);
      if (wants) {
        if (this.held.length < Number(wants[1])) return;
        this.command += `\0${this.held.subarray(0, Number(wants[1])).toString('latin1')}\0`;
        this.held = this.held.subarray(Number(wants[1]));
      }
      const at = this.held.indexOf(CRLF);
      if (at < 0) return;
      this.command += this.held.subarray(0, at).toString('latin1');
      this.held = this.held.subarray(at + 2);
      const more = /\{(\d+)(\+?)\}$/.exec(this.command);
      if (more) {
        if (!more[2]) this.say(`+ go on${CRLF}`);
        continue;
      }
      const line = this.command;
      this.command = '';
      this.run(line);
    }
  }

  private news(): void {
    for (const line of this.late.splice(0)) {
      if (line.endsWith('EXPUNGE')) this.known--;
      this.say(`* ${line}${CRLF}`);
    }
    if (this.box && this.box.mails.length !== this.known) {
      this.known = this.box.mails.length;
      this.say(`* ${this.known} EXISTS${CRLF}`);
    }
  }

  private run(line: string) {
    if (this.idle) {
      if (/^done$/i.test(line)) {
        const tag = this.idle;
        this.idle = undefined;
        this.say(`${tag} OK idle ended${CRLF}`);
      }
      return;
    }
    // A literal comes in as `{n}\0…\0`; as a quoted word the rest reads it like any other.
    const plain = line.replace(/\{\d+\+?\}\0([^\0]*)\0/g, (_, t) => (/[\r\n]/.test(t) ? '"\u0001"' : quoted(t)));
    const [tag, name, ...rest] = tokens(plain) as string[];
    const uid = name?.toUpperCase() === 'UID';
    const what = (uid ? String(rest.shift()) : (name ?? '')).toUpperCase();
    this.m.asked.push(`${uid ? 'UID ' : ''}${what} ${rest.flat(3).join(' ')}`.trim().replace(this.m.password, '***'));
    const ok = (t = 'done') => this.say(`${tag} OK ${t}${CRLF}`);
    const no = (t: string, how = 'NO') => this.say(`${tag} ${how} ${t}${CRLF}`);
    if (what === this.m.silentAtCommand) return;
    if (what === this.m.dropAtCommand) return this.hangUp();
    if (what === this.m.refusesCommand) return no('not today');
    if (this.beforeSignIn(what, rest, ok, no)) return;
    if (!this.on) return no('sign in first');
    if (this.onFolders(what, rest, line, ok, no)) return;
    const box = this.box;
    if (!box) return no('open a mailbox first');
    if (what === 'IDLE') {
      if (!this.m.capabilities.includes('IDLE')) return void this.say(`${tag} BAD unknown command${CRLF}`);
      this.idle = tag;
      this.say(`+ idling${CRLF}`);
      return this.news();
    }
    if (this.onMails(box, what, rest, uid, ok, no)) return;
    this.say(`${tag} BAD unknown command${CRLF}`);
  }

  /** The commands that need nobody signed in. True when it was one. */
  private beforeSignIn(what: string, rest: string[], ok: (t?: string) => void, no: (t: string) => void): boolean {
    const enter = (user: string, pass: string) => {
      if (![this.m.user, ...this.m.aliases].includes(user) || pass !== this.m.password) return no(this.m.noEntry);
      this.on = true;
      ok('signed in');
    };
    if (what === 'CAPABILITY') this.say(`* CAPABILITY ${this.m.capabilities.join(' ')}${CRLF}`);
    else if (what === 'NOOP' || what === 'CHECK') this.news();
    else if (what === 'ID') this.say(`* ID NIL${CRLF}`);
    else if (what === 'LOGOUT') this.say(`* BYE see you${CRLF}`);
    else if (what === 'LOGIN') {
      enter(rest[0], rest[1]);
      return true;
    } else return false;
    ok();
    if (what === 'LOGOUT') this.hangUp();
    return true;
  }

  /** The commands about folders. True when it was one. */
  private onFolders(
    what: string,
    rest: string[],
    line: string,
    ok: (t?: string) => void,
    no: (t: string) => void,
  ): boolean {
    if (what === 'NAMESPACE') {
      const { prefix, delimiter } = this.m.namespace;
      this.say(`* NAMESPACE ((${quoted(prefix)} ${quoted(delimiter)})) NIL NIL${CRLF}`);
      ok();
    } else if (what === 'LIST' || what === 'LSUB') {
      const pattern = String(rest[rest.length - 1]);
      const between = quoted(this.m.namespace.delimiter);
      if (!pattern) this.say(`* ${what} (\\Noselect) ${between} ""${CRLF}`);
      for (const b of this.m.boxes)
        if (/[*%]/.test(pattern) || b.path === pattern)
          this.say(`* ${what} (\\HasNoChildren${b.use ? ` ${b.use}` : ''}) ${between} ${quoted(b.path)}${CRLF}`);
      ok();
    } else if (what === 'SELECT' || what === 'EXAMINE') this.open(rest[0], what === 'EXAMINE', ok, no);
    else if (what === 'STATUS') {
      const b = this.m.box(rest[0]);
      if (!b) no('no such mailbox');
      else {
        const counts = `MESSAGES ${b.mails.length} UIDNEXT ${b.uidNext} UIDVALIDITY ${b.uidValidity}`;
        this.say(`* STATUS ${quoted(b.path)} (${counts})${CRLF}`);
        ok();
      }
    } else if (what === 'APPEND') {
      const b = this.m.box(rest[0]);
      if (!b) no('[TRYCREATE] no such mailbox');
      else {
        const u = b.save(Buffer.from(/\0([^\0]*)\0/.exec(line)?.[1] ?? '', 'latin1'), [rest[1]].flat());
        ok(`[APPENDUID ${b.uidValidity} ${u}] kept`);
      }
    } else return false;
    return true;
  }

  private open(path: string, toRead: boolean, ok: (t?: string) => void, no: (t: string) => void) {
    this.box?.watchers.delete(this.watch);
    this.box = this.m.box(path);
    if (!this.box) return no('[NONEXISTENT] no such mailbox');
    this.box.watchers.add(this.watch);
    this.known = this.box.mails.length;
    this.late = [];
    this.readOnly = toRead;
    const flags = '(\\Seen \\Answered \\Draft \\Deleted)';
    for (const l of [
      `FLAGS ${flags}`,
      `OK [PERMANENTFLAGS ${flags}] ok`,
      `${this.known} EXISTS`,
      '0 RECENT',
      `OK [UIDVALIDITY ${this.box.uidValidity}] ok`,
      `OK [UIDNEXT ${this.box.uidNext}] ok`,
    ])
      this.say(`* ${l}${CRLF}`);
    ok(toRead ? '[READ-ONLY] opened' : '[READ-WRITE] opened');
  }

  /** The commands about the mails of the open folder. True when it was one. */
  private onMails(
    box: FakeBox,
    what: string,
    rest: string[],
    uid: boolean,
    ok: (t?: string) => void,
    no: (t: string, how?: string) => void,
  ): boolean {
    const numbered = box.mails.map((k, i) => ({ k, n: i + 1 }));
    let end: string | undefined;
    const newest = (all: typeof numbered) => {
      const most = this.m.atMost[what] ?? all.length;
      if (all.length > most) end = `[MESSAGELIMIT ${most} ${all[all.length - most].k.uid}] did a part`;
      return all.slice(all.length - Math.min(most, all.length));
    };
    const picked = (set: string) =>
      newest(
        numbered.filter(({ k, n }) =>
          inSet(set, uid ? k.uid : n, uid ? (box.mails.at(-1)?.uid ?? 0) : box.mails.length),
        ),
      );
    if (what === 'FETCH') {
      const items = [rest[1]].flat(3).join(' ');
      const asked = picked(rest[0]);
      if (asked.some(({ k }) => this.m.refusesFor(k.uid, items))) no(...this.m.refusal);
      else {
        for (const { k, n } of asked) if (!this.m.leavesOut(k.uid, items)) this.fetch(k, n, rest[1] as Token, uid);
        for (const line of this.m.saysToo(items)) this.say(`* ${line}${CRLF}`);
        ok(end);
      }
    } else if (what === 'SEARCH') {
      const found = newest(numbered).filter(({ k }) => this.meets(k, rest));
      const line = this.m.toSearch ?? `SEARCH${found.map(({ k, n }) => ` ${uid ? k.uid : n}`).join('')}`;
      if (line) this.say(`* ${line}${CRLF}`);
      ok(end);
    } else if (what === 'CLOSE' || what === 'UNSELECT') {
      box.watchers.delete(this.watch);
      this.box = undefined;
      ok();
    } else if (!['STORE', 'EXPUNGE', 'MOVE', 'COPY'].includes(what)) return false;
    else if (this.readOnly) no('[READ-ONLY] opened to read');
    else if (what === 'STORE') {
      const labels = /LABELS/i.test(rest[1]);
      for (const { k } of picked(rest[0]))
        for (const f of [rest[2]].flat()) (labels ? k.labels : k.flags)[rest[1].startsWith('-') ? 'delete' : 'add'](f);
      ok(end);
    } else if (what === 'EXPUNGE') {
      const among = rest[0] ? picked(rest[0]) : numbered;
      this.remove(
        box,
        among.map(({ k }) => k).filter((k) => k.flags.has('\\Deleted')),
      );
      ok();
    } else {
      const to = this.m.box(rest[1]);
      if (!to) no('[TRYCREATE] no such mailbox');
      else {
        const all = picked(rest[0]).map(({ k }) => k);
        for (const k of all) to.show(k);
        if (what === 'MOVE') this.remove(box, all);
        ok(end);
      }
    }
    return true;
  }

  private remove(box: FakeBox, mails: readonly Kept[]): void {
    for (const k of mails) {
      this.say(`* ${box.mails.indexOf(k) + 1} EXPUNGE${CRLF}`);
      box.mails.splice(box.mails.indexOf(k), 1);
    }
    this.known = box.mails.length;
  }

  private meets(k: Kept, rest: Token[]): boolean {
    const words = rest.flat(3).map(String);
    const at = (name: string) => words.findIndex((w) => w.toUpperCase() === name);
    const i = at('HEADER');
    // By the words alone, as a server with an index does: it also finds what only contains them.
    const bare = (text = '') => text.replace(/[<>]/g, '');
    if (i >= 0 && !bare(headerOf(k, words[i + 1])).includes(bare(words[i + 2]))) return false;
    const s = at('SINCE');
    if (s >= 0 && k.at.getTime() < Date.parse(`${words[s + 1]} UTC`)) return false;
    const u = at('UID');
    return u < 0 || inSet(words[u + 1], k.uid, this.box?.mails.at(-1)?.uid ?? 0);
  }

  private fetch(k: Kept, n: number, wanted: Token, uid: boolean): void {
    const items = (Array.isArray(wanted) ? wanted : [wanted]).map(String);
    if (uid && !items.some((i) => i.toUpperCase() === 'UID')) items.unshift('UID');
    const out: Buffer[] = [];
    for (const item of items) {
      const got = this.item(k, item);
      if (!got) continue;
      out.push(
        Buffer.from(`${out.length ? ' ' : ''}${got[0]} `),
        Buffer.isBuffer(got[1]) ? got[1] : Buffer.from(got[1]),
      );
    }
    this.say(Buffer.concat([Buffer.from(`* ${n} FETCH (`), ...out, Buffer.from(`)${CRLF}`)]));
  }

  /** One thing a FETCH asked for: its name in the answer, and its value. */
  private item(k: Kept, item: string): [string, Buffer | string] | undefined {
    const up = item.toUpperCase();
    const many = k.parts.length > 1;
    if (up === 'UID') return [up, String(k.uid)];
    if (up === 'FLAGS') return [up, `(${[...k.flags].join(' ')})`];
    if (up === 'X-GM-LABELS') return [up, `(${[...k.labels].map(quoted).join(' ')})`];
    if (up === 'INTERNALDATE') {
      const [day, at] = [String(k.at.getUTCDate()).padStart(2, ' '), k.at.toUTCString()];
      return [up, `"${day}-${at.slice(8, 11)}-${k.at.getUTCFullYear()} ${k.at.toISOString().slice(11, 19)} +0000"`];
    }
    if (up === 'RFC822.SIZE') return [up, String(wholeOf(k).length)];
    if (up === 'ENVELOPE') {
      const [from, of] = [headerOf(k, 'From'), (name: string) => headerOf(k, name)];
      const people = [from, of('Sender') ?? from, of('Reply-To') ?? from, of('To'), of('Cc'), of('Bcc')].map(address);
      const words = [of('Date'), of('Subject')].map(quoted);
      return [up, `(${[...words, ...people, quoted(of('In-Reply-To')), quoted(of('Message-ID'))].join(' ')})`];
    }
    if (up === 'BODYSTRUCTURE') {
      const kind = k.wrapped.split(/[/;]/)[1];
      const wrap = `"${kind}" ("boundary" "b1") NIL NIL`;
      return [up, many ? `(${k.parts.map(structure).join('')} ${wrap})` : structure(k.parts[0])];
    }
    const body = /^BODY(?:\.PEEK)?\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/i.exec(item);
    if (!body) return undefined;
    if (!/^BODY\.PEEK/i.test(item)) k.flags.add('\\Seen');
    const [, section, from, length] = body;
    const got = sectionOf(k, section);
    if (from === undefined) return [`BODY[${section}]`, literal(got)];
    return [`BODY[${section}]<${from}>`, literal(got.subarray(Number(from), Number(from) + Number(length)))];
  }
}

const headOf = (k: Kept): Buffer => {
  if (k.raw) return k.raw.subarray(0, k.raw.indexOf(CRLF + CRLF) + 4);
  const wrap = `MIME-Version: 1.0${CRLF}Content-Type: ${k.wrapped}; boundary=b1${CRLF}`;
  return Buffer.from(headerText(k).slice(0, -2) + (k.parts.length > 1 ? wrap : partHead(k.parts[0])) + CRLF);
};

const bodyOf = (k: Kept): Buffer => {
  if (k.raw) return k.raw.subarray(k.raw.indexOf(CRLF + CRLF) + 4);
  if (k.parts.length === 1) return encoded(k.parts[0]);
  const parts = k.parts.flatMap((p) => [Buffer.from(`--b1${CRLF}${partHead(p)}${CRLF}`), encoded(p)]);
  return Buffer.concat([...parts, Buffer.from(`--b1--${CRLF}`)]);
};

const wholeOf = (k: Kept): Buffer => Buffer.concat([headOf(k), bodyOf(k)]);

/** The bytes a `BODY[…]` names. */
function sectionOf(k: Kept, section: string): Buffer {
  const fields = /^HEADER\.FIELDS \((.*)\)$/i.exec(section);
  if (fields) {
    const asked = fields[1].replaceAll('"', '').toLowerCase().split(' ');
    const lines = headOf(k)
      .toString('latin1')
      .split(/\r\n(?![ \t])/); // One that is folded is one.
    const given = lines.filter((line) => asked.includes(line.slice(0, line.indexOf(':')).toLowerCase()));
    return Buffer.from([...given, '', ''].join(CRLF), 'latin1');
  }
  if (/^HEADER$/i.test(section)) return headOf(k);
  const part = /^(\d+)(\.MIME)?$/i.exec(section);
  const p = part && k.parts[Number(part[1]) - 1];
  if (p) return part[2] ? Buffer.from(partHead(p) + CRLF) : k.raw ? bodyOf(k) : encoded(p);
  return section === '' ? wholeOf(k) : bodyOf(k);
}

/** The SMTP side of one connection: bytes in, bytes out. */
class SmtpTalk {
  private held = '';
  private from = '';
  private to: string[] = [];
  private data = false;
  private on = false;
  private readonly m: FakeMailbox;
  private readonly say: (s: string) => void;
  private readonly hangUp: () => void;

  constructor(m: FakeMailbox, say: (s: string) => void, hangUp: () => void) {
    this.m = m;
    this.say = say;
    this.hangUp = hangUp;
  }

  start(): void {
    this.say(`220 fake ESMTP${CRLF}`);
  }

  feed(bytes: Buffer): void {
    this.held += bytes.toString('latin1');
    for (;;) {
      const end = this.data ? `${CRLF}.${CRLF}` : CRLF;
      const at = this.held.indexOf(end);
      if (at < 0) return;
      const text = this.held.slice(0, at);
      this.held = this.held.slice(at + end.length);
      if (this.data) this.take(text);
      else this.run(text);
    }
  }

  private take(text: string) {
    this.data = false;
    // The line break before the last dot is the mail's own.
    const raw = Buffer.from(text.replace(/^\.\./gm, '.') + CRLF, 'latin1').toString();
    const to = this.to;
    this.to = [];
    if (this.m.toText) return this.say(this.m.toText + CRLF);
    this.m.took({ from: this.from, to, raw });
    if (this.m.toText === '') return;
    if (this.m.dropAfterData) return this.hangUp();
    this.say(`250 2.0.0 taken${CRLF}`);
  }

  private run(line: string) {
    const what = line.slice(0, 4).toUpperCase();
    this.m.askedToSend.push(what === 'AUTH' ? 'AUTH ***' : line);
    if (what === this.m.silentAtSmtp) return;
    const say = (s: string) => this.say(s + CRLF);
    const who = () => /<([^>]*)>/.exec(line)?.[1] ?? '';
    if (what === 'EHLO')
      return say(
        ['fake', ...this.m.extensions].map((e, i, all) => `250${i < all.length - 1 ? '-' : ' '}${e}`).join(CRLF),
      );
    if (what === 'HELO') return say('250 fake');
    if (what === 'AUTH') {
      const [, u, p] = Buffer.from(line.split(' ')[2] ?? '', 'base64')
        .toString()
        .split('\0');
      this.on = u === (this.m.toSend.user ?? this.m.user) && p === (this.m.toSend.password ?? this.m.password);
      return say(this.on ? '235 2.7.0 signed in' : this.m.noSending);
    }
    if (what === 'QUIT') {
      say('221 bye');
      return this.hangUp();
    }
    if (what === 'NOOP') return say('250 ok');
    if (what === 'RSET') {
      this.to = [];
      return say('250 ok');
    }
    if (!['MAIL', 'RCPT', 'DATA'].includes(what)) return say('502 not known');
    if (!this.on) return say('530 5.7.0 Sign in first');
    if (what === 'MAIL') {
      this.from = who();
      this.to = [];
      return say('250 ok');
    }
    if (what === 'RCPT') {
      if (this.m.refuses.has(who())) return say('550 5.1.1 No such user');
      this.to.push(who());
      return say('250 ok');
    }
    if (this.m.dropAtData) return this.hangUp();
    if (!this.to.length) return say('503 no recipients');
    this.data = true;
    say('354 go on');
  }
}

interface Talk {
  start(): void;
  feed(bytes: Buffer): void;
  end?(): void;
}

const listening = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)),
  );

/**
 * A mail provider on localhost, with one owner. `account` is what quail would have saved for it, `cut` drops every
 * connection as a network that goes away does, and `close` ends it.
 */
export async function startMailServer(): Promise<{
  box: FakeMailbox;
  account: MailAccount;
  password: string;
  cut(): void;
  close(): Promise<void>;
}> {
  const box = new FakeMailbox();
  const open = new Set<Socket>();
  const serve = (talkOn: (say: (b: Buffer | string) => void, hangUp: () => void) => Talk) =>
    createServer((socket) => {
      open.add(socket);
      const talk = talkOn(
        (b: Buffer | string) => void (socket.writable && socket.write(b)),
        () => void socket.end(),
      );
      socket.on('data', (bytes) => talk.feed(Buffer.from(bytes)));
      socket.on('error', () => {}); // The other end hung up, as the test had it do.
      socket.on('close', () => {
        open.delete(socket);
        talk.end?.();
      });
      talk.start();
    });
  const servers = [
    serve((say, hangUp) => new ImapTalk(box, say, hangUp)),
    serve((say, hangUp) => new SmtpTalk(box, say, hangUp)),
  ];
  const [imap, smtp] = await Promise.all(servers.map(listening));
  const cut = () => {
    // Not resetAndDestroy(): in the middle of an answer that leaves the line open, and the other end waits for good.
    for (const socket of open) socket.destroy();
  };
  return {
    box,
    account: {
      address: box.user,
      user: box.user,
      imap: { host: '127.0.0.1', port: imap },
      smtp: { host: '127.0.0.1', port: smtp },
    },
    password: box.password,
    cut,
    async close() {
      cut();
      await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
    },
  };
}
