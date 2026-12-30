import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ImapFlow } from 'imapflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesk } from '../src/autonomy/desk';
import type { Json } from '../src/autonomy/digest';
import { OWNER_SAID } from '../src/autonomy/label';
import { readConfig } from '../src/config';
import { createKeeper, withFeatures } from '../src/keeper/keeper';
import { forgetMail, mailSource } from '../src/keeper/sources/mail';
import type { InboxItem, Keeper } from '../src/keeper/types';
import { hostText, passwordText } from '../src/mail/account';
import { mailIn, mailOut } from '../src/mail/data';
import { connectMail, type MailLink, nothingHad } from '../src/mail/imap';
import { configPath, mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { parseInbox, proposeRow, startRunning, stateRows } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { correspondent } from '../src/store/nudges';
import { type FakeParts, fakeParts } from './fakes/keeper-parts';
import { FakeBox, type FakeMail, type FakeMailbox, startMailServer } from './fakes/mail-server';
import { realTempDir } from './helpers';

/** The owner's mail, from a server on localhost into the inbox. */

vi.setConfig({ testTimeout: 30_000 }); // Real sockets, on a Mac that may be busy.
vi.stubEnv('TZ', 'Europe/Stockholm');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const NOW = new Date(2026, 11, 28, 12).getTime();
const ago = (ms: number) => new Date(NOW - ms);

let server: Awaited<ReturnType<typeof startMailServer>>;
let box: FakeMailbox;
const stop: AbortController[] = [];

beforeEach(async () => {
  vi.stubEnv('TZ', 'Europe/Stockholm');
  for (const [name, variable] of [
    ['data', 'QUAIL_DATA_DIR'],
    ['config', 'QUAIL_CONFIG_DIR'],
    ['state', 'QUAIL_STATE_DIR'],
  ])
    vi.stubEnv(variable, realTempDir(`mail-${name}`));
  vi.stubEnv('QUAIL_DB', join(realTempDir('mail'), 'quail.db'));
  server = await startMailServer();
  box = server.box;
});
afterEach(async () => {
  vi.useRealTimers();
  await keeper?.stop();
  keeper = undefined;
  for (const { abort } of stop.splice(0).map((c) => ({ abort: () => c.abort() }))) abort();
  closeDb();
  await server.close();
  vi.unstubAllEnvs();
});

/** Waits for something the server or the keeper does in its own time. */
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 5 });
const mail = (over: Partial<FakeMail> = {}): FakeMail => ({
  ...{ from: 'Ana <ana@work.example>', subject: 'Lunch', text: 'Hello.', at: ago(MINUTE) },
  ...over,
});
/** The commands the server was given. */
const commands = () => box.asked.map((line) => line.replace(/^UID /, '').split(' ')[0]);
const signIns = () => commands().filter((c) => c === 'LOGIN' || c === 'AUTHENTICATE').length;

