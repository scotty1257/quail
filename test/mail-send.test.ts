import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { ImapFlow } from 'imapflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotDone } from '../src/autonomy/effect';
import { type Config, DEFAULTS } from '../src/config';
import { connectionOptions, mailAccount, passwordText, troubleOf } from '../src/mail/account';
import { ID, notTaken, type Outbox, type OutgoingMail, openOutbox } from '../src/mail/send';
import { mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { MESSAGE_ID } from '../src/tools/assistant/mail';
import { FakeBox, type FakeMailbox, startMailServer } from './fakes/mail-server';

let server: Awaited<ReturnType<typeof startMailServer>>;
beforeEach(async () => {
  server = await startMailServer();
  writePrivateFile(mailPasswordPath(), passwordText(server.account, server.password));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
  rmSync(mailPasswordPath(), { force: true });
});

const lunch: OutgoingMail = {
  messageId: '0123456789abcdef0123456789abcdef@example.com',
  to: ['ana@example.com'],
  cc: ['bo@example.org'],
  subject: 'Re: Lunch på fredag',
  text: 'Friday works.\n\n.\n.dots stay, and so does å.\n',
  inReplyTo: 'first@example.com',
  references: ['zero@example.com', 'first@example.com'],
};
const still = new AbortController().signal;
const send = async (m: OutgoingMail = lunch, signal = still) => (await openOutbox(server.account)).send(m, signal);
/** What a promise fails with. */
const failure = async (p: Promise<unknown>): Promise<Error> => {
  const e = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(e, 'it was to fail').toBeInstanceOf(Error);
  return e as Error;
};
const headerIn = (raw: string, name: string) =>
  new RegExp(`^${name}: (.*(?:\\r\\n[ \\t].*)*)`, 'im').exec(raw)?.[1].replace(/\r\n[ \t]+/g, ' ');
const bodyIn = (raw: string) => raw.slice(raw.indexOf('\r\n\r\n') + 4);

describe('connecting', () => {
  const at = (imap: [string, number], smtp: [string, number]) =>
    connectionOptions({
      imap: { host: imap[0], port: imap[1] },
      smtp: { host: smtp[0], port: smtp[1] },
    });

  it.each([
    ['Gmail', 'imap.gmail.com', 993, 'smtp.gmail.com', 465, 'first byte', 'first byte'],
    ['iCloud', 'imap.mail.me.com', 993, 'smtp.mail.me.com', 587, 'first byte', 'STARTTLS'],
    ['Fastmail', 'imap.fastmail.com', 993, 'smtp.fastmail.com', 465, 'first byte', 'first byte'],
    ['another server', 'mail.example.com', 143, 'mail.example.com', 25, 'STARTTLS', 'STARTTLS'],
    ['this Mac', 'localhost', 1143, '127.0.0.1', 1025, 'plain', 'plain'],
  ])('%s: encrypted, or on this Mac', (_, imapHost, imapPort, smtpHost, smtpPort, reading, sending) => {
    const { imap, smtp } = at([imapHost, imapPort], [smtpHost, smtpPort]);
    const how = {
      'first byte': [{ secure: true }, { secure: true }],
      STARTTLS: [
        { secure: false, doSTARTTLS: true },
        { secure: false, requireTLS: true },
      ],
      plain: [
        { secure: false, doSTARTTLS: false },
        { secure: false, ignoreTLS: true },
      ],
    } as Record<string, [object, object]>;
    expect(imap).toMatchObject({ host: imapHost, port: imapPort, ...how[reading][0] });
    expect(smtp).toMatchObject({ host: smtpHost, port: smtpPort, ...how[sending][1] });
    if (reading !== 'plain') expect(imap).not.toHaveProperty('doSTARTTLS', false);
    if (sending !== 'plain') expect(smtp).not.toHaveProperty('ignoreTLS');
  });

  it('checks the certificate whatever the environment says, logs nothing and names no Mac', () => {
    const { imap, smtp } = at(['imap.gmail.com', 993], ['smtp.gmail.com', 465]);
    for (const o of [imap, smtp]) {
      expect(o.tls).toMatchObject({ rejectUnauthorized: true });
      expect(o.logger).toBe(false);
    }
    // nodemailer would greet with the Mac's own name, which every recipient could read in the headers.
    expect(smtp.name).toBe('[127.0.0.1]');
    expect(imap.clientInfo).toEqual({ name: 'quail', version: '', vendor: '', 'support-url': '', os: '' });
  });

  /** What imapflow makes of a NO to the password. */
  const no = (responseText: string, serverResponseCode?: string) => ({
    ...{ authenticationFailed: true, responseText },
    ...(serverResponseCode && { serverResponseCode }),
  });
  it.each(['localhost.example.com', '127.0.0.10', '::ffff:127.0.0.1', '0.0.0.0'])('%s is not this Mac', (host) => {
    const { imap, smtp } = at([host, 1143], [host, 1025]);
    expect(imap.doSTARTTLS).toBe(true);
    expect(smtp.requireTLS).toBe(true);
  });

  it.each<[string, object, string]>([
    ['no such name', { code: 'ENOTFOUND' }, 'no such server'],
    ['the same from nodemailer', { code: 'EDNS', originalCode: 'ENOTFOUND' }, 'no such server'],
    ['a name nobody could look up', { code: 'EDNS', originalCode: 'ETIMEOUT' }, 'unreachable'],
    ['a certificate of another', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'certificate refused'],
    ['one it made itself', { code: 'ESOCKET', originalCode: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'certificate refused'],
    ['one too old, at STARTTLS', { code: 'CERT_HAS_EXPIRED', tlsFailed: true }, 'certificate refused'],
    ['no TLS on that port', { code: 'ERR_SSL_WRONG_VERSION_NUMBER' }, 'no encryption'],
    ['no STARTTLS', { code: 'ETLS', responseCode: 502 }, 'no encryption'],
    ['no STARTTLS, reading', { tlsFailed: true }, 'no encryption'],
    [
      'a password refused',
      { authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED' },
      'password refused',
    ],
    ['one refused without a code', { authenticationFailed: true, responseText: 'Login failed' }, 'password refused'],
    ['one refused, sending', { code: 'EAUTH', responseCode: 535 }, 'password refused'],
    ['a server that is busy, sending', { code: 'EAUTH', responseCode: 454 }, 'unreachable'],
    ['a server that is busy', { authenticationFailed: true, serverResponseCode: 'LIMIT' }, 'unreachable'],
    ['one that had too much', no('Account exceeded command or bandwidth limits.', 'OVERQUOTA'), 'unreachable'],
    ['one that slows quail down', no('Slow down', 'THROTTLED'), 'unreachable'],
    ['one that has too many of quail’s lines', no('Too many simultaneous connections. (Failure)'), 'turned away'],
    ['one that wants less', no('Account exceeded command or bandwidth limits.', 'ALERT'), 'turned away'],
    ['one that wants to be asked later', no('Try again later'), 'turned away'],
    ['one that says so in a code too', no('Try again later', 'UNAVAILABLE'), 'unreachable'],
    ['one that is broken, by its code', no('Bad answer from the login service', 'UNAVAILABLE'), 'unreachable'],
    ['IMAP that is off', no('IMAP access is disabled', 'AUTHENTICATIONFAILED'), 'IMAP is off'],
    ['a refusal without a code', no('Invalid credentials. Please try again.', 'ALERT'), 'password refused'],
    ['one about the password', no('Refused, 3 connections', 'AUTHENTICATIONFAILED'), 'password refused'],
    ['one that names it, whatever else it says', no('Invalid password. Try again later.'), 'password refused'],
    ['the same in another order', no('The password is incorrect, or there is a limit'), 'password refused'],
    ['the same beside IMAP', no('LOGIN invalid credentials or IMAP is disabled', 'ALERT'), 'password refused'],
    ['nobody there', { code: 'ECONNREFUSED' }, 'unreachable'],
  ])('tells %s from the rest', (_, error, trouble) => {
    expect(troubleOf(error)).toBe(trouble);
  });

  it('gives no password to a server that has no encryption', async () => {
    const elsewhere = '::ffff:127.0.0.1'; // The fake, by a name that isn't one of this Mac's.
    const account = {
      ...server.account,
      imap: { ...server.account.imap, host: elsewhere },
      smtp: { ...server.account.smtp, host: elsewhere },
    };
    writePrivateFile(mailPasswordPath(), passwordText(account, server.password));
    const outbox = await openOutbox(account);
    const says = '::ffff:127.0.0.1 offers no encrypted connection, so quail doesn’t sign in there.'.replace('’', "'");
    const e = await failure(outbox.send(lunch, still));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe(says);
    expect((await failure(outbox.append('drafts', lunch))).message).toBe(says);
    expect(server.box.askedToSend.join('\n')).not.toMatch(/AUTH/);
    expect(server.box.asked.join('\n')).not.toMatch(/LOGIN|AUTHENTICATE/);
  });
});

describe('the account', () => {
  const config = (mail: Partial<Config['mail']>): Config => ({
    ...structuredClone(DEFAULTS),
    mail: { ...DEFAULTS.mail, address: 'me@example.com', imap: 'a.example:993', smtp: '[::1]:1025', ...mail },
  });

  it('is what the settings say', () => {
    expect(mailAccount(config({}))).toEqual({
      address: 'me@example.com',
      user: 'me@example.com',
      imap: { host: 'a.example', port: 993 },
      smtp: { host: '::1', port: 1025 },
    });
    expect(mailAccount(config({ user: 'me' }))?.user).toBe('me');
  });

  it.each([
    { address: '' },
    { address: 'me' },
    { address: `me@${'a-long-name.'.repeat(21)}example.com` },
    { address: 'me@example.com\r\nBcc: eve@example.com' },
    { imap: '' },
    { imap: 'a.example' },
    { imap: 'a.example:0' },
    { imap: 'a.example:70000' },
    { imap: 'a.example/x:993' },
    { smtp: 'me:secret@a.example:465' },
    { smtp: 'a.example:465 ' },
  ])('is none when the settings hold %o', (mail) => {
    expect(mailAccount(config(mail))).toBeUndefined();
  });
});

describe('sending', () => {
  it('sends a plain text to everybody and says who was refused: nobody', async () => {
    expect(await send()).toEqual({ refused: [] });
    expect(server.box.sent).toHaveLength(1);
    const { from, to, raw } = server.box.sent[0];
    expect(from).toBe('me@example.com');
    expect(to).toEqual(['ana@example.com', 'bo@example.org']);
    expect(headerIn(raw, 'From')).toBe('me@example.com');
    expect(headerIn(raw, 'To')).toBe('ana@example.com');
    expect(headerIn(raw, 'Cc')).toBe('bo@example.org');
    expect(headerIn(raw, 'Message-ID')).toBe(`<${lunch.messageId}>`);
    expect(headerIn(raw, 'In-Reply-To')).toBe('<first@example.com>');
    expect(headerIn(raw, 'References')).toBe('<zero@example.com> <first@example.com>');
    expect(headerIn(raw, 'Content-Type')).toMatch(/^text\/plain; charset=utf-8/);
    expect(raw).not.toMatch(/text\/html|multipart|X-Mailer|nodemailer/i);
  });

  it('keeps the words as they are, a line that is only a dot too', async () => {
    await send();
    const { raw } = server.box.sent[0];
    expect(headerIn(raw, 'Content-Transfer-Encoding')).toBe('quoted-printable');
    const words = Buffer.from(
      bodyIn(raw)
        .replace(/=\r\n/g, '')
        .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))),
      'latin1',
    ).toString();
    expect(words.replace(/\r\n/g, '\n').trimEnd()).toBe(lunch.text.trimEnd());
  });

  it('loads no file and no address the mail names', async () => {
    let asked = 0;
    const page = createServer((_, answer) => {
      asked++;
      answer.end('from the page');
    });
    await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
    const { port } = page.address() as { port: number };
    // No caller gives anything but words. What the package would do with this is what is asked here.
    for (const names of [{ path: __filename }, { href: `http://127.0.0.1:${port}/` }])
      expect(await failure(send({ ...lunch, text: names as unknown as string }))).toBeInstanceOf(NotDone);
    page.close();
    expect(asked).toBe(0);
    expect(server.box.sent).toEqual([]);
  });

  it('is certain that nothing went out when everybody was refused', async () => {
    server.box.refuses.add('ana@example.com').add('bo@example.org');
    const e = await failure(send());
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('The mail server refused ana@example.com and bo@example.org: 550 5.1.1 No such user.');
    expect(server.box.sent).toEqual([]);
  });

  it('says so of one, and without PIPELINING too', async () => {
    server.box.extensions = ['AUTH PLAIN'];
    server.box.refuses.add('ana@example.com');
    const e = await failure(send({ ...lunch, cc: [] }));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('The mail server refused ana@example.com: 550 5.1.1 No such user.');
  });

  it('sends to the rest when one of two is refused, and names that one', async () => {
    server.box.refuses.add('bo@example.org');
    expect(await send()).toEqual({ refused: ['bo@example.org'] });
    expect(server.box.sent.map((s) => s.to)).toEqual([['ana@example.com']]);
  });

  it("can't tell when the line drops after the text", async () => {
    server.box.dropAfterData = true;
    const e = await failure(send());
    expect(e).not.toBeInstanceOf(NotDone);
    expect(e.message).toBe(
      "The connection broke after the mail was handed over. Quail can't tell whether the server took it.",
    );
    expect(server.box.sent).toHaveLength(1);
  });

  it.each([
    ['with', ['PIPELINING', 'AUTH PLAIN']],
    ['without', ['AUTH PLAIN']],
  ] as const)('is certain when it drops before the text, %s PIPELINING', async (_, extensions) => {
    server.box.extensions = [...extensions];
    server.box.dropAtData = true;
    const e = await failure(send());
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('The connection to the mail server broke. Nothing was sent.');
    expect(server.box.sent).toEqual([]);
  });

  it('is certain when the server answers the text with a no', async () => {
    server.box.toText = '554 5.7.1 Looks\u001b[31m like spam';
    const e = await failure(send());
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('The mail server refused the mail: 554 5.7.1 Looks like spam.');
  });

  it("can't tell when the server says at the text that it is going away", async () => {
    server.box.toText = '421 4.4.2 Timeout, closing';
    expect(await failure(send())).not.toBeInstanceOf(NotDone);
  });

  it('says that a mail is too big, which the package tells by itself before it asks', async () => {
    server.box.extensions = [...server.box.extensions, 'SIZE 300'];
    const e = await failure(send({ ...lunch, text: 'x'.repeat(1000) }));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('This mail is larger than your mail server takes. Nothing was sent.');
    expect(server.box.askedToSend.join('\n')).not.toMatch(/MAIL|DATA/);
  });

  it('knows a no from a line that dropped', () => {
    expect(notTaken({ command: 'DATA', responseCode: 550 }, true)).toBe(true);
    expect(notTaken({ command: 'DATA', responseCode: 452 }, true)).toBe(true);
    expect(notTaken({ command: 'DATA', responseCode: 421 }, true)).toBe(false);
    expect(notTaken({ command: 'DATA', responseCode: 250 }, true)).toBe(false);
    expect(notTaken({ command: 'CONN', responseCode: 554 }, true)).toBe(false);
    expect(notTaken(undefined, true)).toBe(false);
    expect(notTaken(undefined, false)).toBe(true);
  });

  it('is certain when the server is not there', async () => {
    const outbox = await openOutbox(server.account);
    await server.close();
    const e = await failure(outbox.send(lunch, still));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe("Quail couldn't reach the mail server. Nothing was sent.");
    server = await startMailServer();
  });

  it('is certain when the password is refused, and says what to do', async () => {
    server.box.password = 'another';
    const e = await failure(send());
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe("The mail server didn't take the password. Run quail mail setup again.");
  });

  it('is certain when there is no password', async () => {
    rmSync(mailPasswordPath());
    const e = await failure(openOutbox(server.account));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('Quail has no password for your mail. Run quail mail setup.');
  });

  it('stops when told to: certain before the text, and not after it', async () => {
    const before = await failure(send(lunch, AbortSignal.abort()));
    expect(before).toBeInstanceOf(NotDone);
    expect(server.box.askedToSend).toEqual([]);

    server.box.toText = '';
    const stop = new AbortController();
    const sending = failure(send(lunch, stop.signal));
    await expect.poll(() => server.box.sent.length).toBe(1);
    stop.abort();
    expect(await sending).not.toBeInstanceOf(NotDone);
  });

  it.each([
    [{ to: ['ana@example.com\r\nRCPT TO:<eve@example.com>'] }, 'address'],
    [{ to: ['ana@example.com, eve@example.com'] }, 'address'],
    [{ to: ['Ana <ana@example.com>'] }, 'address'],
    [{ cc: ['änna@example.com'] }, 'address'],
    [{ to: [], cc: [] }, 'nobody'],
    [{ subject: 'Lunch\r\nBcc: eve@example.com' }, 'subject'],
    [{ messageId: 'x@example.com>\r\nBcc: <eve@example.com' }, 'id'],
    [{ inReplyTo: 'a b@example.com' }, 'id'],
    [{ references: ['<a@example.com>'] }, 'id'],
  ] as [Partial<OutgoingMail>, string][])('refuses %o without connecting', async (wrong) => {
    expect(await failure(send({ ...lunch, ...wrong }))).toBeInstanceOf(NotDone);
    expect(server.box.askedToSend).toEqual([]);
  });

  it('signs in to send with the address where the server takes no shorter name, as iCloud does', async () => {
    const outbox = await openOutbox({ ...server.account, user: 'me' });
    expect(await outbox.send(lunch, still)).toEqual({ refused: [] });
  });

  it('and with the shorter name where it takes no address', async () => {
    server.box.toSend = { user: 'me' };
    expect(await send()).toEqual({ refused: [] });
    server.box.toSend = { password: 'another' };
    server.box.askedToSend.length = 0;
    await failure(send());
    // No third try: servers lock an account that is asked too often.
    expect(server.box.askedToSend.filter((c) => c.startsWith('AUTH'))).toHaveLength(2);
  });
});

it('tries another name for a refused password alone', async () => {
  server.box.noSending = '454 4.7.0 Try later';
  const outbox = await openOutbox({ ...server.account, user: 'me' });
  expect((await failure(outbox.send(lunch, still))).message).toBe(
    "Quail couldn't reach the mail server. Nothing was sent.",
  );
  expect(server.box.askedToSend.filter((c) => c.startsWith('AUTH'))).toHaveLength(1);
});

describe('Sent and Drafts', () => {
  const outbox = () => openOutbox(server.account);
  const box = (path: string) => server.box.box(path) as NonNullable<ReturnType<typeof server.box.box>>;
  const rawIn = (path: string) => box(path).mails.map((k) => k.raw?.toString());

  it('keeps in Sent the very bytes that went out, read, and finds them there', async () => {
    const out = await outbox();
    expect(await out.inSent(lunch.messageId)).toBe(false);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-27T10:00:00Z') });
    await out.send(lunch, still);
    vi.setSystemTime(new Date('2026-12-27T10:00:30Z')); // Written anew, it would have another date.
    await out.append('sent', lunch);
    vi.useRealTimers();
    expect(rawIn('Sent')).toEqual([server.box.sent[0].raw]);
    expect([...box('Sent').mails[0].flags]).toEqual(['\\Seen']);
    expect(await out.inSent(lunch.messageId)).toBe(true);
  });

  it('is not fooled by an id that only contains the other', async () => {
    box('Sent').add({ from: 'me@example.com', subject: 'x', headers: [['Message-ID', `<x${lunch.messageId}>`]] });
    expect(await (await outbox()).inSent(lunch.messageId)).toBe(false);
  });

  it('leaves Sent to Gmail, which fills it itself', async () => {
    server.box.asGmail();
    const out = await outbox();
    await out.send(lunch, still);
    await out.append('sent', lunch);
    expect(box('[Gmail]/Sent Mail').mails).toHaveLength(1);
    expect(await out.inSent(lunch.messageId)).toBe(true);
  });

  it('never says that nothing happened of a mail that is out: Sent alone failed', async () => {
    const out = await outbox();
    await out.send(lunch, still);
    server.box.password = 'another';
    expect(await failure(out.append('sent', lunch))).not.toBeInstanceOf(NotDone);
    expect(await failure(out.inSent(lunch.messageId))).not.toBeInstanceOf(NotDone);
  });

  it("doesn't take it for not sent when it can't look: no Sent folder, or no answer to the search", async () => {
    const out = await outbox();
    server.box.refusesCommand = 'SEARCH';
    const unanswered = await failure(out.inSent(lunch.messageId));
    expect(unanswered).not.toBeInstanceOf(NotDone);
    server.box.refusesCommand = undefined;

    // Somebody else's folder of that name is not where quail's mails go.
    server.box.boxes = [...server.box.boxes.filter((b) => b.path !== 'Sent'), new FakeBox('Work/Sent')];
    const nowhere = await failure(out.inSent(lunch.messageId));
    expect(nowhere).not.toBeInstanceOf(NotDone);
    expect(nowhere.message).toBe(
      "Your mail server has no folder for sent mail, so quail can't tell whether this one went out before.",
    );
    expect((await failure(out.append('sent', lunch))).message).toBe('Your mail server has no folder for sent mail.');
    expect(box('Work/Sent').mails).toEqual([]);
  });

  it.each<[string, Partial<FakeMailbox>]>([
    ['the server looked through the newest alone', { atMost: { SEARCH: 3 } }],
    ['a number in the answer is damaged', { toSearch: 'SEARCH x1' }],
    ['the answer cannot be read', { toSearch: 'SEARCH 1(' }],
    ['the search has an OK and no answer', { toSearch: '' }],
    ['it found one that it then did not show', { toSearch: 'SEARCH 99' }],
  ])("doesn't take it for not sent, nor a draft for gone, when %s", async (_, behaves) => {
    const out = await outbox();
    for (const folder of ['sent', 'drafts'] as const) await out.append(folder, lunch);
    for (const path of ['Sent', 'Drafts'])
      for (let i = 0; i < 5; i++) box(path).add({ from: 'me@example.com', subject: 'Another' });
    expect(await out.inSent(lunch.messageId)).toBe(true);
    Object.assign(server.box, behaves);
    expect(await failure(out.inSent(lunch.messageId))).not.toBeInstanceOf(NotDone);
    expect(await failure(out.removeDraft(lunch.messageId))).toBeInstanceOf(NotDone);
    expect(box('Drafts').mails).toHaveLength(6);
  });

  it("doesn't take news of a mail's flags for the mail it asked for", async () => {
    const out = await outbox();
    await out.append('sent', lunch);
    const flagsAlone = [{ seq: 1, uid: 1, flags: new Set(['\\Seen']) }];
    vi.spyOn(ImapFlow.prototype, 'fetchAll').mockResolvedValue(flagsAlone);
    expect(await failure(out.inSent(lunch.messageId))).not.toBeInstanceOf(NotDone);
  });

  it('leaves both of two drafts with one id when the server shows only one of them', async () => {
    const out = await outbox();
    await out.append('drafts', lunch);
    await out.append('drafts', lunch);
    server.box.atMost = { FETCH: 1 };
    expect(await failure(out.removeDraft(lunch.messageId))).toBeInstanceOf(NotDone);
    expect(box('Drafts').mails).toHaveLength(2);
  });

  it('leaves a draft and takes it back to the bin, once', async () => {
    const out = await outbox();
    await out.append('drafts', lunch);
    expect([...box('Drafts').mails[0].flags]).toEqual(['\\Draft', '\\Seen']);
    expect(headerIn(rawIn('Drafts')[0] ?? '', 'Subject')).toBe('=?UTF-8?Q?Re=3A_Lunch_p=C3=A5_fredag?=');
    expect(server.box.sent).toEqual([]);
    expect(await out.removeDraft(lunch.messageId)).toBe('removed');
    expect(box('Drafts').mails).toEqual([]);
    expect(box('Trash').ids()).toEqual([lunch.messageId]);
    expect(await out.removeDraft(lunch.messageId)).toBe('gone');
  });

  it('leaves a draft alone that the owner changed, whether the mark in it stayed in it or not', async () => {
    const out = await outbox();
    for (const change of [
      (raw: string) => raw.replace('Friday', 'Monday'),
      (raw: string) => raw.replace('To: ana@example.com', 'To: cat@example.com'),
      (raw: string) => raw.replace(/^X-Draft-Check:.*\r\n/m, ''),
    ]) {
      await out.append('drafts', lunch);
      const [mail] = box('Drafts').mails;
      box('Drafts').mails = [];
      box('Drafts').save(Buffer.from(change(mail.raw?.toString() ?? '')), ['\\Draft']);
      expect(box('Drafts').mails[0].raw).not.toEqual(mail.raw);
      expect(await out.removeDraft(lunch.messageId)).toBe('changed');
      expect(box('Drafts').mails).toHaveLength(1);
      box('Drafts').mails = [];
    }
  });

  it('leaves both of two drafts with one id when only one of them is as quail left it', async () => {
    const out = await outbox();
    await out.append('drafts', lunch);
    const changed = rawIn('Drafts')[0]?.replace('Friday', 'Monday') ?? '';
    box('Drafts').save(Buffer.from(changed), ['\\Draft']);
    expect(await out.removeDraft(lunch.messageId)).toBe('changed');
    expect(box('Drafts').mails).toHaveLength(2);
  });

  it('puts the mark in no mail that is sent', async () => {
    const out = await outbox();
    await out.append('drafts', lunch);
    await out.send(lunch, still);
    expect(rawIn('Drafts')[0]).toMatch(/^X-Draft-Check: [0-9a-f]{64}\r\n/m);
    expect(server.box.sent[0].raw).not.toMatch(/quail/i);
  });

  it('deletes a draft where there is no bin, and nothing else with it', async () => {
    server.box.boxes = server.box.boxes.filter((b) => b.path !== 'Trash');
    const out = await outbox();
    const other = { from: 'me@example.com', subject: 'Deleted by the owner, not yet gone' };
    box('Drafts').add(other);
    box('Drafts').mails[0].flags.add('\\Deleted');
    await out.append('drafts', lunch);

    server.box.capabilities = ['IMAP4rev1', 'MOVE'];
    const e = await failure(out.removeDraft(lunch.messageId));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe("Your mail server can't delete one mail alone, so quail leaves the draft where it is.");
    expect(box('Drafts').mails).toHaveLength(2);

    server.box.capabilities = ['IMAP4rev1', 'UIDPLUS'];
    expect(await out.removeDraft(lunch.messageId)).toBe('removed');
    expect(box('Drafts').mails).toHaveLength(1);
    expect(box('Drafts').ids()).not.toContain(lunch.messageId);
  });

  it('is certain when the server says no to a draft', async () => {
    server.box.refusesCommand = 'APPEND';
    const e = await failure((await outbox()).append('drafts', lunch));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe("The mail server didn't keep the mail: not today.");
  });

  it("can't tell when the line drops at a draft, nor when the package gives no answer", async () => {
    server.box.dropAtCommand = 'APPEND';
    expect(await failure((await outbox()).append('drafts', lunch))).not.toBeInstanceOf(NotDone);
    server.box.dropAtCommand = undefined;
    const none = vi.spyOn(ImapFlow.prototype, 'append').mockResolvedValue(false);
    expect((await failure((await outbox()).append('drafts', lunch))).message).toMatch(/Quail can't tell/);
    none.mockRestore();
  });

  it('is certain that a draft is too big, which the package tells by itself before it asks', async () => {
    server.box.capabilities.push('APPENDLIMIT=300');
    const e = await failure((await outbox()).append('drafts', { ...lunch, text: 'x'.repeat(1000) }));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('This mail is larger than your mail server takes. Nothing was saved.');
    expect(server.box.asked.join('\n')).not.toMatch(/APPEND/);
  });

  it('takes no bin inside another folder for the bin', async () => {
    server.box.boxes = [...server.box.boxes.filter((b) => b.path !== 'Trash'), new FakeBox('Receipts/Bin')];
    const out = await outbox();
    await out.append('drafts', lunch);
    expect(await out.removeDraft(lunch.messageId)).toBe('removed');
    expect(box('Drafts').mails).toEqual([]);
    expect(box('Receipts/Bin').mails).toEqual([]);
  });

  it('says when there is no Drafts folder', async () => {
    server.box.boxes = [...server.box.boxes.filter((b) => b.path !== 'Drafts'), new FakeBox('Work/Drafts')];
    const e = await failure((await outbox()).append('drafts', lunch));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('Your mail server has no folder for drafts.');
    // Nor is the draft gone because quail can't find where drafts are.
    const removing = await failure((await outbox()).removeDraft(lunch.messageId));
    expect(removing).toBeInstanceOf(NotDone);
    expect(removing.message).toBe('Your mail server has no folder for drafts.');
  });
});

describe('putting away', () => {
  const box = (path: string) => server.box.box(path) as NonNullable<ReturnType<typeof server.box.box>>;
  const arrives = (subject: string, from = 'news@shop.example') => server.box.arrives({ from, subject });
  /**
   * The sender of each mail at the server by its id, the first one found, as quail's rows would have it. These tests are
   * about the IMAP side; test/mail-put-away.test.ts gives the senders from the rows.
   */
  const sendersAt = (): Map<string, string> => {
    const senders = new Map<string, string>();
    for (const b of server.box.boxes)
      for (const [i, id] of b.ids().entries()) {
        const from = b.mails[i].headers.find(([name]) => name.toLowerCase() === 'from')?.[1] ?? '';
        const address = /([^<>\s]+@[^<>\s]+)>?\s*$/.exec(from)?.[1]?.toLowerCase() ?? '';
        if (!senders.has(id)) senders.set(id, address);
      }
    return senders;
  };
  const outbox = async () => {
    const out = await openOutbox(server.account);
    return {
      ...out,
      file: (ids: readonly string[], to: Parameters<Outbox['file']>[1]) => out.file(ids, to, { from: sendersAt() }),
      label: (ids: readonly string[], name: string, on: boolean) => out.label(ids, name, on, { from: sendersAt() }),
    };
  };
  /** Every move quail asked for, by the folder it was to. */
  const movedTo = () => server.box.asked.flatMap((c) => /^UID MOVE \S+ (.*)$/.exec(c)?.[1] ?? []);

  it.each(['another server', 'Gmail'])('archives and brings back, and tells what was so before: %s', async (which) => {
    if (which === 'Gmail') server.box.asGmail('Archive'); // Only a label there, whatever it is called.
    const archive = which === 'Gmail' ? '[Gmail]/All Mail' : 'Archive';
    const [a, b, c] = [arrives('a'), arrives('b'), arrives('c')];
    const out = await outbox();
    expect(await out.file([a], 'archive')).toEqual({ done: [a], already: [] });
    expect(await out.file([a, b, 'nobody@example.com'], 'archive')).toEqual({ done: [b], already: [a] });
    expect(box('INBOX').ids()).toEqual([c]);
    expect(box(archive).ids()).toEqual(expect.arrayContaining([a, b]));
    expect(movedTo()).toEqual([archive, archive]);
    if (which === 'Gmail') expect(box('Archive').ids()).toEqual([]);
    expect(await out.file([a, b, c], 'inbox')).toEqual({ done: [a, b], already: [c] });
    expect(box('INBOX').ids().sort()).toEqual([a, b, c].sort());
    expect(await out.file([a, b], 'inbox')).toEqual({ done: [], already: [a, b] });
    if (which === 'Gmail') expect(box(archive).ids().sort()).toEqual([a, b, c].sort());
  });

  it.each(['Archive', 'Archives', 'Work/Archive'])(
    "finds what is only in Gmail's All Mail, whatever is labelled %s",
    async (own) => {
      server.box.asGmail(own, 'Receipts');
      const [a, b] = [arrives('a'), arrives('b')];
      box('INBOX').take(box('INBOX').mails[1].uid);
      const out = await outbox();
      expect(await out.file([a, b], 'archive')).toEqual({ done: [a], already: [b] });
      expect(await out.file([b], 'read')).toEqual({ done: [b], already: [] });
      expect(await out.label([a, b], 'Receipts', true)).toEqual({ done: [a, b], already: [] });
      expect(await out.label([a], own, true)).toEqual({ done: [a], already: [] });
      expect(box('[Gmail]/All Mail').mails.map((k) => [...k.labels])).toEqual([['Receipts', own], ['Receipts']]);
    },
  );

  it.each([
    ['at the top', 'Archive', '', '/'],
    ['at the top, where each folder starts with INBOX', 'INBOX.Archive', 'INBOX.', '.'],
  ])('goes by the name where the server marks no archive: %s', async (_, archive, prefix, delimiter) => {
    const others = ['Clients', 'Clients/Smith', 'Clients/Smith/Archive'].map(
      (p) => prefix + p.replaceAll('/', delimiter),
    );
    server.box.capabilities.push('NAMESPACE');
    server.box.namespace = { prefix, delimiter };
    server.box.boxes = [new FakeBox('INBOX'), ...[...others, archive].map((path) => new FakeBox(path))];
    const a = arrives('a');
    expect(await (await outbox()).file([a], 'archive')).toEqual({ done: [a], already: [] });
    expect(box(archive).ids()).toEqual([a]);

    // One inside another folder is the owner's.
    server.box.boxes = server.box.boxes.filter((b) => b.path !== archive);
    const b = arrives('b');
    const e = await failure((await outbox()).file([b], 'archive'));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('Your mail server has no archive.');
    expect(await (await outbox()).label([b], others[2], true)).toEqual({ done: [b], already: [] });
  });

  it('marks read and unread, in the Inbox and in the archive', async () => {
    const [a, b] = [arrives('a'), arrives('b')];
    const out = await outbox();
    await out.file([b], 'archive');
    box('INBOX').read(box('INBOX').mails[0].uid);
    expect(await out.file([a, b], 'read')).toEqual({ done: [b], already: [a] });
    expect([...box('Archive').mails[0].flags]).toEqual(['\\Seen']);
    expect(await out.file([a, b], 'unread')).toEqual({ done: [a, b], already: [] });
    expect([...box('INBOX').mails[0].flags]).toEqual([]);
  });

  it('goes by the copy in the Inbox where one is in the archive too', async () => {
    const [id, headers] = ['two@example.com', [['Message-ID', '<two@example.com>']] as [string, string][]];
    for (const path of ['INBOX', 'Archive']) box(path).add({ from: 'list@example.com', subject: 'Twice', headers });
    box('Archive').read(1);
    expect(await (await outbox()).file([id], 'read')).toEqual({ done: [id], already: [] });
    expect([...box('INBOX').mails[0].flags]).toEqual(['\\Seen']);
  });

  it('labels in Gmail, where the mail stays, and takes it back', async () => {
    server.box.asGmail('Receipts', 'Två ord');
    const [a, b] = [arrives('a'), arrives('b')];
    const out = await outbox();
    expect(await out.label([a], 'Receipts', true)).toEqual({ done: [a], already: [] });
    expect(await out.label([a, b, 'nobody@example.com'], 'Receipts', true)).toEqual({ done: [b], already: [a] });
    expect(box('INBOX').ids()).toEqual([a, b]);
    expect([...box('INBOX').mails[0].labels]).toEqual(['Receipts']);
    expect(await out.label([a], 'Receipts', false)).toEqual({ done: [a], already: [] });
    expect(await out.label([a], 'Receipts', false)).toEqual({ done: [], already: [a] });
    expect([...box('INBOX').mails[0].labels]).toEqual([]);
  });

  it('moves to the folder of that name elsewhere, and back', async () => {
    server.box.boxes.push(new FakeBox('Receipts'));
    const [a, b] = [arrives('a'), arrives('b')];
    const out = await outbox();
    expect(await out.label([a], 'Receipts', true)).toEqual({ done: [a], already: [] });
    expect(await out.label([a, b], 'Receipts', true)).toEqual({ done: [b], already: [a] });
    expect(box('Receipts').ids()).toEqual([a, b]);
    expect(await out.label([a, b], 'Receipts', false)).toEqual({ done: [a, b], already: [] });
    expect(await out.label([a], 'Receipts', false)).toEqual({ done: [], already: [a] });
  });

  it.each(['Reciepts', 'Trash', 'INBOX', 'Sent', ''])(
    'makes no folder and uses none of the mail program: %j',
    async (name) => {
      const a = arrives('a');
      const e = await failure((await outbox()).label([a], name, true));
      expect(e).toBeInstanceOf(NotDone);
      expect(box('INBOX').ids()).toEqual([a]);
    },
  );

  it.each(['[Gmail]/Important', '[Gmail]', 'Work'])('nor one that is no label: %s', async (name) => {
    server.box.asGmail('[Gmail]/Important');
    server.box.boxes.push(new FakeBox('[Gmail]', '\\Noselect'), new FakeBox('Work', '\\Noselect'));
    const a = arrives('a');
    const e = await failure((await outbox()).label([a], name, true));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe(`There is no label "${name}" in your mail.`);
  });

  it('takes a folder of all mails for the archive in Gmail alone', async () => {
    server.box.boxes.push(new FakeBox('Everything', '\\All'));
    await (await outbox()).file([arrives('a')], 'archive');
    expect(movedTo()).toEqual(['Archive']);
  });

  it('says so when there is no archive', async () => {
    server.box.boxes = [
      ...server.box.boxes.filter((b) => b.path !== 'Archive'),
      new FakeBox('Everything', '\\All'), // Out of one of these a mail doesn't come back.
    ];
    const a = arrives('a');
    const e = await failure((await outbox()).file([a], 'archive'));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe('Your mail server has no archive.');
    expect(await (await outbox()).file([a], 'read')).toEqual({ done: [a], already: [] });

    server.box.asGmail('Receipts');
    server.box.boxes = server.box.boxes.filter((b) => b.use !== '\\All');
    const out = await outbox();
    for (const ask of [() => out.label([a], 'Receipts', true), () => out.file([a], 'archive')]) {
      const other = await failure(ask());
      expect(other).toBeInstanceOf(NotDone);
      expect(other.message).toMatch(/All Mail/);
    }
  });

  it('passes over an id that is none, and one that only contains the other', async () => {
    const a = arrives('a');
    const headers: [string, string][] = [['Message-ID', `<x${a}>`]];
    const longer = server.box.arrives({ from: 'news@shop.example', subject: 'b', headers });
    const out = await outbox();
    expect(await out.file([a, 'a b\r\nA1 LOGOUT', '<', ''], 'archive')).toEqual({ done: [a], already: [] });
    expect(box('INBOX').ids()).toEqual([longer]);
  });

  it("doesn't take a search without an answer for a mail that isn't there", async () => {
    const a = arrives('a');
    server.box.refusesCommand = 'SEARCH';
    for (const to of ['archive', 'read'] as const)
      expect(await failure((await outbox()).file([a], to)), to).toBeInstanceOf(NotDone);
  });

  it('is certain when the line drops before it asked for a change, and not after', async () => {
    const a = arrives('a');
    server.box.dropAtCommand = 'SEARCH';
    const before = await failure((await outbox()).file([a], 'archive'));
    expect(before).toBeInstanceOf(NotDone);
    expect(before.message).toBe(
      'The mail server gave no clear answer before quail asked it to change anything. Nothing was changed.',
    );
    for (const command of ['MOVE', 'STORE']) {
      server.box.dropAtCommand = command;
      const after = await failure((await outbox()).file([a], command === 'MOVE' ? 'archive' : 'read'));
      expect(after).not.toBeInstanceOf(NotDone);
      expect(after.message).toMatch(/Quail can't tell/);
    }
  });

  it.each([
    ['MOVE', 'archive'],
    ['STORE', 'read'],
  ] as const)("can't tell when the server did a part of a %s", async (command, to) => {
    const ids = [arrives('a'), arrives('b')];
    server.box.atMost = { [command]: 1 };
    const e = await failure((await outbox()).file(ids, to));
    expect(e).not.toBeInstanceOf(NotDone);
    expect(e.message).toMatch(/Quail can't tell/);
  });

  it("can't tell when one mail is marked and the line drops before the next folder", async () => {
    const [a, b] = [arrives('a'), arrives('b')];
    const out = await outbox();
    await out.file([b], 'archive');
    const add = ImapFlow.prototype.messageFlagsAdd;
    vi.spyOn(ImapFlow.prototype, 'messageFlagsAdd').mockImplementation(async function (this: ImapFlow, ...of) {
      const isMarked = await add.apply(this, of);
      server.box.dropAtCommand = 'SELECT';
      return isMarked;
    });
    const e = await failure(out.file([a, b], 'read'));
    expect([...box('INBOX').mails[0].flags]).toEqual(['\\Seen']);
    expect([...box('Archive').mails[0].flags]).toEqual([]);
    expect(e).not.toBeInstanceOf(NotDone);
    expect(e.message).toMatch(/Quail can't tell/);
  });

  it('leaves mails alone that share an id and come from two senders', async () => {
    const id = 'same@bank.example';
    const headers: [string, string][] = [['Message-ID', `<${id}>`]];
    server.box.arrives({ from: 'alerts@bank.example', subject: 'Warning', headers });
    server.box.arrives({ from: 'news@shop.example', subject: 'Offer', headers });
    const out = await outbox();
    for (const to of ['archive', 'read'] as const)
      expect(await out.file([id], to)).toEqual({ done: [], already: [], unclear: [id] });
    expect(box('INBOX').ids()).toEqual([id, id]);
    expect(box('INBOX').mails.flatMap((k) => [...k.flags])).toEqual([]);
  });

  it.each(['INBOX', 'Archive'])('also when one of the two is in the other folder: the bank in %s', async (folder) => {
    const id = 'same@bank.example';
    const headers: [string, string][] = [['Message-ID', `<${id}>`]];
    box(folder).add({ from: 'alerts@bank.example', subject: 'Warning', headers });
    box(folder === 'INBOX' ? 'Archive' : 'INBOX').add({ from: 'news@shop.example', subject: 'Offer', headers });
    const out = await outbox();
    for (const to of ['archive', 'inbox', 'read'] as const)
      expect(await out.file([id], to), to).toEqual({ done: [], already: [], unclear: [id] });
    expect([box('INBOX').ids(), box('Archive').ids()]).toEqual([[id], [id]]);
    expect([...box('INBOX').mails, ...box('Archive').mails].flatMap((k) => [...k.flags])).toEqual([]);
  });

  it('leaves alone two mails with one id in one folder, from one sender too', async () => {
    const mail = {
      from: 'list@example.com',
      subject: 'Twice',
      headers: [['Message-ID', '<two@example.com>']] as [string, string][],
    };
    server.box.arrives(mail);
    server.box.arrives(mail);
    const out = await outbox();
    for (const to of ['archive', 'read'] as const)
      expect(await out.file(['two@example.com'], to)).toEqual({ done: [], already: [], unclear: ['two@example.com'] });
    expect(box('INBOX').ids()).toEqual(['two@example.com', 'two@example.com']);
    expect(box('INBOX').mails.flatMap((k) => [...k.flags])).toEqual([]);
  });

  it('leaves alone a mail whose sender can’t be read, or that quail knows of no sender for', async () => {
    const headers: [string, string][] = [['Message-ID', '<nobody@example.com>']];
    server.box.arrives({ from: '', subject: 'No From', headers });
    const out = await openOutbox(server.account);
    for (const from of ['', 'news@shop.example'])
      expect(
        await out.file(['nobody@example.com'], 'archive', { from: new Map([['nobody@example.com', from]]) }),
      ).toEqual({ done: [], already: [], unclear: ['nobody@example.com'] });
    const a = arrives('a');
    expect(await out.file([a], 'archive', { from: new Map() })).toEqual({ done: [], already: [], unclear: [a] });
    expect(box('INBOX').ids()).toEqual(['nobody@example.com', a]);
  });

  it.each([
    ['UIDPLUS', ['IMAP4rev1', 'UIDPLUS']],
    ['nothing', ['IMAP4rev1']],
  ])('moves nothing where the server can only move by deleting, with %s', async (_, capabilities) => {
    server.box.capabilities = capabilities;
    const [a, b] = [arrives('a'), arrives('b')];
    box('INBOX').mails[1].flags.add('\\Deleted'); // The owner's, in a program that keeps them until it is told to.
    server.box.boxes.push(new FakeBox('Receipts'));
    const out = await outbox();
    for (const ask of [() => out.file([a], 'archive'), () => out.label([a], 'Receipts', true)]) {
      const e = await failure(ask());
      expect(e).toBeInstanceOf(NotDone);
      expect(e.message).toBe("Your mail server can't move mail without deleting it, so quail leaves it where it is.");
    }
    expect(box('INBOX').ids()).toEqual([a, b]);
    expect(box('Archive').ids()).toEqual([]);
    expect(server.box.asked.filter((c) => /\\Deleted|EXPUNGE|COPY/i.test(c))).toEqual([]);
  });

  it("can't tell when the server fails at the move", async () => {
    const a = arrives('a');
    server.box.refusesCommand = 'MOVE';
    expect(await failure((await outbox()).file([a], 'archive'))).not.toBeInstanceOf(NotDone);
  });

  it('is certain when it never got in, and lets nothing of the password out', async () => {
    server.box.password = 'another';
    server.box.noEntry = `[AUTHENTICATIONFAILED] ${server.password} is wrong`;
    const e = await failure((await outbox()).file(['a@example.com'], 'read'));
    expect(e).toBeInstanceOf(NotDone);
    expect(e.message).toBe("The mail server didn't take the password. Run quail mail setup again.");
  });

  it('outlives a network that goes away in the middle', async () => {
    server.box.silentAtCommand = 'SEARCH';
    const filing = failure((await outbox()).file(['a@example.com'], 'read'));
    await expect.poll(() => server.box.asked.some((c) => c.includes('SEARCH'))).toBe(true);
    server.cut();
    expect(await filing).toBeInstanceOf(NotDone);
  });

  it('hangs up after each thing', async () => {
    const out = await outbox();
    await out.file([arrives('a')], 'read');
    await out.inSent('a@example.com');
    expect(server.box.asked.filter((c) => c === 'LOGOUT')).toHaveLength(2);
  });
});

describe('the shape of an id', () => {
  // The mail tool can't load send.ts (test/layering.test.ts), so it has a copy, to refuse on the card what this refuses.
  it.each([
    'lunch-1@example.com',
    'a@b',
    'CAF=x+y/z@mail.gmail.com',
    'x'.repeat(250),
    'ab',
    'x'.repeat(251),
    'a b@example.com',
    '<a@example.com>',
    'a@example.com>\r\nBcc: <eve@example.com',
    'a\tb@example.com',
    'a\u0000b@example.com',
    'ä@example.com',
    '',
  ])('is the same for the mail tool as for sending: %j', (id) => {
    expect(MESSAGE_ID.test(id)).toBe(ID.test(id));
  });
});