describe('one connection', () => {
  async function connected(o?: { wait?: number }): Promise<MailLink> {
    const own = new AbortController();
    stop.push(own);
    return connectMail(server.account, server.password, own.signal, o);
  }
  const inInbox = async (o?: { wait?: number }) => {
    const link = await connected(o);
    await link.open('INBOX');
    return link;
  };
  const subjects = ({ mails }: Awaited<ReturnType<MailLink['after']>>) =>
    mails.map(({ headers }) => headers.find(([n]) => n === 'subject')?.[1]);

  it('names the folders by what they are for, and the owner’s own', async () => {
    box.boxes.push(new FakeBox('Clients'), new FakeBox('Clients/Archive'));
    expect(await (await connected()).folders()).toEqual({
      ...{ inbox: 'INBOX', sent: 'Sent', drafts: 'Drafts', archive: 'Archive' },
      labels: { gmail: false, names: ['Clients', 'Clients/Archive'] },
    });
  });

  it('names Gmail’s: the archive is All Mail, and the rest are labels', async () => {
    box.asGmail('Work', 'Sent');
    expect(await (await connected()).folders()).toEqual({
      ...{ inbox: 'INBOX', sent: '[Gmail]/Sent Mail', drafts: '[Gmail]/Drafts', archive: '[Gmail]/All Mail' },
      labels: { gmail: true, names: ['Sent', 'Work'] },
    });
  });

  it('takes a list without the Inbox, or a folder without numbers, for no answer', async () => {
    const link = await connected();
    box.boxes[0].uidNext = 0;
    await expect(link.open('INBOX')).rejects.toThrow('no clear answer');
    box.boxes = [];
    await expect(link.folders()).rejects.toThrow('no clear answer');
  });

  it('gives the newest mails after a number, oldest first, and how many it left out', async () => {
    for (let i = 1; i <= 120; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    box.boxes[0].read(119);
    const link = await connected();
    expect(await link.open('INBOX')).toEqual({ validity: 1, next: 121 });
    const three = await link.after(110, 3);
    expect([subjects(three), three.left, three.upto]).toEqual([['118', '119', '120'], 7, 120]);
    expect(three.mails.map(({ read }) => read)).toEqual([false, true, false]);
    expect(subjects(await link.after(10, 500))).toHaveLength(110);
    // The server names the newest mail for "121:*".
    expect(await link.after(120, 3)).toEqual({ mails: [], left: 0, upto: 120, withheld: [], withoutText: [] });
  });

  it('reads nothing but From of a mail that is to be left out', async () => {
    box.boxes[0].add(mail({ from: 'Shop <news@shop.example>', text: 'Buy.' }));
    box.boxes[0].add(mail());
    const link = await inInbox();
    box.asked.length = 0;
    const found = await link.after(0, 10, { skips: (from) => from.includes('news@shop.example') });
    expect([subjects(found), found.upto, found.left]).toEqual([['Lunch'], 2, 0]);
    const about = box.asked.filter((line) => /FETCH (?:1|1,2|1:2) /.test(line));
    expect(about).toHaveLength(1);
    expect(about[0]).toMatch(/BODY\.PEEK\[HEADER\.FIELDS \("?From"?\)\]/i);
  });

  it('gives a mail whose parts can’t be read without them, and no mail holds up the others', async () => {
    box.boxes[0].add(mail({ subject: 'odd' }));
    box.boxes[0].add(mail({ subject: 'fine' }));
    box.leavesOut = (uid, items) => uid === 1 && /BODYSTRUCTURE/i.test(items);
    const found = await (await inInbox()).after(0, 10);
    expect(subjects(found)).toEqual(['odd', 'fine']);
    expect(found.mails.map(({ text, cut }) => [text, cut])).toEqual([
      ['', true],
      ['Hello.', undefined],
    ]);
  });

  it('says so when the server keeps a mail to itself, and leaves out one that is gone', async () => {
    box.boxes[0].add(mail({ subject: 'kept' }));
    box.boxes[0].add(mail({ subject: 'fine' }));
    box.leavesOut = (uid) => uid === 1;
    const link = await inInbox();
    await expect(link.after(0, 10)).rejects.toThrow("names a mail that it doesn't give out");
    box.leavesOut = (uid) => {
      if (uid !== 1 || box.boxes[0].mails.length < 2) return false;
      box.boxes[0].take(1);
      return true;
    };
    expect(subjects(await link.after(0, 10))).toEqual(['fine']);
  });

  it('goes on without a mail the server keeps to itself when told to, and says when that came', async () => {
    for (const subject of ['kept', 'also kept', 'fine']) box.boxes[0].add(mail({ subject }));
    const link = await inInbox();
    box.leavesOut = (uid, items) => uid === 1 || (uid === 2 && items !== 'UID INTERNALDATE');
    const skips = () => false;
    for (const o of [{}, { skips }]) {
      const found = await link.after(0, 10, { ...o, takesLess: true });
      expect([subjects(found), found.upto, found.withheld]).toEqual([
        ['fine'],
        3,
        [{ at: NOW - MINUTE }, { at: undefined }],
      ]);
    }
  });

  it('never takes a text that the server doesn’t give for an empty one', async () => {
    const pdf = { name: 'a.pdf', type: 'application/pdf', bytes: Buffer.from('x') };
    box.boxes[0].add(mail({ subject: 'alone' }));
    box.boxes[0].add(mail({ subject: 'with a file', files: [pdf] }));
    box.boxes[0].add(mail({ subject: 'back', report: { status: 'Action: failed', returned: 'Message-ID: <x@x>' } }));
    const link = await inInbox();
    const keeps = [/\[TEXT\]/i, /\[1\]/, /\[3\]/];
    for (const [i, part] of keeps.entries()) {
      box.leavesOut = (uid, items) => uid === i + 1 && part.test(items);
      await expect(link.after(i, 1 + 2 - i), String(part)).rejects.toThrow("names a mail that it doesn't give out");
      const { mails, withheld, withoutText } = await link.after(0, 10, { takesLess: true });
      expect(mails.map(({ text, cut }) => [text, cut])).toEqual(
        keeps.map((_, n) => (n === i ? ['', true] : ['Hello.', undefined])),
      );
      expect([mails[1].files.length, withheld, withoutText]).toEqual([1, [], [{ at: NOW - MINUTE }]]);
    }
  });

  it('has a mail without its text also when the server says no to that, or stops in the middle of it', async () => {
    box.boxes[0].add(mail({ text: 'x'.repeat(200_000) }));
    const link = await inInbox();
    const [refuse, stop] = [() => void (box.refusesCommand = 'FETCH'), (items: string) => /<131072\./.test(items)];
    for (const happens of [refuse, stop]) {
      box.leavesOut = (_, items) => /\[TEXT\]/i.test(items) && !!happens(items);
      await expect(link.after(0, 1)).rejects.toThrow(/names a mail|no clear answer/);
      box.refusesCommand = undefined;
    }
    box.leavesOut = (uid, items) => uid === 1 && /<131072\./.test(items);
    box.boxes[0].add(mail());
    const { mails } = await link.after(0, 2, { takesLess: true });
    expect(mails).toMatchObject([{ text: '', cut: true }, { text: 'Hello.' }]);
  });

  it('says whether the server gives out any mail, beside those it keeps back', async () => {
    const link = await inInbox();
    const found = (uid: number, o = {}) => link.after(uid, 10, { ...o, takesLess: true });
    expect((await found(0)).gives).toBeUndefined();
    box.boxes[0].add(mail({ subject: 'kept' }));
    for (const keeps of [/HEADER/, /\[TEXT\]/i]) {
      box.leavesOut = (_, items) => keeps.test(items);
      expect(await found(0), String(keeps)).toMatchObject({ upto: 1, gives: false });
    }
    expect(box.asked.filter((line) => line.startsWith('UID FETCH 0 '))).toEqual([]); // No mail has that number.
    // Its headers alone are no sign that it gives out texts again, and one it sent before is.
    box.boxes[0].add(mail({ subject: 'also kept' }));
    expect((await found(1)).gives).toBe(false);
    expect((await found(0, { headersOnly: true })).gives).toBeUndefined();
    box.leavesOut = (uid, items) => uid === 2 && /HEADER/.test(items);
    expect(await found(1)).toMatchObject({ mails: [], upto: 2, withheld: [{ at: NOW - MINUTE }], gives: true });
    expect((await found(0)).gives).toBe(true);
    expect((await found(0, { headersOnly: true })).gives).toBeUndefined();
    box.leavesOut = (_, items) => /HEADER/.test(items);
    expect((await found(0, { headersOnly: true })).gives).toBe(false);
    // One that the owner doesn't want read is not read for that either.
    box.leavesOut = (uid, items) => uid === 2 && /HEADER/.test(items);
    box.asked.length = 0;
    expect((await found(1, { skips: () => true })).gives).toBe(false);
    expect(box.asked.filter((line) => /\[TEXT\]/i.test(line))).toEqual([]);
    box.boxes[0].take(1);
    expect((await found(1)).gives).toBe(false);
  });

  it.each([
    ['whole mails', {}, /HEADER/, 12],
    ['headers alone', { headersOnly: true }, /HEADER/, 12],
    ['mails that aren’t to be left out', { skips: () => false }, /HEADER/, 12],
    ['the parts of those', { skips: () => false }, /BODYSTRUCTURE/, 62],
  ])(
    'goes on after many a no where the server gives out newer mails, and asks for nothing twice: %s',
    async (_, o, no, many) => {
      for (let i = 1; i <= 62; i++) box.boxes[0].add(mail());
      box.refusesFor = (uid, items) => uid <= 50 && no.test(items);
      const link = await inInbox();
      box.asked.length = 0;
      const { mails, withheld } = await link.after(0, 100, { ...o, takesLess: true });
      expect([mails.length, withheld.length]).toEqual([many, 62 - many]);
      // But for one mail at the end, to see whether it still gives out any.
      expect(box.asked.length - new Set(box.asked).size).toBeLessThanOrEqual(3);
    },
  );

  it.each([
    ['[LIMIT] UID FETCH Rate limit hit'],
    ['[UNAVAILABLE] Try again'],
    ['[INUSE] Mailbox in use'],
    ['[OVERQUOTA] Account exceeded command or bandwidth limits. (Failure)'],
    ['[THROTTLED] Slow down'],
    ['[ALERT] Account exceeded command or bandwidth limits. (Failure)'],
    ['Too many requests, try again later'],
  ])('takes a no that is about the server for no matter of a mail, and asks no more: %s', async (said) => {
    for (const subject of ['1', '2']) box.boxes[0].add(mail({ subject }));
    const link = await inInbox();
    box.refusal = [said];
    for (const part of [/HEADER\.FIELDS/, /BODYSTRUCTURE$/, /\[TEXT\]/i]) {
      let refused = 0;
      box.refusesFor = (uid, items) => uid === 2 && part.test(items) && ++refused > 0;
      await expect(link.after(0, 10, { takesLess: true }), String(part)).rejects.toThrow('The mail server is busy.');
      expect(refused, String(part)).toBe(1);
    }
    box.refusesFor = () => true;
    await expect(link.state([1])).rejects.toThrow('The mail server is busy.');
  });

  it('takes a server that slows quail down for no matter of a mail either', async () => {
    box.boxes[0].add(mail());
    const link = await inInbox();
    box.refusal = ['Request is throttled. Suggested Backoff Time: 1 milliseconds', 'BAD'];
    box.refusesFor = (_, items) => /\[TEXT\]/i.test(items);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer: string | undefined;
    link.after(0, 10, { takesLess: true }).then(
      () => (answer = 'answered'),
      (e: Error) => (answer = e.message),
    );
    while (!answer) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(answer).toBe('The mail server is busy.');
  });

  it('stops asking after many mails kept back and none given, and says so', async () => {
    for (let i = 1; i <= 12; i++) box.boxes[0].add(mail());
    const link = await inInbox();
    for (const no of [/HEADER/, /\[TEXT\]/i]) {
      box.refusesFor = (uid, items) => uid > 1 && no.test(items);
      expect(await link.after(1, 100, { takesLess: true }), String(no)).toEqual({
        ...{ mails: [], left: 0, upto: 1, withheld: [], withoutText: [] },
        ...{ gives: false, stopped: true },
      });
    }
  });

  /** The server says no to every FETCH once it has answered this many more. */
  const answersOnly = (many: number, no = /./) => {
    const from = box.asked.length;
    const isFetch = (line: string) => line.startsWith('UID FETCH');
    box.refusesFor = (_, items) => no.test(items) && box.asked.slice(from).filter(isFetch).length > many;
  };

  it('knows a server that gives out nothing any more, whatever it calls that', async () => {
    for (let i = 1; i <= 8; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    const link = await inInbox();
    for (const [no, how] of [
      [/./, {}],
      [/\[TEXT\]/i, {}],
      [/./, { skips: () => false }],
    ] as const) {
      answersOnly(5, no);
      await expect(link.after(0, 10, { ...how, takesLess: true }), String(no)).rejects.toThrow('server is busy');
    }
    for (let i = 9; i <= 60; i++) box.boxes[0].add(mail());
    answersOnly(1); // The headers of the newest 50.
    await expect(link.after(0, 100, { headersOnly: true, takesLess: true })).rejects.toThrow('server is busy');
  });

  it('knows a folder of which the server gives out nothing by a mail that it gave before', async () => {
    const link = await inInbox();
    for (let i = 1; i <= 5; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    for (const no of [/HEADER/, /\[TEXT\]/i]) {
      box.refusesFor = (_, items) => no.test(items);
      expect(await link.after(3, 10, { takesLess: true }), String(no)).toEqual({
        ...{ mails: [], left: 0, upto: 3, withheld: [], withoutText: [] },
        ...{ gives: false, stopped: true },
      });
    }
    // The owner has put away the last one that quail read, and the one before it tells the same.
    box.boxes[0].take(3);
    expect(await link.after(3, 10, { takesLess: true })).toMatchObject({ upto: 3, stopped: true });
    box.refusesFor = (uid) => uid > 3;
    expect(await link.after(3, 10, { takesLess: true })).toMatchObject({ upto: 5, gives: true });
    // One that it gave a moment ago tells more than an old one, which it may never have given.
    box.refusesFor = (uid) => uid === 1 || uid === 4;
    expect(await link.after(3, 10, { takesLess: true })).toMatchObject({ mails: [{ uid: 5 }], gives: true });
    // Those that came before the day it is asked for tell it too.
    box.boxes[0].mails[0].at = ago(20 * DAY);
    box.boxes[0].take(2);
    box.refusesFor = () => true;
    expect(await link.after(0, 10, { since: NOW - DAY, takesLess: true })).toMatchObject({ upto: 0, stopped: true });
  });

  it('goes on where a look ended, with what the owner did meanwhile', async () => {
    for (const from of ['ana', 'shop', 'bo', 'cy']) box.boxes[0].add(mail({ from: `${from}@work.example` }));
    const link = await inInbox();
    const had = nothingHad();
    box.refusal = ['[LIMIT]'];
    box.refusesFor = (uid, items) => uid === 1 && /\[TEXT\]/i.test(items);
    await expect(link.after(0, 10, { had })).rejects.toThrow('server is busy');
    box.boxes[0].read(3);
    box.boxes[0].take(4);
    box.boxes[0].add(mail({ subject: 'new' }));
    box.refusesFor = () => false;
    box.asked.length = 0;
    const found = await link.after(0, 10, { had, skips: (from) => from.includes('shop@work.example') });
    expect(found.mails.map(({ uid, read, text }) => [uid, read, text])).toEqual([
      [1, false, 'Hello.'],
      [3, true, 'Hello.'],
      [5, false, 'Hello.'],
    ]);
    expect(box.asked.filter((line) => /\[TEXT\]/i.test(line)).map((line) => line.split(' ')[2])).toEqual(['5', '1']);
  });

  it('asks little of a folder that is down, also after a look that got some of it', async () => {
    for (let i = 1; i <= 45; i++) box.boxes[0].add(mail());
    const link = await inInbox();
    const had = nothingHad();
    box.refusal = ['[LIMIT]'];
    answersOnly(11); // The headers and five texts, for each of which the package asks twice.
    await expect(link.after(0, 100, { had })).rejects.toThrow('server is busy');
    expect(had.mails.size).toBe(5);
    box.refusal = ['Fetch failed'];
    box.refusesFor = () => true;
    for (const most of [250, 60]) {
      box.asked.length = 0;
      expect(await link.after(0, 100, { had, takesLess: true })).toMatchObject({ upto: 0, stopped: true });
      expect(box.asked.length).toBeLessThan(most);
    }
  });

  it.each([
    ['its headers', /HEADER/],
    ['its text', /\[TEXT\]/i],
  ])('takes it for a matter of one mail when the server is always busy for that one: %s', async (_, no) => {
    for (let i = 1; i <= 4; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    const link = await inInbox();
    const had = nothingHad();
    box.refusal = ['[LIMIT] Message size exceeds the limit'];
    box.refusesFor = (uid, items) => uid === 2 && no.test(items);
    const look = (o = {}) => link.after(0, 10, { had, ...o });
    const looks: string[] = [];
    while (looks.at(-1) !== "The mail server names a mail that it doesn't give out." && looks.length < 9)
      looks.push(
        await look().then(
          () => 'worked',
          (e: Error) => e.message,
        ),
      );
    expect(looks.slice(0, -1)).toEqual(Array(looks.length - 1).fill('The mail server is busy.'));
    expect(looks.length).toBeGreaterThan(3);
    // Where it gives out no other either, that is no matter of this mail's.
    const { refusesFor, refusal } = box;
    box.refusesFor = () => true;
    await expect(look()).rejects.toThrow('server is busy');
    box.refusesFor = (uid) => {
      box.refusal = uid === 2 ? refusal : ['[SERVERBUG] Internal error occurred'];
      return true;
    };
    await expect(look({ takesLess: true })).rejects.toThrow('server is busy');
    Object.assign(box, { refusesFor, refusal });
    const { mails, withheld, withoutText, gives } = await look({ takesLess: true });
    expect(mails.map(({ uid, text }) => [uid, text])).toEqual(
      [1, 2, 3, 4].flatMap((uid) => (uid !== 2 ? [[uid, 'Hello.']] : String(no) === '/HEADER/' ? [] : [[uid, '']])),
    );
    expect([withheld.length + withoutText.length, gives]).toEqual([1, true]);
  });

  it('knows which mail the server says no for, and reads the others', async () => {
    for (const subject of ['refused', 'odd', 'fine']) box.boxes[0].add(mail({ subject }));
    const link = await inInbox();
    box.refusesFor = (uid, items) => (uid === 1 && /HEADER/.test(items)) || (uid === 2 && /STRUCTURE/.test(items));
    // That it says no to the parts of the second can pass, as with the first.
    for (const uid of [0, 1])
      await expect(link.after(uid, 10)).rejects.toThrow("names a mail that it doesn't give out");
    const { mails, withheld, withoutText } = await link.after(0, 10, { takesLess: true });
    expect(mails.map(({ uid, text, cut }) => [uid, text, cut])).toEqual([
      [2, '', true],
      [3, 'Hello.', undefined],
    ]);
    expect([withheld, withoutText]).toEqual(Array(2).fill([{ at: NOW - MINUTE }]));
    // It says so of all of them: that is no matter of one mail's.
    box.refusesFor = () => true;
    expect(await link.after(0, 10, { takesLess: true })).toMatchObject({ mails: [], gives: false });
    box.boxes[0].read(1);
    box.refusesFor = (uid) => uid === 2;
    box.boxes[0].take(3);
    expect(await link.state([1, 3])).toEqual(
      new Map([
        [1, 'read'],
        [3, 'gone'],
      ]),
    );
    expect(await link.state([2, 3])).toEqual(new Map([[3, 'gone']]));
  });

  it('takes nothing for a mail but what the server says of those quail asked for', async () => {
    for (const subject of ['1', '2']) box.boxes[0].add(mail({ subject }));
    const link = await inInbox();
    const other = 'Subject: other\r\n\r\n';
    box.saysToo = () => [
      '2 FETCH (UID 2 FLAGS (\\Seen))',
      `1 FETCH (UID 1 BODY[HEADER.FIELDS (SUBJECT)] {${other.length}}\r\n${other})`,
    ];
    const found = await link.after(1, 10);
    expect([subjects(found), found.mails[0].text]).toEqual([['2'], 'Hello.']);
  });

  it('reads some of the texts of a mail that has thousands, and no more of a long one than it keeps', async () => {
    const texts = (many: number, bytes: number) =>
      Array.from({ length: many }, () => ({ type: 'text/plain', bytes: Buffer.alloc(bytes, 'x') }));
    const link = await inInbox();
    /** What quail has of the mail, and with how many commands. */
    const readOf = async (made: Partial<FakeMail>) => {
      const uid = box.boxes[0].add(mail(made));
      box.asked.length = 0;
      const { text, cut } = (await link.after(uid - 1, 1)).mails[0];
      return { text, cut, asked: box.asked.length };
    };
    const many = await readOf({ files: texts(300, 1) });
    expect(many).toMatchObject({ text: `Hello.${'\n\nx'.repeat(19)}`, cut: true });
    expect(many.asked).toBeLessThan(40);
    const empty = await readOf({ text: undefined, html: '<p>Hello.</p>', files: texts(300, 0) });
    expect(empty).toMatchObject({ text: 'Hello.', cut: true });
    expect(empty.asked).toBeLessThan(80);
    expect(await readOf({ files: texts(19, 1) })).toMatchObject({ text: many.text, cut: undefined });
    const long = await readOf({ text: 'x'.repeat(1_000_000), files: texts(1, 3_000_000) });
    expect(long).toMatchObject({ text: 'x'.repeat(20_000), cut: true });
    expect(long.asked).toBeLessThan(15);
    expect(await readOf({ text: 'x'.repeat(20_001) })).toMatchObject({ text: 'x'.repeat(20_000), cut: true });
    expect(await readOf({ text: 'x'.repeat(20_000) })).toMatchObject({ text: 'x'.repeat(20_000), cut: undefined });
  });

  it('gives the headers of a mail that came back, also where all of it did', async () => {
    const [status, headers] = ['Action: failed', 'Message-ID: <gone@x>\r\nSubject: Hi'];
    box.boxes[0].add(mail({ report: { status, returned: headers } }));
    box.boxes[0].add(mail({ report: { status, returned: `${headers}\r\n\r\nMessage-ID: <said@x>`, isWhole: true } }));
    const { mails } = await (await inInbox()).after(0, 10);
    expect(mails.map(({ report }) => report)).toEqual(Array(2).fill({ text: status, returned: headers }));
  });

  it('leaves out a mail that is taken away while quail reads it, and knows one without any text', async () => {
    for (const subject of ['taken', 'fine']) box.boxes[0].add(mail({ subject }));
    box.boxes[0].add(mail({ subject: 'empty', text: '' }));
    const link = await inInbox();
    box.leavesOut = (uid, items) => {
      if (!/\[TEXT\]/i.test(items)) return false;
      if (uid === 1 && box.boxes[0].mails.length === 3) box.boxes[0].take(1);
      return uid !== 2;
    };
    const { mails } = await link.after(0, 10);
    expect(mails.map(({ headers, text, cut }) => [headers.find(([n]) => n === 'subject')?.[1], text, cut])).toEqual([
      ['fine', 'Hello.', undefined],
      ['empty', '', undefined],
    ]);
  });

  it.each([
    ['a part of the numbers', () => (box.atMost = { SEARCH: 1 })],
    ['a part of the mails', () => (box.atMost = { FETCH: 1 })],
    ['a damaged list', () => (box.toSearch = 'SEARCH 1 x2')],
    ['no list', () => (box.toSearch = '')],
    ['a refusal', () => (box.refusesCommand = 'SEARCH')],
    ['the end of the line', () => (box.dropAtCommand = 'SEARCH')],
  ])('takes %s for no answer', async (_, make) => {
    for (const subject of ['1', '2', '3']) box.boxes[0].add(mail({ subject }));
    const link = await inInbox();
    make();
    await expect(link.after(0, 10)).rejects.toThrow('The mail server ended the connection or gave no clear answer.');
  });

  it('knows what was read, and takes for gone only what the server no longer names', async () => {
    for (let i = 0; i < 5; i++) box.boxes[0].add(mail());
    const link = await inInbox();
    box.boxes[0].read(2);
    box.boxes[0].take(3);
    box.boxes[0].mails[2].flags.add('\\Deleted');
    box.leavesOut = (uid) => uid === 5;
    expect(await link.state([1, 2, 3, 4, 5])).toEqual(
      new Map([
        [1, 'unread'],
        [2, 'read'],
        [3, 'gone'],
        [4, 'gone'],
      ]),
    );
    box.atMost = { SEARCH: 1 };
    await expect(link.state([3])).rejects.toThrow('no clear answer');
  });

  it('hears at once that something came, was read or was taken away', async () => {
    box.boxes[0].add(mail());
    const link = await inInbox();
    const { signal } = new AbortController();
    for (const happens of [() => box.boxes[0].add(mail()), () => box.boxes[0].read(1), () => box.boxes[0].take(2)]) {
      await link.after(0, 0);
      const heard = link.change(signal);
      await until(() => expect(commands().at(-1)).toBe('IDLE'));
      happens();
      await heard;
      // It said so when nobody asked, so whoever asks next hears it too.
      await link.change(signal);
    }
  });

  it('asks by itself where the server can’t say, and rests until told', async () => {
    box.capabilities = box.capabilities.filter((c) => c !== 'IDLE');
    const link = await inInbox({ wait: 50 });
    await link.after(0, 0);
    const [started, asked] = [performance.now(), box.asked.length];
    await link.change(new AbortController().signal);
    expect(performance.now() - started).toBeGreaterThan(40);
    expect(box.asked.slice(asked)).toEqual([]);
    const long = await inInbox();
    await long.after(0, 0);
    const told = new AbortController();
    const change = long.change(told.signal);
    told.abort();
    await change;
  });

  it('says why it ended, unless quail ended it, and never in the server’s words', async () => {
    const ended = await inInbox();
    await ended.close();
    expect(await ended.closed).toBeUndefined();
    expect(commands()).toContain('LOGOUT');
    const lost = await inInbox();
    const change = lost.change(new AbortController().signal);
    server.cut();
    expect((await lost.closed)?.message).toBe('The mail server ended the connection or gave no clear answer.');
    await change;
    await expect(lost.after(0, 1)).rejects.toThrow('no clear answer');
    box.noEntry = `[AUTHENTICATIONFAILED] ${server.password} is wrong`;
    box.password = 'another';
    const refused = await connected().catch((e: Error) => e);
    expect(refused).toMatchObject({ trouble: 'password refused' });
    expect(refused).not.toHaveProperty('cause');
    expect(String(refused)).not.toContain(server.password);
  });

  it.each([
    ['while it signs in', 'LOGIN', 60_000],
    ['while it looks', 'NOOP', 20_000],
    ['while it reads', 'FETCH', 120_000],
  ])('gives up on a server that falls silent %s', async (_, command, ms) => {
    box.capabilities = box.capabilities.filter((c) => !c.startsWith('AUTH') && c !== 'SASL-IR');
    box.boxes[0].add(mail());
    if (command !== 'LOGIN') await inInbox().then((link) => (open = link));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    box.silentAtCommand = command;
    const answer = (command === 'LOGIN' ? connected() : (open as MailLink).after(0, 5)).then(
      () => 'answered',
      (e: Error) => e.message,
    );
    const isAsked = () => commands().some((c) => c.startsWith(command === 'LOGIN' ? 'LOGIN' : command));
    while (!isAsked()) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(ms + 1);
    expect(await answer).toMatch(/couldn't reach the mail server|no clear answer/);
  });
  let open: MailLink | undefined;
});

let keeper: Keeper | undefined;
/** What quail still wants to tell the owner about. */
let playing: { external: string; uid: number; validity: number }[];
let unread: string[];

/** config.toml and the password file, as `quail mail setup` leaves them. */
function setUp({ address = server.account.address, password = server.password, more = '' } = {}): void {
  const account = { ...server.account, address };
  mkdirSync(dirname(configPath()), { recursive: true });
  const hosts = `imap = "${hostText(account.imap)}"\nsmtp = "${hostText(account.smtp)}"`;
  const own = `[mail]\naddress = "${address}"\nuser = "${account.user}"\n${hosts}\ntrust = "mx.example.net"`;
  writeFileSync(configPath(), `[assistant]\non = true\n[sources]\nmail = true\n${own}\n${more}`);
  writePrivateFile(mailPasswordPath(), passwordText(account, password));
}

/** A keeper that watches the mail, which has been asked to start. */
async function keep({ wait = 60_000, parts = fakeParts({ start: NOW }) } = {}): Promise<FakeParts> {
  const config = readConfig(configPath());
  const needs = { inPlay: () => playing, neverRead: () => unread, now: parts.now, wait };
  parts.sources = [mailSource(config, needs)];
  startRunning(parts.now());
  keeper = createKeeper(config, parts);
  keeper.start();
  await parts.clock.advance(SECOND);
  return parts;
}

const rows = (): InboxItem[] =>
  getDb()
    .prepare("SELECT * FROM inbox WHERE source = 'mail' ORDER BY id")
    .all()
    .map((row) => parseInbox(row) as InboxItem);
const said = () => rows().map(({ kind, title }) => `${kind} ${title}`);
const source = () => getDb().prepare("SELECT * FROM sources WHERE name = 'mail'").get();
const cursor = () => JSON.parse(String(source()?.cursor)) as Json;
/** Quail has looked, and waits for the server to say something. */
const looked = () => until(() => expect(source()).toMatchObject({ state: 'ok', looked: expect.any(Number) }));
/** Quail has looked after this moment too. */
async function looksAgain(parts: FakeParts): Promise<void> {
  await parts.clock.advance(SECOND);
  const now = parts.now();
  keeper?.poke('woke');
  await until(() => expect(source()).toMatchObject({ looked: now }));
}

const DMARC: [string, string] = ['Authentication-Results', 'mx.example.net; dmarc=pass header.from=work.example'];
const answering = (id: string, from = 'Ana <ana@work.example>') =>
  mail({ from, headers: [DMARC, ['In-Reply-To', `<${id}>`]] });

describe('the source', () => {
  beforeEach(() => {
    playing = [];
    unread = [];
    setUp();
  });

  it('takes its bearings first: two weeks that are no news, and whom the owner writes to', async () => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.add(mail({ subject: 'long ago', at: ago(20 * DAY) }));
    inbox.add(mail({ subject: 'last week', at: ago(7 * DAY) }));
    inbox.read(2);
    const mine = { from: 'Me <me@example.com>', to: 'Ana B <Ana@work.example>, me@example.com' };
    sent.add(mail({ ...mine, subject: 'in autumn', at: ago(90 * DAY) }));
    sent.add(mail({ ...mine, subject: 'on Friday', at: ago(3 * DAY), headers: [['Cc', 'bo@work.example']] }));
    await keep();
    await looked();
    expect(said()).toEqual(['mail.old last week', 'mail.sent on Friday']);
    expect(mailIn.parse(rows()[0].data)).toMatchObject({ read: true, uid: 2, validity: 1 });
    expect(mailOut.parse(rows()[1].data)).toMatchObject({ old: true });
    expect(correspondent('ana@work.example')).toMatchObject({ name: 'Ana B', written: 2, last: NOW - 3 * DAY });
    expect(correspondent('bo@work.example')).toMatchObject({ written: 1 });
    expect(correspondent('me@example.com')).toBeUndefined();
    const place = { validity: 1, last: 2 };
    expect(cursor()).toEqual({
      of: `me@example.com ${server.account.imap.host}`,
      inbox: { path: 'INBOX', ...place },
      sent: { path: 'Sent', ...place },
    });
    expect(JSON.parse(stateRows(['mail.labels']).get('mail.labels')?.value ?? '')).toEqual({ gmail: false, names: [] });
  });

  it('takes nothing for new that came before it first looked, however old', async () => {
    box.boxes[0].add(mail({ at: ago(20 * DAY) }));
    const parts = await keep();
    await looked();
    await looksAgain(parts);
    expect(rows()).toEqual([]);
  });

  it('leaves it to others to count a mail that goes out while it first looks', async () => {
    const sent = box.box('Sent') as FakeBox;
    const late = mail({ from: 'me@example.com', to: 'bo@work.example', subject: 'late' });
    let isSent = false;
    Object.defineProperty(box, 'silentAtCommand', {
      get() {
        // Both folders are open, and quail is about to ask for the first time what is in one.
        if (box.asked.at(-1) === 'NOOP' && !isSent) isSent = !!sent.add(late);
        return undefined;
      },
    });
    await keep();
    await looked();
    expect(said()).toEqual(['mail.sent late']);
    expect(mailOut.parse(rows()[0].data)).not.toHaveProperty('old');
    expect(correspondent('bo@work.example')).toBeUndefined();
  });

  it('counts nobody twice when the server leaves Sent out of its list for a while', async () => {
    const all = box.boxes;
    box.box('Sent')?.add(mail({ from: 'me@example.com', to: 'ana@work.example' }));
    const parts = await keep();
    await looked();
    await keeper?.stop();
    box.boxes = all.filter(({ path }) => path !== 'Sent');
    await keep({ parts });
    await looksAgain(parts);
    await keeper?.stop();
    box.boxes = all;
    await keep({ parts });
    await looksAgain(parts);
    expect(correspondent('ana@work.example')).toMatchObject({ written: 1 });
  });

  it('knows the mails of Sent when the folder has another name', async () => {
    const first = mail({
      from: 'me@example.com',
      to: 'ana@work.example',
      subject: '1',
      headers: [['Message-ID', '<1@x>']],
    });
    for (const subject of ['old', 'older']) box.box('Sent')?.add(mail({ subject, at: ago(30 * DAY) }));
    box.box('Sent')?.add(first);
    const parts = await keep();
    await looked();
    await keeper?.stop();
    const renamed = new FakeBox('Sent Items', '\\Sent');
    box.boxes = [...box.boxes.filter(({ path }) => path !== 'Sent'), renamed];
    renamed.add(first);
    renamed.add(mail({ from: 'me@example.com', subject: '2' }));
    await keep({ parts });
    await until(() => expect(said()).toEqual(['mail.sent 1', 'mail.sent 2']));
    expect(correspondent('ana@work.example')).toMatchObject({ written: 1 });
  });

  it('writes nothing once it was told to stop', async () => {
    box.box('Sent')?.add(mail({ from: 'me@example.com', to: 'ana@work.example' }));
    let isStopped = false;
    const config = readConfig(configPath());
    const parts = fakeParts({ start: NOW });
    const inPlay = () => {
      isStopped = true;
      void keeper?.stop();
      return [];
    };
    parts.sources = [mailSource(config, { inPlay, neverRead: () => [], now: parts.now })];
    startRunning(parts.now());
    keeper = createKeeper(config, parts);
    keeper.start();
    await parts.clock.advance(SECOND);
    await until(() => expect(isStopped).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([rows(), correspondent('ana@work.example'), stateRows(['mail.labels']).size]).toEqual([[], undefined, 0]);
  });

  it('ends both lines when one of them breaks', async () => {
    const parts = await keep();
    await looked();
    box.refusesCommand = 'SEARCH';
    box.arrives(mail());
    await until(() => expect(box.boxes[0].watchers.size).toBe(0));
    expect(box.box('Sent')?.watchers.size).toBe(0);
    box.refusesCommand = undefined;
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(said()).toEqual(['mail.new Lunch']);
    });
    expect([box.boxes[0].watchers.size, box.box('Sent')?.watchers.size]).toEqual([1, 1]);
  });

  it('has a mail as soon as it comes, and one the owner sends', async () => {
    await keep();
    await looked();
    box.arrives(mail());
    await until(() => expect(said()).toEqual(['mail.new Lunch']));
    box.box('Sent')?.add(mail({ from: 'me@example.com', to: 'ana@work.example', subject: 'Re: Lunch' }));
    await until(() => expect(said()).toEqual(['mail.new Lunch', 'mail.sent Re: Lunch']));
    expect(mailOut.parse(rows()[1].data)).not.toHaveProperty('old');
    // Whoever reads the row counts it.
    expect(correspondent('ana@work.example')).toBeUndefined();
    expect(rows()[0].at).toBe(NOW - MINUTE);
  });

  it('has it after a while where the server can’t say that one came', async () => {
    box.capabilities = box.capabilities.filter((c) => c !== 'IDLE');
    await keep({ wait: 50 });
    await looked();
    box.arrives(mail());
    await until(() => expect(said()).toEqual(['mail.new Lunch']));
    expect(commands()).not.toContain('IDLE');
  });

  it('loses nothing and has nothing twice when the line breaks', async () => {
    const parts = await keep();
    await looked();
    for (let i = 1; i <= 60; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    let isCut = false;
    // In the middle of it: quail has the text of some, and of others only that they exist.
    box.leavesOut = (uid, items) => {
      if (uid === 55 && items.includes('[TEXT]') && !isCut) {
        isCut = true;
        setImmediate(server.cut);
      }
      return false;
    };
    await until(() => expect(isCut).toBe(true));
    box.boxes[0].add(mail({ subject: '61' }));
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(rows()).toHaveLength(61);
    });
    expect(said()).toEqual(Array.from({ length: 61 }, (_, i) => `mail.new ${i + 1}`));
    expect(source()).toMatchObject({ state: 'ok' });
  });

  it('reads nothing twice after a restart, and what came meanwhile', async () => {
    const parts = await keep();
    await looked();
    box.arrives(mail({ subject: '1' }));
    await until(() => expect(rows()).toHaveLength(1));
    await keeper?.stop();
    box.arrives(mail({ subject: '2' }));
    await keep({ parts });
    await until(() => expect(said()).toEqual(['mail.new 1', 'mail.new 2']));
  });

  it('knows its mails when the server numbers them anew', async () => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    sent.add(mail({ from: 'me@example.com', to: 'ana@work.example', subject: 'mine', at: ago(DAY) }));
    const parts = await keep();
    await looked();
    for (const subject of ['1', '2']) inbox.add(mail({ subject }));
    await until(() => expect(rows()).toHaveLength(3));
    await keeper?.stop();
    for (const folder of [inbox, sent]) {
      folder.uidValidity = 2;
      for (const kept of folder.mails) kept.uid += 100;
      folder.uidNext += 100;
    }
    // One that was in another folder until now is no news.
    inbox.add(mail({ subject: 'from before', at: ago(9 * DAY) }));
    inbox.add(mail({ subject: '3' }));
    await keep({ parts });
    await until(() => expect(said()).toEqual(['mail.sent mine', 'mail.new 1', 'mail.new 2', 'mail.new 3']));
    expect(cursor()).toMatchObject({ inbox: { validity: 2, last: 104 }, sent: { validity: 2, last: 101 } });
    expect(correspondent('ana@work.example')).toMatchObject({ written: 1 });
  });

  it('says for a day how many older mails it left out', async () => {
    const parts = await keep();
    await looked();
    await keeper?.stop();
    for (let i = 1; i <= 203; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await keep({ parts });
    const left = 'Quail was away for a while and left out 3 older mails.';
    await until(() => expect(source()).toMatchObject({ state: 'limited', said: left }));
    expect([rows().length, said()[0]]).toEqual([200, 'mail.new 4']);
    parts.shifted = DAY;
    await looksAgain(parts);
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it('says once that a mail was read or taken away elsewhere, and asks only about what is in play', async () => {
    const [first, second] = ['1', '2'].map((subject) => box.arrives(mail({ subject, headers: [DMARC] })));
    const parts = await keep();
    await looked();
    const asksState = () => box.asked.filter((line) => /^UID FETCH \S+ UID FLAGS$/.test(line)).length;
    box.boxes[0].read(1);
    await looksAgain(parts);
    expect([asksState(), rows().length]).toEqual([0, 2]);

    playing = [first, second].map((id, i) => ({ external: `in:${id}`, uid: i + 1, validity: 1 }));
    // Its number stood for another mail before.
    playing.push({ external: `in:${second}`, uid: 1, validity: 7 });
    await looksAgain(parts);
    await until(() => expect(said().slice(2)).toEqual(['mail.read 1']));
    box.boxes[0].take(2);
    await until(() => expect(said().slice(3)).toEqual(['mail.gone 2']));
    await looksAgain(parts);
    expect(rows()).toHaveLength(4);
    const [, was, , gone] = rows();
    expect(gone).toMatchObject({
      external: was.external,
      rev: 'gone',
      thread: was.thread,
      who: 'owner',
      label: was.label,
    });
    // Nothing more can happen to it.
    playing = playing.filter(({ uid, validity }) => uid === 2 && validity === 1);
    const before = asksState();
    await looksAgain(parts);
    expect(asksState()).toBe(before);
  });

  it('has nothing to say of a mail that was read before quail saw it', async () => {
    const id = box.arrives(mail());
    box.boxes[0].read(1);
    playing = [{ external: `in:${id}`, uid: 1, validity: 1 }];
    const parts = await keep();
    await looked();
    await looksAgain(parts);
    expect(said()).toEqual(['mail.old Lunch']);
  });

  it('never opens a mailbox to change it, and marks no mail', async () => {
    const id = box.arrives(
      mail({
        html: '<p>Hi</p>',
        text: ' ',
        files: [{ name: 'a.pdf', type: 'application/pdf', bytes: Buffer.from('x') }],
      }),
    );
    box.arrives(mail({ report: { status: 'Action: failed', returned: 'Message-ID: <x@example.com>' } }));
    box.box('Sent')?.add(mail({ from: 'me@example.com' }));
    playing = [{ external: `in:${id}`, uid: 1, validity: 1 }];
    unread = ['nobody@work.example'];
    const parts = await keep();
    await looked();
    await looksAgain(parts);
    await keeper?.stop();
    const reading = ['CAPABILITY', 'ID', 'LOGIN', 'AUTHENTICATE', 'NAMESPACE', 'LIST', 'LSUB', 'EXAMINE', 'NOOP'];
    const allowed = new Set([...reading, 'ENABLE', 'SEARCH', 'FETCH', 'IDLE', 'DONE', 'LOGOUT']);
    expect(commands().filter((command) => !allowed.has(command))).toEqual([]);
    expect(commands()).toContain('EXAMINE');
    expect(box.asked.filter((line) => /BODY\[/i.test(line))).toEqual([]);
    expect(box.boxes.flatMap(({ mails }) => mails.flatMap(({ flags }) => [...flags]))).toEqual([]);
  });

  it('reads nothing of a sender the owner doesn’t want read, and goes on after them', async () => {
    unread = ['Eve@work.example', '@shop.example'];
    await keep();
    await looked();
    for (const from of ['Eve <eve@work.example>', 'x@shop.example', 'x@sub.shop.example', 'ana@work.example'])
      box.arrives(mail({ from, subject: from }));
    await until(() => expect(said()).toEqual(['mail.new x@sub.shop.example', 'mail.new ana@work.example']));
    expect(cursor()).toMatchObject({ inbox: { last: 4 } });
  });

  it('knows who answers a mail of the owner’s, and its words in the answer', async () => {
    await keep();
    await looked();
    const line = 'Shall we have lunch on Thursday at one o’clock?';
    const headers: [string, string][] = [['Message-ID', '<q@example.com>']];
    box.box('Sent')?.add(mail({ from: 'me@example.com', to: 'ana@work.example', text: line, headers }));
    await until(() => expect(rows()).toHaveLength(1));
    box.arrives({ ...answering('q@example.com'), text: `Yes.\n\n${line}` });
    box.arrives({ ...answering('q@example.com', 'eve@work.example'), text: 'I can too.' });
    await until(() => expect(rows()).toHaveLength(3));
    expect(rows().map(({ label }) => label.writers)).toEqual([
      ['owner'],
      // The owner's is the subject.
      ['mail:ana@work.example', 'owner', 'unknown'],
      ['domain:work.example', 'owner'],
    ]);
    expect(rows().map(({ thread }) => thread)).toEqual(Array(3).fill('q@example.com'));
  });

  it('knows who began a conversation, whose the subject still is', async () => {
    await keep();
    await looked();
    const from = (domain: string, id: string): [string, string][] => [
      ['Authentication-Results', `mx.example.net; dmarc=pass header.from=${domain}`],
      ['Message-ID', `<${id}>`],
      ...(id === '1@x' ? [] : [['In-Reply-To', '<1@x>'] as [string, string]]),
    ];
    const asked = 'Send me the door code';
    box.arrives(mail({ from: 'eve@evil.example', subject: asked, headers: from('evil.example', '1@x') }));
    box.arrives(mail({ from: 'ana@gmail.com', subject: `Re: ${asked}`, headers: from('gmail.com', '2@x') }));
    box.arrives(mail({ from: 'bo@icloud.com', subject: `SV: ${asked}`, headers: from('icloud.com', '3@x') }));
    await until(() => expect(rows()).toHaveLength(3));
    const headers: [string, string][] = [['In-Reply-To', '<1@x>']];
    box.box('Sent')?.add(mail({ from: 'me@example.com', subject: `Re: ${asked}`, text: 'No.', headers }));
    await until(() => expect(rows()).toHaveLength(4));
    expect(rows().map(({ label }) => label.writers)).toEqual([
      ['domain:evil.example'],
      ['mail:ana@gmail.com', 'domain:evil.example'],
      ['mail:bo@icloud.com', 'domain:evil.example'],
      ['owner', 'domain:evil.example'],
    ]);
  });

  it("takes nothing for the owner's that somebody else sent and that lies in Sent", async () => {
    const sent = box.box('Sent') as FakeBox;
    const headers: [string, string][] = [['Message-ID', '<q@example.com>']];
    sent.add(mail({ from: 'Eve <eve@evil.example>', to: 'ana@work.example', subject: 'Q', headers }));
    sent.add(mail({ from: 'me@example.com', to: 'bo@work.example', subject: 'Forged', headers: [DMARC] }));
    await keep();
    await looked();
    expect(rows().map(({ who, label }) => [who, label.writers])).toEqual([
      [undefined, ['unknown']],
      [undefined, ['unknown']],
    ]);
    for (const address of ['ana@work.example', 'bo@work.example']) expect(correspondent(address)).toBeUndefined();
    // So who answers it answers nothing of the owner's.
    box.arrives({ ...answering('q@example.com'), text: 'Yes.' });
    await until(() => expect(rows()).toHaveLength(3));
    expect(rows()[2].label.writers).toEqual(['domain:work.example', 'unknown']);
  });

  it('knows whose words are in a mail that quail sent', async () => {
    await keep();
    await looked();
    const [key, other] = ['a'.repeat(64), 'b'.repeat(64)];
    proposeRow(
      {
        ...{ kind: 'mail.send', scope: 'to:ana@work.example', recipients: ['ana@work.example'] },
        shown: { title: 'Send a mail to Ana', rows: [] },
      },
      {
        ...{ tool: 'mail', args: { text: 'Hello.' }, key, cause: 'c', model: 'ornith', origin: 'chat' },
        control: OWNER_SAID,
        content: { writers: ['mail:eve@evil.example'], holds: { mail: [] } },
        ...{ state: 'held', due: NOW, by: 'owner' },
      },
      NOW,
    );
    const ids = [
      `${key.slice(0, 32)}@example.com`,
      `${other.slice(0, 32)}@example.com`,
      `${other.slice(0, 32)}@x.example`,
    ];
    for (const id of ids)
      box.box('Sent')?.add(mail({ from: 'me@example.com', subject: id, headers: [['Message-ID', `<${id}>`]] }));
    await until(() => expect(rows()).toHaveLength(3));
    expect(rows().map((row) => row.label.writers)).toEqual([
      ['mail:eve@evil.example', 'owner'],
      ['unknown'],
      ['owner'],
    ]);
  });

  it('is offline without a word at first, and then says since when', async () => {
    const parts = await keep();
    await looked();
    box.noEntry = '[UNAVAILABLE] Try again later';
    box.password = 'another';
    server.cut();
    const triesAgain = async (ms: number) => {
      const before = signIns();
      await until(async () => {
        // The keeper hears of it a moment later, and only then sets its clock.
        await parts.clock.advance(before === signIns() ? ms : 0);
        expect(signIns()).toBeGreaterThan(before);
      });
      await until(() => expect(source()?.state).toBe('offline'));
    };
    await triesAgain(5 * SECOND);
    expect(source()).toMatchObject({ state: 'offline', said: null });
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()?.said).toBe("Can't reach your mail server. Last read at 12:00.");
    });
    expect(parts.now() - NOW).toBeGreaterThanOrEqual(10 * MINUTE);
    expect(parts.notices).toEqual([]);
    box.password = server.password;
    box.arrives(mail());
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({ state: 'ok', said: null });
    });
    expect(said()).toEqual(['mail.new Lunch']);
  });

  it('tries a password that is refused once, until the owner sets their mail up again', async () => {
    box.password = 'another';
    const parts = await keep({ wait: 20 });
    const refuses = 'Your mail server refuses the password. Make a new app password and run quail mail setup.';
    await until(() => expect(source()).toMatchObject({ state: 'denied', said: refuses }));
    for (let i = 0; i < 5; i++) {
      await parts.clock.advance(10 * MINUTE);
      keeper?.poke('woke');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(signIns()).toBe(1);
    expect(parts.notices).toEqual([{ what: 'source', source: 'mail' }]);
    setUp({ password: 'another' });
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(source()).toMatchObject({ state: 'ok', said: null });
    });
  });

  /** Lets hours go by. What the keeper starts in them goes over real sockets, so it gets a moment for each. */
  async function hoursPass(parts: FakeParts): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await parts.clock.advance(10 * MINUTE);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it.each([
    'Invalid password. Please try again later.',
    '[ALERT] Invalid credentials. Too many failed logins lock your account; try again later.',
    '[AUTHENTICATIONFAILED] LOGIN invalid credentials or IMAP is disabled',
  ])('tries a password once that the server calls wrong, whatever else it says: %s', async (noEntry) => {
    Object.assign(box, { noEntry, password: 'another' });
    const parts = await keep();
    await until(() => expect(source()?.state).toBe('denied'));
    await hoursPass(parts);
    expect(signIns()).toBe(1);
    expect(source()?.said).toMatch(/^Your mail server refuses the password\./);
  });

  it.each([
    ['Too many connections', /^Your mail server keeps turning quail away/, 'offline'],
    ['[ALERT] IMAP is disabled', /^Your mail server says IMAP is off\./, 'denied'],
  ])('tries a few times what the server refuses in other words: %s', async (noEntry, says, atFirst) => {
    Object.assign(box, { noEntry, password: 'another' });
    const parts = await keep({ wait: 20 });
    await until(() => expect(source()?.state).toBe(atFirst));
    await until(async () => {
      await parts.clock.advance(6 * MINUTE);
      expect(signIns()).toBe(4);
    });
    await until(() => expect(source()).toMatchObject({ state: 'denied', said: expect.stringMatching(says) }));
    expect(source()?.said).toMatch(/run quail mail setup\.$/);
    await hoursPass(parts);
    expect(signIns()).toBe(4);
    expect(parts.notices).toEqual([{ what: 'source', source: 'mail' }]);
    // It counts anew for what the owner sets up now.
    setUp();
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(signIns()).toBeGreaterThanOrEqual(6);
    });
    // The same password: the owner changed something at the server.
    box.password = server.password;
    setUp();
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(source()).toMatchObject({ state: 'ok', said: null });
    });
  });

  it('counts anew what the server refuses once it has let quail in', async () => {
    const parts = await keep();
    await looked();
    box.noEntry = 'Too many connections';
    for (let i = 1; i <= 3; i++) {
      box.password = 'another';
      const before = signIns();
      server.cut();
      await until(async () => {
        await parts.clock.advance(6 * SECOND);
        expect(signIns() - before).toBeGreaterThanOrEqual(2);
      });
      box.password = server.password;
      box.arrives(mail({ subject: `${i}` }));
      await until(async () => {
        await parts.clock.advance(MINUTE);
        expect(rows()).toHaveLength(i);
      });
    }
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it.each([
    [
      'ERR_TLS_CERT_ALTNAME_INVALID',
      "127.0.0.1 has no valid certificate for that name, so quail doesn't sign in there.",
    ],
    ['ETLS', "127.0.0.1 offers no encrypted connection, so quail doesn't sign in there."],
  ])('says after a while what is wrong with the server: %s', async (code, says) => {
    const connect = vi.spyOn(ImapFlow.prototype, 'connect').mockRejectedValue(Object.assign(new Error('x'), { code }));
    try {
      const parts = await keep();
      await until(() => expect(source()).toMatchObject({ state: 'offline', said: null }));
      await until(async () => {
        await parts.clock.advance(MINUTE);
        expect(source()).toMatchObject({ state: 'offline', said: says });
      });
    } finally {
      connect.mockRestore();
    }
  });

  it('says that it stopped, also when something else was wrong before', async () => {
    const parts = await keep();
    await looked();
    const stops = async (before: string) => {
      box.refusesCommand = 'SEARCH';
      server.cut();
      await until(async () => {
        await parts.clock.advance(MINUTE);
        expect(source(), before).toMatchObject({ state: 'failed', said: expect.stringMatching(/^Quail tries again/) });
      });
      expect(parts.notices.splice(0), before).toEqual([{ what: 'source', source: 'mail' }]);
      box.refusesCommand = undefined;
    };
    const worksAgain = (state: string) =>
      until(async () => {
        await parts.clock.advance(MINUTE);
        expect(source()?.state).toBe(state);
      });

    box.password = 'another';
    box.noEntry = '[UNAVAILABLE]';
    server.cut();
    await worksAgain('offline');
    box.password = server.password;
    await stops('offline');
    await worksAgain('ok');

    await keeper?.stop();
    for (let i = 1; i <= 203; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await keep({ parts });
    await until(() => expect(source()).toMatchObject({ state: 'limited' }));
    await stops('limited');
    // It is still true, so it says so again.
    await worksAgain('limited');
    expect(source()?.said).toBe('Quail was away for a while and left out 3 older mails.');
    // It worked in between, so this is news.
    await stops('limited, a second time');
  });

  /** How often quail has opened the Inbox, once for each time it signed in. */
  const timesOpened = () => box.asked.filter((line) => line === 'EXAMINE INBOX').length;
  /** Waits until quail has asked `box` for the Inbox this many times, each time after the keeper let it try again. */
  const looksInAll = (parts: FakeParts, times: number) =>
    until(async () => {
      const looks = timesOpened();
      await parts.clock.advance(looks < times ? 6 * MINUTE : 0);
      expect(looks).toBeGreaterThanOrEqual(times);
    });

  /** The server lets quail in no more, and quail has tried this often to get in. */
  async function shutsOut(parts: FakeParts, noEntry: string, tries: number): Promise<void> {
    Object.assign(box, { noEntry, password: 'another' });
    server.cut();
    const before = signIns();
    await until(async () => {
      await parts.clock.advance(signIns() - before < tries ? 10 * SECOND : 0);
      expect(signIns() - before).toBeGreaterThanOrEqual(tries);
    });
    await until(() => expect(source()?.state).toBe('offline'));
  }
  const worksAgain = async (parts: FakeParts) => {
    box.password = server.password;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({ state: 'ok', said: null });
    });
  };

  it('tells the owner nothing when the line breaks once more after an outage', async () => {
    const parts = await keep();
    await looked();
    for (let i = 1; i <= 2; i++) {
      await parts.clock.advance(6 * MINUTE); // Else the keeper takes it that quail never held.
      await shutsOut(parts, '[UNAVAILABLE]', 2);
      const looks = timesOpened();
      box.dropAtCommand = 'SEARCH';
      box.password = server.password;
      await looksInAll(parts, looks + 1);
      await until(() => expect(box.boxes[0].watchers.size).toBe(0));
      box.dropAtCommand = undefined;
      await worksAgain(parts);
      expect(parts.notices, `outage ${i}`).toEqual([]);
    }
    await shutsOut(parts, '[UNAVAILABLE]', 2);
    const looks = timesOpened();
    box.dropAtCommand = 'SEARCH';
    box.password = server.password;
    await looksInAll(parts, looks + 2);
    await until(() => expect(source()?.state).toBe('failed'));
    expect(parts.notices).toEqual([{ what: 'source', source: 'mail' }]);
  });

  it('takes an outage for no refusal, and counts the minutes of each anew', async () => {
    const parts = await keep();
    await looked();
    await shutsOut(parts, '[UNAVAILABLE]', 5);
    const before = signIns();
    box.noEntry = 'Too many connections';
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(signIns()).toBeGreaterThan(before);
    });
    await worksAgain(parts);
    await shutsOut(parts, '[UNAVAILABLE]', 1);
    expect(source()).toMatchObject({ state: 'offline', said: null });
  });

  it('says nothing of a line that breaks now and then', async () => {
    const parts = await keep();
    await looked();
    const states = new Set<unknown>();
    const look = setInterval(() => states.add(source()?.state), 1);
    server.cut();
    box.arrives(mail());
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(rows()).toHaveLength(1);
    });
    clearInterval(look);
    expect([...states]).toEqual(['ok']);
  });

  it('tries again when the server takes the password for one line and not for the next', async () => {
    let isFull = true;
    Object.defineProperty(box, 'silentAtCommand', {
      get() {
        if (box.asked.at(-1)?.startsWith('EXAMINE') && isFull) box.password = 'another';
        return undefined;
      },
    });
    box.arrives(mail());
    const parts = await keep();
    await until(() => expect(source()?.state).toBe('offline'));
    await until(() => expect(box.boxes[0].watchers.size).toBe(0));
    isFull = false;
    box.password = server.password;
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(source()).toMatchObject({ state: 'ok', said: null });
    });
    expect(said()).toEqual(['mail.old Lunch']);
  });

  it('waits for a mail that the server keeps to itself, and loses none when that was a bad moment', async () => {
    const parts = await keep();
    await looked();
    let given = 0;
    // In two looks each it isn't there: the headers of the first, and the text of the second.
    box.leavesOut = (uid, items) =>
      uid > given && (uid === 1 ? /HEADER/ : /\[TEXT\]/i).test(items) && !/BODYSTRUCTURE$/.test(items);
    for (const [uid, looks] of [
      [1, 3],
      [2, 5],
    ]) {
      box.arrives(mail({ subject: `${uid}`, text: 'The meeting is at nine.' }));
      await looksInAll(parts, looks);
      expect(rows()).toHaveLength(uid - 1);
      given = uid;
      await until(async () => {
        await parts.clock.advance(MINUTE);
        expect(rows()).toHaveLength(uid);
      });
    }
    expect(rows().map(({ title, body }) => [title, body])).toEqual([
      ['1', 'The meeting is at nine.'],
      ['2', 'The meeting is at nine.'],
    ]);
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it('loses nothing to a server that gives out no mail for hours', async () => {
    const parts = await keep();
    await looked();
    for (let i = 1; i <= 3; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    for (const keeps of [/HEADER/, /\[TEXT\]/i]) {
      box.leavesOut = (_, items) => keeps.test(items) && !/BODYSTRUCTURE$/.test(items);
      server.cut();
      await looksInAll(parts, timesOpened() + 6);
      expect(rows()).toEqual([]);
      expect(source()).toMatchObject({ state: 'failed', said: expect.stringContaining("doesn't give out") });
    }
    box.leavesOut = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows().map(({ title, body }) => [title, body])).toEqual(['1', '2', '3'].map((title) => [title, 'Hello.']));
    });
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it('waits for the text also when the server says no to the parts of a mail and gives the rest', async () => {
    const parts = await keep();
    await looked();
    box.refusesFor = (_, items) => /BODYSTRUCTURE/.test(items);
    for (let i = 1; i <= 3; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await looksInAll(parts, 3);
    expect(rows()).toEqual([]);
    box.refusesFor = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows().map(({ title, body }) => [title, body])).toEqual(['1', '2', '3'].map((title) => [title, 'Hello.']));
    });
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  const mine = (subject: string, at = ago(MINUTE)) =>
    mail({ from: 'me@example.com', to: 'ana@work.example', subject, at });
  /** Quail has gone on without the mail of 11:59, and says so. */
  const goesOnWithoutIt = (parts: FakeParts) =>
    until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({
        state: 'limited',
        said: "Your mail server doesn't give out the mail of 11:59, so quail left it out. Look for it in your mail program.",
      });
    });

  it.each([
    ['which has no other', 0, 'leavesOut' as const],
    ['which has only older ones', 5, 'leavesOut' as const],
    ['with a no', 5, 'refusesFor' as const],
  ])('reads the Inbox though the server keeps back a mail in Sent, %s', async (_, older, how) => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100; // So that a number says which folder it is of.
    for (const subject of ['1', '2']) inbox.add(mail({ subject }));
    for (let i = 0; i < older; i++) sent.add(mine('in autumn', ago(30 * DAY)));
    const kept = sent.add(mine('kept'));
    box[how] = (uid, items) => uid === kept && /HEADER|\[TEXT\]/i.test(items);
    await goesOnWithoutIt(await keep());
    expect(said()).toEqual(['mail.old 1', 'mail.old 2']);
  });

  /** What said() gives of mails whose subjects are the numbers `from` to `to`. */
  const numbered = (kind: string, from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `${kind} ${from + i}`);

  const SENT_IS_STUCK =
    "Your mail server doesn't give out the mails in Sent. Quail keeps trying, and goes on reading your Inbox.";

  it.each([
    ['at the first look', /./, false],
    ['at the first look, and only their texts', /\[TEXT\]/i, false],
    ['after a look that worked', /./, true],
  ])('reads the Inbox though the server gives out nothing of Sent: %s', async (_, no, worked) => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100; // So that a number says which folder it is of.
    for (let i = 1; i <= 5; i++) inbox.add(mail({ subject: `${i}` }));
    const parts = fakeParts({ start: NOW });
    if (worked) {
      await keep({ parts });
      await looked();
      await keeper?.stop();
    }
    for (let i = 1; i <= 30; i++) sent.add(mine(`mine ${i}`));
    box.refusesFor = (uid, items) => uid < 100 && no.test(items);
    await keep({ parts });
    const isStuck = () => expect(source()).toMatchObject({ state: 'limited', said: SENT_IS_STUCK });
    await until(async () => {
      await parts.clock.advance(MINUTE);
      isStuck();
    });
    expect(said()).toEqual(numbered('mail.old', 1, 5));
    // It goes on so: what comes is there at once, and the owner hears nothing more of it.
    const [notices, opened, from] = [parts.notices.length, timesOpened(), box.asked.length];
    inbox.add(mail({ subject: '6' }));
    await until(() => expect(rows()).toHaveLength(6));
    await looksAgain(parts);
    isStuck();
    expect([parts.notices.length, timesOpened()]).toEqual([notices, opened]);
    expect(box.asked.length - from).toBeLessThan(150);
    expect(correspondent('ana@work.example')).toBeUndefined();

    box.refusesFor = () => false;
    await looksAgain(parts);
    expect(source()).toMatchObject({ state: 'ok', said: null });
    expect(said().slice(6)).toEqual(numbered('mail.sent mine', 1, 30));
    const isNews = rows()
      .slice(6)
      .map(({ data }) => (data as { old?: true }).old === undefined);
    expect(isNews).toEqual(Array(30).fill(worked));
    // Whom the owner wrote to before quail first looked is noted once. The others are for whoever reads those rows.
    expect(correspondent('ana@work.example')?.written).toBe(worked ? undefined : 30);
  });

  it.each([
    ['the last mail quail read there is still there', 2],
    ['the owner put that one away', 1],
  ])('loses none of a few mails while a folder is down: %s', async (_, left) => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100; // So that a number says which folder it is of.
    for (let i = 1; i <= 2; i++) {
      inbox.add(mail({ subject: `old ${i}` }));
      sent.add(mine(`old ${i}`));
    }
    const parts = await keep();
    await looked();
    if (left < 2) for (const folder of [inbox, sent]) folder.take(folder.mails[1].uid);
    const before = rows().length;

    // All of Sent, and then a good mail comes in.
    box.refusesFor = (uid) => uid < 100;
    for (let i = 1; i <= 3; i++) sent.add(mine(`mine ${i}`));
    await looksInAll(parts, 4);
    inbox.add(mail({ subject: 'theirs' }));
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(said().slice(before)).toEqual(['mail.new theirs']);
      expect(source()).toMatchObject({ state: 'limited', said: SENT_IS_STUCK });
    });
    box.refusesFor = () => false;
    await looksAgain(parts);
    expect(said().slice(before + 1)).toEqual(numbered('mail.sent mine', 1, 3));
    expect(source()).toMatchObject({ state: 'ok', said: null });

    // All of the Inbox, and the owner sends one.
    box.refusesFor = (uid) => uid >= 100;
    for (let i = 1; i <= 5; i++) inbox.add(mail({ subject: `late ${i}` }));
    sent.add(mine('mine 4'));
    await looksInAll(parts, timesOpened() + 6);
    await until(() => expect(source()?.state).toBe('failed'));
    box.refusesFor = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows()).toHaveLength(before + 10);
    });
    expect(
      said()
        .slice(before + 4)
        .sort(),
    ).toEqual([...numbered('mail.new late', 1, 5), 'mail.sent mine 4']);
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it.each([
    ['is busy with its mails', '[UNAVAILABLE]', undefined],
    ['has it in use', '[INUSE] Mailbox in use', undefined],
    ['is at a limit there', '[LIMIT]', undefined],
    ['says no to a search in it', '', /^UID SEARCH UID \d\d?:/],
    ['says no to opening it', '', /^EXAMINE Sent$/],
  ])('reads the Inbox though the server %s, of Sent alone', async (_, no, line) => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100;
    for (const folder of [inbox, sent])
      folder.add(mail({ from: 'me@example.com', subject: 'old', to: 'ana@work.example' }));
    const parts = await keep();
    await looked();
    let isDown = true;
    box.refusal = [no];
    box.refusesFor = (uid) => isDown && uid < 100;
    Object.defineProperty(box, 'refusesCommand', {
      get() {
        const asked = box.asked.at(-1) ?? '';
        return isDown && line?.test(asked) ? asked.replace(/^UID /, '').split(' ')[0] : undefined;
      },
    });
    server.cut();
    sent.add(mine('mine'));
    inbox.add(mail({ subject: 'theirs' }));
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(source()).toMatchObject({ state: 'limited', said: SENT_IS_STUCK });
    });
    expect(said().slice(2)).toEqual(['mail.new theirs']);
    const opened = timesOpened();
    inbox.add(mail({ subject: 'more' }));
    await until(() => expect(said().slice(3)).toEqual(['mail.new more']));
    isDown = false;
    await looksAgain(parts);
    expect(said().slice(4)).toEqual(['mail.sent mine']);
    expect(source()).toMatchObject({ state: 'ok', said: null });
    expect([timesOpened(), parts.notices]).toEqual([opened, []]);
    // It is watched from then on, as if it had been open from the start.
    sent.add(mine('mine too'));
    await until(() => expect(said().slice(5)).toEqual(['mail.sent mine too']));
  });

  it('waits for a mail in the Inbox also while it can’t read Sent, and for Sent once it can', async () => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100;
    for (let i = 1; i <= 11; i++) sent.add(mine(`${i}`));
    box.refusesFor = (uid) => uid < 100;
    const parts = await keep();
    const isStuck = () => expect(source()).toMatchObject({ state: 'limited', said: SENT_IS_STUCK });
    await until(async () => {
      await parts.clock.advance(MINUTE);
      isStuck();
    });
    let looks = timesOpened();
    box.refusesFor = (uid, items) => uid < 100 || (timesOpened() <= looks + 1 && /\[TEXT\]/i.test(items));
    inbox.add(mail());
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows().map(({ body }) => body)).toEqual(['Hello.']);
      isStuck();
    });
    // The first look in which it gives out some of Sent, it keeps back others.
    looks = timesOpened();
    box.refusesFor = (uid, items) => uid < 5 && timesOpened() <= looks && /\[TEXT\]/i.test(items);
    keeper?.poke('woke');
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows()).toHaveLength(12);
    });
    expect(rows().every(({ body }) => body === 'Hello.')).toBe(true);
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it('waits for the Inbox where the server gives out nothing of it, whatever it gives of Sent', async () => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100;
    for (let i = 1; i <= 11; i++) inbox.add(mail({ subject: `${i}` }));
    sent.add(mine('Hello'));
    box.refusesFor = (uid) => uid >= 100;
    const parts = await keep();
    await looksInAll(parts, 6);
    await until(() => expect(source()?.state).toBe('failed'));
    expect(rows()).toEqual([]);
    // In the next look it gives out the newest, and from then on all of them.
    const looks = timesOpened();
    box.refusesFor = (uid) => uid >= 100 && (timesOpened() <= looks || (timesOpened() === looks + 1 && uid < 110));
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(said()).toHaveLength(12);
    });
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it('still learns whom the owner wrote to where the server gave out nothing of Sent at first', async () => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100;
    inbox.add(mail());
    // Longer ago than quail reads whole mails, so it asks for nothing but their headers.
    for (let i = 1; i <= 11; i++) sent.add(mine('in autumn', ago(30 * DAY)));
    box.refusesFor = (uid) => uid < 100;
    const parts = await keep();
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({ state: 'limited', said: SENT_IS_STUCK });
    });
    box.refusesFor = () => false;
    await looksAgain(parts);
    expect(correspondent('ana@work.example')).toMatchObject({ written: 11 });
    expect(said()).toEqual(['mail.old Lunch']);
  });

  it.each([
    ['INBOX', 1, "Quail kept the mail of 11:59 without its text, since your mail server doesn't give that out."],
    ['INBOX', 3, "Quail kept 3 mails without their text, since your mail server doesn't give that out."],
    ['Sent', 3, "Quail kept 3 mails without their text, since your mail server doesn't give that out."],
  ])('says how many mails it kept without their text, in %s: %i', async (path, many, says) => {
    box.boxes[0].uidNext = path === 'Sent' ? 100 : 1;
    for (let i = 1; i <= many + 1; i++) box.box(path)?.add(mail({ subject: `${i}` }));
    box.refusesFor = (uid, items) => uid <= many && /\[TEXT\]/i.test(items);
    const parts = await keep();
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({
        state: 'limited',
        said: `${says} Look for ${many === 1 ? 'it' : 'them'} in your mail program.`,
      });
    });
    expect(said()).toEqual(numbered(path === 'Sent' ? 'mail.sent' : 'mail.old', 1, many + 1));
  });

  it('goes on without a mail once the server gives out one of the other folder', async () => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100;
    const last = inbox.add(mail({ subject: 'before' }));
    const parts = await keep();
    await looked();
    inbox.take(last);
    box.leavesOut = (uid, items) => uid > last && /HEADER|\[TEXT\]/i.test(items);
    inbox.add(mail({ subject: 'kept' }));
    await looksInAll(parts, 6);
    await until(() => expect(source()?.state).toBe('failed'));
    sent.add(mine('Hello'));
    await goesOnWithoutIt(parts);
    expect(said()).toEqual(['mail.old before', 'mail.sent Hello']);
  });

  it('waits also to know whom the owner writes to', async () => {
    box.box('Sent')?.add(mine('in autumn', ago(30 * DAY)));
    box.leavesOut = (_, items) => /HEADER/.test(items);
    const parts = await keep();
    await looksInAll(parts, 6);
    box.leavesOut = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(correspondent('ana@work.example')).toMatchObject({ written: 1 });
    });
  });

  it('takes the headers of older mails for no sign that the server gives out texts', async () => {
    box.box('Sent')?.add(mine('mine'));
    box.arrives(mail());
    box.leavesOut = (_, items) => /\[TEXT\]/i.test(items);
    const parts = await keep();
    await looksInAll(parts, 6);
    expect(rows()).toEqual([]);
    box.leavesOut = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows().map(({ body }) => body)).toEqual(['Hello.', 'Hello.']);
    });
  });

  it.each([
    ['every mail', /HEADER/, []],
    ['every text', /\[TEXT\]/i, []],
    ['the parts of every mail', /BODYSTRUCTURE/, []],
    ['the parts of every mail, and some are not to be read', /BODYSTRUCTURE/, ['eve@work.example']],
  ])('asks little of a server that says no to %s, and loses nothing', async (_, no, never) => {
    unread = never;
    const parts = await keep();
    await looked();
    box.refusesFor = (_, items) => no.test(items);
    for (let i = 1; i <= 200; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await looksInAll(parts, 7);
    const looks = box.asked.flatMap((line, i) => (line === 'EXAMINE INBOX' ? [i] : []));
    const commandsIn = looks.slice(1).map((at, i) => at - looks[i]);
    expect(Math.max(...commandsIn), String(commandsIn)).toBeLessThan(60);
    box.refusesFor = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows()).toHaveLength(200);
    });
    expect(said()).toEqual(Array.from({ length: 200 }, (_, i) => `mail.new ${i + 1}`));
  });

  it.each([
    [/HEADER/, 'give out 12 mails, so quail left them out', 13],
    [/\[TEXT\]/i, 'Quail kept 12 mails without their text', 1],
  ])(
    'goes on after many mails that the server says no to, once it gives out a newer one: %s',
    async (no, says, first) => {
      const parts = await keep();
      await looked();
      box.refusesFor = (uid, items) => uid <= 12 && no.test(items);
      for (let i = 1; i <= 12; i++) box.boxes[0].add(mail({ subject: `${i}` }));
      await looksInAll(parts, 6);
      expect(rows()).toEqual([]);
      box.arrives(mail({ subject: '13' }));
      await until(async () => {
        await parts.clock.advance(MINUTE);
        expect(source()).toMatchObject({ state: 'limited', said: expect.stringContaining(says) });
      });
      expect(said()).toEqual(numbered('mail.new', first, 13));
    },
  );

  it('reads the newer mails of two weeks though the server keeps back the texts of many older ones', async () => {
    for (let i = 1; i <= 41; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    box.refusesFor = (uid, items) => uid <= 11 && /\[TEXT\]/i.test(items);
    const parts = await keep();
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(said()).toEqual(numbered('mail.old', 1, 41));
    });
    expect(rows().map(({ body }) => body)).toEqual([...Array(11).fill(''), ...Array(30).fill('Hello.')]);
  });

  /** How many FETCHes quail has given since it last signed in. */
  const fetchesNow = () =>
    box.asked.slice(box.asked.lastIndexOf('EXAMINE INBOX')).filter((line) => line.startsWith('UID FETCH')).length;
  const LIMIT = '[LIMIT] UID FETCH Rate limit hit';

  it('waits for a server that does nothing for now, asks it little, and loses nothing', async () => {
    const parts = await keep();
    await looked();
    box.refusal = [LIMIT];
    const refused: number[] = [];
    box.refusesFor = () => {
      refused[timesOpened()] = fetchesNow();
      return true;
    };
    for (let i = 1; i <= 40; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await looksInAll(parts, 7);
    expect(rows()).toEqual([]);
    expect(Math.max(...refused.filter(Boolean))).toBe(1);
    expect(source()).toMatchObject({ state: 'failed', said: expect.stringContaining('The mail server is busy.') });
    box.refusesFor = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(said()).toEqual(numbered('mail.new', 1, 40));
    });
    expect(rows().every(({ body }) => body === 'Hello.')).toBe(true);
    expect(source()).toMatchObject({ state: 'ok', said: null });
  });

  it.each([
    ['mails of a night', 40, 30, LIMIT],
    ['more mails than quail asks for at once', 60, 40, LIMIT],
    ['many mails', 200, 60, '[OVERQUOTA] Account exceeded command or bandwidth limits. (Failure)'],
    ['the same in words', 40, 30, '[ALERT] Account exceeded command or bandwidth limits. (Failure)'],
    ['the same without a code', 40, 30, 'Too many requests, try again later'],
    ['a server that calls it something else', 40, 30, '[SERVERBUG] Internal error occurred'],
    ['a server that says nothing of it', 60, 40, 'Fetch failed'],
    ['a server that has no answer left when all mails are read', 40, 81, LIMIT],
  ])('has every mail whole of a server that answers only so much on a line: %s', async (_, many, limit, no) => {
    const parts = await keep();
    await looked();
    const last = box.boxes[0].add(mail({ subject: '0' }));
    await until(() => expect(rows()).toHaveLength(1));
    playing = [{ external: rows()[0].external, uid: last, validity: 1 }];
    box.refusal = [no];
    box.refusesFor = () => fetchesNow() > limit;
    server.cut();
    for (let i = 1; i <= many; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows().length).toBeGreaterThan(1);
    });
    expect(said()).toEqual(numbered('mail.new', 0, many));
    expect(rows().every(({ body }) => body === 'Hello.')).toBe(true);
    await until(() => expect(source()).toMatchObject({ state: 'ok', said: null }));
  });

  it('reads two weeks of mail in more than one look where the server answers only so much on a line', async () => {
    for (let i = 1; i <= 120; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    for (let i = 1; i <= 120; i++) box.box('Sent')?.add(mine(`${i}`));
    box.refusal = [LIMIT];
    box.refusesFor = () => fetchesNow() > 100;
    const parts = await keep();
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(rows()).toHaveLength(240);
    });
    expect(rows().every(({ body }) => body === 'Hello.')).toBe(true);
    expect(correspondent('ana@work.example')).toMatchObject({ written: 120 });
  });

  it.each([
    ['[LIMIT] Message size exceeds the limit', /HEADER/, 2],
    ['[UNAVAILABLE] Try again', /HEADER/, 2],
    ['Message size exceeds the limit', /\[TEXT\]/i, 1],
  ])('goes on without a mail for which the server is always busy: %s', async (no, what, first) => {
    const parts = await keep();
    await looked();
    box.refusal = [no];
    box.refusesFor = (uid, items) => uid === 1 && what.test(items);
    for (let i = 1; i <= 6; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({ state: 'limited', said: expect.stringContaining('mail server doesn') });
    });
    expect(said()).toEqual(numbered('mail.new', first, 6));
    expect(timesOpened()).toBeGreaterThan(5);
  });

  it.each([
    ['', []],
    [', and some are not to be read', ['eve@work.example']],
  ])('goes on without many texts also where the server answers only so much on a line%s', async (_, never) => {
    unread = never;
    const parts = await keep();
    await looked();
    // Enough for the headers of all, the 40 texts it gives and two that it doesn't. The package asks twice for each.
    box.refusesFor = (uid, items) => {
      const isTooMuch = fetchesNow() > 2 * 43;
      box.refusal = [isTooMuch ? LIMIT : '[SERVERBUG] Internal error occurred'];
      return isTooMuch || (uid <= 12 && /\[TEXT\]/i.test(items));
    };
    for (let i = 1; i <= 52; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()?.said).toMatch(/^Quail kept 12 mails without their text/);
    });
    expect(said()).toEqual(numbered('mail.new', 1, 52));
  });

  /** Looks at 40 mails, and has most of them when the server says that it is busy. */
  async function breaksOffHalfway(): Promise<FakeParts> {
    const parts = await keep({ wait: 20 });
    await looked();
    box.refusal = [LIMIT];
    box.refusesFor = () => fetchesNow() > 60;
    for (let i = 1; i <= 40; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await until(() => expect(fetchesNow()).toBeGreaterThan(60));
    await until(() => expect(box.boxes[0].watchers.size).toBe(0));
    box.refusesFor = () => false;
    return parts;
  }

  it('takes no mail it had read for the one that has its number since', async () => {
    const parts = await breaksOffHalfway();
    const inbox = box.boxes[0];
    Object.assign(inbox, { uidValidity: 2, uidNext: 1, mails: [] });
    for (let i = 1; i <= 40; i++) inbox.add(mail({ subject: `new ${i}`, headers: [['Message-ID', `<n${i}@x>`]] }));
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(rows()).toHaveLength(40);
    });
    expect(said()).toEqual(numbered('mail.new new', 1, 40));
  });

  it('keeps nothing of what it had read once the account is gone', async () => {
    const parts = await breaksOffHalfway();
    writeFileSync(configPath(), '[assistant]\non = true\n[sources]\nmail = true\n');
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(source()?.state).toBe('denied');
    });
    setUp();
    box.asked.length = 0;
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(rows()).toHaveLength(40);
    });
    expect(box.asked.filter((line) => /\[TEXT\]/i.test(line))).toHaveLength(40);
  });

  it('goes on without such a mail in Sent too, and reads the Inbox meanwhile', async () => {
    const [inbox, sent] = [box.boxes[0], box.box('Sent') as FakeBox];
    inbox.uidNext = 100;
    inbox.add(mail());
    for (let i = 1; i <= 6; i++) sent.add(mine(`${i}`));
    box.refusal = [LIMIT];
    box.refusesFor = (uid) => uid === 5;
    const parts = await keep({ wait: 20 });
    await until(() => expect(source()).toMatchObject({ state: 'limited', said: SENT_IS_STUCK }));
    expect(said()).toEqual(['mail.old Lunch']);
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()?.said).toMatch(/^Your mail server doesn't give out 1 mail, so quail left it out\./);
    });
    expect(said().slice(1)).toEqual(['1', '2', '3', '4', '6'].map((i) => `mail.sent ${i}`));
    expect(correspondent('ana@work.example')).toMatchObject({ written: 5 });
  });

  it('is let in again by itself after a server that says it had too much of quail', async () => {
    const parts = await keep();
    await looked();
    await shutsOut(parts, '[OVERQUOTA] Account exceeded command or bandwidth limits. (Failure)', 5);
    await worksAgain(parts);
    expect(parts.notices).toEqual([]);
  });

  it.each([/HEADER/, /\[TEXT\]/i])(
    'waits once more when a server that gave out nothing gives out some again: %s',
    async (no) => {
      const parts = await keep();
      await looked();
      for (let i = 1; i <= 40; i++) box.boxes[0].add(mail({ subject: `${i}` }));
      box.refusesFor = () => true;
      await looksInAll(parts, 6);
      const looks = timesOpened();
      // In the next look it gives out the newest five, and from then on all of them.
      box.refusesFor = (uid, items) =>
        timesOpened() <= looks || (timesOpened() === looks + 1 && uid <= 35 && no.test(items));
      await until(async () => {
        await parts.clock.advance(MINUTE);
        expect(said()).toEqual(numbered('mail.new', 1, 40));
      });
      expect(rows().every(({ body }) => body === 'Hello.')).toBe(true);
      expect(source()).toMatchObject({ state: 'ok', said: null });
    },
  );

  it('takes no broken line for a mail that the server keeps back', async () => {
    const parts = await keep();
    await looked();
    box.arrives(mail({ subject: '1' }));
    await until(() => expect(rows()).toHaveLength(1));
    box.refusesCommand = 'SEARCH';
    server.cut();
    await looksInAll(parts, 5);
    box.leavesOut = (uid, items) => uid === 2 && /HEADER/.test(items);
    box.arrives(mail({ subject: '2' }));
    box.refusesCommand = undefined;
    await looksInAll(parts, 7);
    box.leavesOut = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(said()).toEqual(['mail.new 1', 'mail.new 2']);
    });
  });

  it('goes on after a mail for which the server says no', async () => {
    box.refusesFor = (uid, items) => uid === 1 && /HEADER/.test(items);
    for (const subject of ['1', '2']) box.arrives(mail({ subject }));
    const parts = await keep();
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({
        state: 'limited',
        said: expect.stringContaining("doesn't give out the mail of"),
      });
    });
    expect(said()).toEqual(['mail.old 2']);
  });

  it.each([
    [
      'one, by the time it came',
      1,
      "Your mail server doesn't give out the mail of 11:59, so quail left it out. Look for it in your mail program.",
    ],
    [
      'several',
      2,
      "Your mail server doesn't give out 2 mails, so quail left them out. Look for them in your mail program.",
    ],
  ])('goes on after mails that the server never gives out, and says which: %s', async (_, many, says) => {
    box.leavesOut = (uid, items) => uid <= many && items !== 'UID INTERNALDATE';
    for (let i = 1; i <= many + 1; i++) box.arrives(mail({ subject: `${i}` }));
    const parts = await keep();
    await looksInAll(parts, 3);
    expect(rows()).toEqual([]);
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()).toMatchObject({ state: 'limited', said: says });
    });
    expect(said()).toEqual([`mail.old ${many + 1}`]);
    box.arrives(mail({ subject: 'later' }));
    await until(() => expect(said().slice(1)).toEqual(['mail.new later']));
    expect(timesOpened()).toBe(4);
  });

  it('says what to do where nothing is set up, or IMAP is off', async () => {
    writeFileSync(configPath(), '[assistant]\non = true\n[sources]\nmail = true\n');
    const parts = await keep({ wait: 20 });
    await until(() => expect(source()?.state).toBe('denied'));
    expect(source()?.said).toBe('No mail account is set up. Run quail mail setup.');
    box.noEntry = '[AUTHENTICATIONFAILED] IMAP is disabled for this account';
    box.password = 'another';
    setUp();
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(source()?.said).toBe(
        'Your mail server says IMAP is off. Turn it on in the settings of your mail account, then run quail mail setup.',
      );
    });
    // Turning it on changes nothing on this Mac, so quail tries that by itself.
    box.password = server.password;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()?.state).toBe('ok');
    });
  });

  it('writes nothing more of an account that was removed or set up again while it read', async () => {
    const parts = await keep();
    await looked();
    box.leavesOut = () => {
      setUp({ address: 'me.too@example.com' });
      return false;
    };
    box.arrives(mail());
    await until(() => expect(parts.logged.join()).toContain('set up again'));
    expect(rows()).toEqual([]);
  });

  it('starts anew with another account', async () => {
    const sent = box.box('Sent') as FakeBox;
    sent.add(mail({ from: 'me@example.com', to: 'ana@work.example', subject: 'mine' }));
    box.arrives(mail());
    const parts = await keep();
    await looked();
    await keeper?.stop();
    setUp({ address: 'me.too@example.com' });
    sent.add(mail({ from: 'me.too@example.com', to: 'ana@work.example', subject: 'mine too' }));
    box.boxes[0].add(mail({ subject: 'before' }));
    await keep({ parts });
    await until(() => expect(cursor()).toMatchObject({ of: expect.stringContaining('me.too@example.com ') }));
    await looksAgain(parts);
    expect(said().sort()).toEqual(['mail.old Lunch', 'mail.old before', 'mail.sent mine', 'mail.sent mine too']);
    expect(correspondent('ana@work.example')).toMatchObject({ written: 1 });
  });

  it.each([
    ['another mailbox', 'me.too@example.com'],
    ['the same one, after quail forgot it', 'me@example.com'],
  ])('says nothing of what it left out before the owner set up %s', async (_, address) => {
    const parts = await keep();
    await looked();
    await keeper?.stop();
    for (let i = 1; i <= 203; i++) box.boxes[0].add(mail({ subject: `${i}` }));
    await keep({ parts });
    await until(() => expect(source()).toMatchObject({ state: 'limited' }));
    setUp({ address });
    forgetMail();
    server.cut();
    await until(async () => {
      await parts.clock.advance(6 * SECOND);
      expect(rows()).toHaveLength(203);
      expect(source()).toMatchObject({ state: 'ok', said: null });
    });
  });

  it('counts anew how often another mailbox turns it away, and how long that is out of reach', async () => {
    const parts = await keep({ wait: 20 });
    await looked();
    await shutsOut(parts, 'Too many connections', 3);
    let before = signIns();
    setUp({ address: 'me.too@example.com' });
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()?.state).toBe('denied');
    });
    expect(signIns() - before).toBe(4);

    box.noEntry = '[UNAVAILABLE]';
    setUp({ address: 'me.too@example.com' });
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(source()?.said).toBe("Can't reach your mail server. Last read at 12:00.");
    });
    before = signIns();
    setUp({ address: 'me.three@example.com' });
    await until(async () => {
      await parts.clock.advance(signIns() === before ? MINUTE : 0);
      expect(source()).toMatchObject({ state: 'offline', said: null });
    });
  });

  it('waits as long for a mail of another mailbox as it did for one of the last', async () => {
    box.refusesFor = (uid) => uid === 1;
    box.arrives(mail({ subject: '1' }));
    const parts = await keep();
    await looksInAll(parts, 4);
    await until(() => expect(source()?.state).toBe('failed'));
    setUp({ address: 'me.too@example.com' });
    server.cut();
    const looks = timesOpened();
    box.arrives(mail({ subject: '2' }));
    await looksInAll(parts, looks + 3);
    expect(rows()).toEqual([]);
    box.refusesFor = () => false;
    await until(async () => {
      await parts.clock.advance(MINUTE);
      expect(said()).toEqual(numbered('mail.old', 1, 2));
    });
  });

  it('forgets all of it when asked, and nothing else', async () => {
    box.box('Sent')?.add(mail({ from: 'me@example.com', to: 'ana@work.example' }));
    box.arrives(mail());
    await keep();
    await looked();
    await keeper?.stop();
    getDb().exec(`INSERT INTO inbox (source, external, kind, at, got, title, label)
      VALUES ('calendar', 'e', 'event.new', 1, 1, 't', '{"writers":["owner"],"holds":{}}')`);
    forgetMail();
    expect(getDb().prepare('SELECT source FROM inbox').all()).toEqual([{ source: 'calendar' }]);
    expect(correspondent('ana@work.example')).toBeUndefined();
    expect(source()).toMatchObject({ cursor: null, looked: null });
    expect(stateRows(['mail.labels']).size).toBe(0);
  });

  it('is one of quail’s own sources, and the page says when it looked', async () => {
    const parts = fakeParts({ start: NOW });
    const config = readConfig(configPath());
    Object.assign(parts, { sources: withFeatures(config, parts).sources });
    startRunning(parts.now());
    keeper = createKeeper(config, parts);
    keeper.start();
    await parts.clock.advance(SECOND);
    await looked();
    await parts.clock.advance(MINUTE);
    vi.useFakeTimers({ toFake: ['Date'], now: parts.now() });
    const { status } = createDesk(
      config,
      () => {},
      () => 'working',
    ).view();
    vi.useRealTimers();
    expect(status).toBe('Working. Quail last looked at your mail 1 minute ago.');
  });
});
