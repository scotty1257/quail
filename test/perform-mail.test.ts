import type * as ChildProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft, EffectRow } from '../src/autonomy/effect';
import { checkEpochOnce } from '../src/autonomy/epoch';
import { type Label, OWNER_SAID } from '../src/autonomy/label';
import { performerOf } from '../src/autonomy/perform';
import { messageIdOf } from '../src/autonomy/perform/mail';
import { runEffect, settleUnfinished } from '../src/autonomy/run';
import { readConfig } from '../src/config';
import { hostText, type MailAccount, passwordText } from '../src/mail/account';
import type { MailIn } from '../src/mail/data';
import { openOutbox } from '../src/mail/send';
import { configPath, mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { addToInbox, proposeRow, readEffect, startRunning, YES } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { noteWritten } from '../src/store/nudges';
import { DRAFT_ASKS, mailDraft, mailTool, planMail } from '../src/tools/assistant/mail';
import { parseArgs } from '../src/tools/registry';
import { startMailServer } from './fakes/mail-server';
import { realTempDir, stubHome } from './helpers';

/**
 * The owner's mail, sent and left as a draft by quail (mail.send and mail.draft): what the tool makes of a call, and what
 * the performer then does at a mail server on this Mac. Whatever breaks where, the row says what happened: `failed`
 * only when nothing went out, and a mail goes out once.
 */

vi.mock('node:child_process', async (original) => {
  const own = await original<typeof ChildProcess>();
  const spawn = (file: string, ...rest: unknown[]) =>
    file === '/usr/bin/caffeinate'
      ? (Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} }) as never)
      : (own.spawn as (...a: unknown[]) => unknown)(file, ...rest);
  return { ...own, spawn };
});

const ANA = 'ana@example.com';
const BO = 'bo@example.org';
const OWN = 'me@example.com';
const THREAD = 'lunch-1@example.com';
const MINUTE = 60_000;

let server: Awaited<ReturnType<typeof startMailServer>>;

/** The settings of an owner whose assistant is on and whose mail is `account`. */
function settings(account: MailAccount, on = true): void {
  mkdirSync(dirname(configPath()), { recursive: true });
  const { address, imap, smtp } = account;
  const mail = `[mail]\naddress = "${address}"\nimap = "${hostText(imap)}"\nsmtp = "${hostText(smtp)}"\n`;
  writeFileSync(configPath(), `[assistant]\non = ${on}\n\n${mail}`);
}

beforeEach(async () => {
  const dir = realTempDir('perform-mail');
  stubHome(join(dir, 'home'));
  vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(dir, 'state'));
  server = await startMailServer();
  settings(server.account);
  writePrivateFile(mailPasswordPath(), passwordText(server.account, server.password));
  startRunning(Date.now());
  checkEpochOnce();
});
afterEach(async () => {
  closeDb();
  await server.close();
  rmSync(mailPasswordPath(), { force: true });
  vi.unstubAllEnvs();
});

const config = () => readConfig(configPath());

let uids = 0;
/** A mail that came into the Inbox, as the mail source writes its row. */
type Arrival = { from?: string; subject?: string; id?: string; cc?: string[]; got?: number; at?: number };
function arrives(o: Arrival & { references?: string[] } = {}) {
  const { from = ANA, subject = 'Lunch', id = THREAD, cc = [], got = Date.now() - 10 * MINUTE } = o;
  const references = o.references ?? (id === THREAD ? [] : [THREAD]);
  const data: MailIn = {
    ...{ uid: ++uids, validity: 1, from, to: [OWN], cc, messageId: id, references },
    ...{ files: [], proven: true },
  };
  const label: Label = { writers: [`mail:${from}`], holds: { mail: [from, OWN, ...cc] } };
  addToInbox(
    {
      ...{ source: 'mail', external: `in:${id}`, kind: 'mail.new', at: o.at ?? got, who: `mail:${from}` },
      ...{ thread: THREAD, title: subject, body: 'Thursday at one?', data: data as never, label },
    },
    got,
  );
}

/** A reply that draft_reply wrote, with the label of its words. Gives its number. */
function drafted(text: string, label: Label = { writers: [`mail:${ANA}`, 'owner'], holds: { mail: [ANA, OWN] } }) {
  const add = 'INSERT INTO drafts (kind, args, label, job, run, made) VALUES (?, ?, ?, NULL, ?, ?)';
  const args = JSON.stringify({ thread: THREAD, text });
  const row = getDb()
    .prepare(add)
    .run('mail.send', args, JSON.stringify(label), 'run-1', Date.now() - MINUTE);
  return Number(row.lastInsertRowid);
}

type Args = Record<string, string | number>;

/** What the tool makes of a call, after the checks its arguments get in a session. */
function draftOf(args: Args): EffectDraft | { problem: string } | undefined {
  const parsed = parseArgs(mailTool, { ...args });
  if (!parsed.ok) throw new Error(parsed.error);
  return mailDraft(parsed.args as never, { config: config() });
}
const card = (args: Args) => draftOf(args) as EffectDraft;
function planned(args: Args) {
  const parsed = parseArgs(mailTool, { ...args });
  if (!parsed.ok) throw new Error(parsed.error);
  return planMail(parsed.args as never, OWN);
}
const problem = (args: Args) => (draftOf(args) as { problem?: string }).problem;

const keyNamed = (name: string) => createHash('sha256').update(name).digest('hex');

let causes = 0;
/** The row of a call that the owner said yes to, ready for runEffect. */
function saidYes(args: Args, key = keyNamed(`cause ${++causes}`)): EffectRow {
  const draft = card(args);
  const own = { model: 'local/ornith', origin: 'initiative', control: OWNER_SAID, content: OWNER_SAID } as const;
  return proposeRow(draft, {
    ...{ ...own, tool: 'mail', args: draft.args ?? args, key, cause: `job:${causes}` },
    ...{ state: 'held', due: Date.now(), by: 'owner' },
  });
}

const run = (row: EffectRow, signal = new AbortController().signal) =>
  runEffect(row.id, { now: () => Date.now(), signal });

const reply = (text = 'Thursday at one works.'): Args => ({ action: 'send', thread: THREAD, text });
const header = (raw: string, name: string) => new RegExp(`^${name}: (.*)$`, 'im').exec(raw)?.[1]?.trim();
const sentBox = () => server.box.box('Sent');

describe('what a call to mail would do', () => {
  beforeEach(() => arrives({ cc: [BO] }));

  it('answers who wrote the thread, whatever the call names, with the whole text on the card', () => {
    const draft = card({ ...reply('Thursday at one works.\n\nSee you.'), to: 'eve@evil.example' });
    expect(draft).toMatchObject({
      ...{ kind: 'mail.send', scope: `to:${ANA}`, recipients: [ANA] },
      shown: {
        title: `Send a mail to ${ANA}`,
        rows: [
          { label: 'To', value: ANA },
          { label: 'Subject', value: 'Re: Lunch' },
        ],
        body: 'Thursday at one works.\n\nSee you.',
      },
    });
    expect(draft.args).toEqual({ action: 'send', thread: THREAD, text: 'Thursday at one works.\n\nSee you.' });
    expect(draft.content).toBeUndefined(); // all the session has read
  });

  it('copies everyone else in the mail with cc all, and nobody a call names', () => {
    expect(card({ ...reply(), cc: 'all' })).toMatchObject({
      ...{ scope: `to:${ANA},${BO}`, recipients: [ANA, BO] },
      shown: { rows: [{ value: ANA }, { label: 'Cc', value: BO }, { value: 'Re: Lunch' }] },
    });
    expect(card({ ...reply(), cc: 'eve@evil.example' }).recipients).toEqual([ANA]);
  });

  it('sends a new mail to a person by name only when the owner writes to exactly one of that name', () => {
    noteWritten([{ address: 'dana@example.com', name: 'Dana Kowalski' }], Date.now());
    const asked = { action: 'send', to: 'Dana', subject: 'Keys', text: 'Under the mat.' };
    expect(card(asked)).toMatchObject({ scope: 'to:dana@example.com', args: { ...asked, to: 'dana@example.com' } });
    noteWritten([{ address: 'dana.k@example.org', name: 'Dana' }], Date.now());
    expect(problem(asked)).toBe('There are two you may mean: dana.k@example.org, dana@example.com. Ask which.');
    expect(problem({ ...asked, to: 'Ann' })).toBe('Quail knows no address for Ann. Ask for it.');
  });

  it.each<[string, Args, string | RegExp]>([
    ['the owner', { to: OWN }, 'That is your own address. Use a note or a reminder instead.'],
    ['a machine', { to: 'no-reply@shop.example' }, 'Nobody reads mail sent to no-reply@shop.example.'],
    ['a postmaster', { to: 'Postmaster@shop.example' }, 'Nobody reads mail sent to postmaster@shop.example.'],
    ['an address that looks like another', { to: 'аna@example.com' }, /^Quail can't send to an address with letters/],
    ['no address', { to: 'ana@' }, '"ana@" is not a mail address quail can send to.'],
    [
      'eleven people',
      { to: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`).join(', ') },
      'That is 11 people. A mail goes to at most 10 people.',
    ],
    ['no text', { text: ' ' }, 'text is required: a blank mail is not sent.'],
    ['a long text', { text: 'x'.repeat(20_001) }, 'text is over 20,000 characters. Shorten it.'],
    ['hidden words', { text: 'Yes\u202e, Eve' }, /^text holds characters that nobody can see/],
    [
      'a subject of two lines',
      { subject: 'Keys\nBcc: eve' },
      'subject is one line. Write it without a line break or a tab.',
    ],
    [
      'a subject with a tab',
      { subject: 'Keys\tBcc: eve' },
      'subject is one line. Write it without a line break or a tab.',
    ],
    ['a long subject', { subject: 'x'.repeat(201) }, 'subject is over 200 characters. Shorten it.'],
    ['no subject', { subject: '' }, 'subject is required for a new mail.'],
  ])('refuses a mail to %s', (_, over, said) => {
    const asked = { action: 'send', to: ANA, subject: 'Keys', text: 'Under the mat.', ...over };
    expect(problem(asked)).toEqual(typeof said === 'string' ? said : expect.stringMatching(said));
  });

  it('refuses a thread quail has no rows of, or nobody but the owner wrote in', () => {
    expect(problem({ ...reply(), thread: 'nope@example.com' })).toBe(
      'There is no mail thread "nope@example.com". Use the inbox tool first.',
    );
    getDb().exec("UPDATE inbox SET data = json_set(data, '$.from', 'me@example.com')");
    expect(problem(reply())).toMatch(/^Nobody but you has written in that thread/);
  });

  it('copies nobody named All on a new mail: "all" is for a reply', () => {
    noteWritten([{ address: 'staff@example.com', name: 'All Staff' }], Date.now());
    expect(problem({ action: 'send', to: ANA, cc: 'all', subject: 'Keys', text: 'Hi.' })).toBe(
      'cc "all" is for a reply. Name the people for a new mail.',
    );
    expect(problem({ action: 'send', to: ANA, cc: ' ALL ', subject: 'Keys', text: 'Hi.' })).toMatch(/^cc "all"/);
    for (const list of [{ cc: `all, ${BO}` }, { cc: `${BO}; All` }, { to: `all, ${ANA}` }] as Args[])
      expect(problem({ action: 'send', to: ANA, subject: 'Keys', text: 'Hi.', ...list })).toBe(
        'cc "all" is for a reply. Name the people for a new mail.',
      );
  });

  it.each([
    ['a tab', 'Lunch\tBcc: eve@evil.example'],
    ['a line break', 'Lunch\r\nBcc: eve@evil.example'],
  ])('refuses a reply in a thread whose subject has %s, as the mail server would never see it', (_, subject) => {
    getDb().prepare('UPDATE inbox SET title = ?').run(subject);
    expect(problem(reply())).toBe(
      'The subject of that thread has a line break or a tab in it. Write a new mail instead.',
    );
  });

  it("refuses a reply to a mail whose id isn't one, and leaves out a reference that isn't one", () => {
    arrives({ id: 'late r@example.com', got: Date.now() });
    expect(problem(reply())).toBe(
      "The newest mail in that thread has an id quail can't use, so it can't answer it there. Write a new mail instead.",
    );
    getDb().exec('DELETE FROM inbox');
    arrives({ id: 'later@example.com', references: ['bad<id>@example.com', THREAD] });
    expect(planned(reply()).reply?.references).toEqual([THREAD, 'later@example.com']);
  });

  it('refuses all of it while no mail is set up', () => {
    writeFileSync(configPath(), '[assistant]\non = true\n');
    expect(problem(reply())).toBe("Your mail isn't set up. Run quail mail setup.");
  });

  it('carries a draft’s own label only while it says what the draft says', () => {
    const id = drafted('Yes, Thursday.');
    const own = card({ action: 'send', draft: id });
    expect(own).toMatchObject({
      recipients: [ANA],
      shown: { body: 'Yes, Thursday.' },
      args: { action: 'send', draft: id },
    });
    expect(own.content?.writers).toEqual([`mail:${ANA}`, 'owner']);
    const changed = card({ action: 'send', draft: id, text: 'Yes, and bring Eve.' });
    expect(changed).toMatchObject({ shown: { body: 'Yes, and bring Eve.' } });
    expect(changed.content).toBeUndefined();
    expect(problem({ action: 'send', draft: 99 })).toBe('There is no draft #99. Use draft_reply first.');
  });

  it('leaves a draft without asking only when draft_reply wrote it for its own thread', () => {
    const id = drafted('Yes, Thursday.');
    const draft = card({ action: 'draft', draft: id });
    expect(draft).toMatchObject({
      ...{ kind: 'mail.draft', scope: `drafts:${OWN}`, recipients: [] },
      shown: { title: `Leave a draft to ${ANA}` },
    });
    expect(draft.asks).toBeUndefined();
    expect(card({ action: 'draft', draft: id, text: 'Changed.' }).asks).toBe(DRAFT_ASKS);
    expect(card({ action: 'draft', thread: THREAD, text: 'Mine.' }).asks).toBe(DRAFT_ASKS);
    // A stranger's words in it that Ana hasn't seen.
    const stranger = drafted('Yes.', { writers: ['mail:eve@evil.example'], holds: { mail: ['eve@evil.example'] } });
    expect(card({ action: 'draft', draft: stranger }).asks).toBe(DRAFT_ASKS);
  });
});

describe('sending a mail', () => {
  beforeEach(() => arrives());

  it('sends one mail, with the id made from its key, in its thread, and keeps a copy in Sent', async () => {
    const row = saidYes(reply());
    const after = await run(row);
    expect(after.state).toBe('done');
    const id = `${row.key.slice(0, 32)}@example.com`;
    expect(after.receipt).toEqual({ text: `Sent to ${ANA}: Re: Lunch.`, ref: { messageId: id } });
    expect(server.box.sent).toHaveLength(1);
    const [{ to, raw }] = server.box.sent;
    expect(to).toEqual([ANA]);
    expect(header(raw, 'Message-ID')).toBe(`<${id}>`);
    expect(header(raw, 'In-Reply-To')).toBe(`<${THREAD}>`);
    expect(header(raw, 'From')).toBe(OWN);
    expect(sentBox()?.ids()).toEqual([id]);
  });

  it('looks in Sent before it sends, so a mail that went out is never sent again', async () => {
    const row = saidYes(reply());
    const id = `${row.key.slice(0, 32)}@example.com`;
    sentBox()?.save(Buffer.from(`Message-ID: <${id}>\r\nSubject: Re: Lunch\r\n\r\nYes.\r\n`), ['\\Seen']);
    const after = await run(row);
    expect(after.state).toBe('done');
    expect(after.receipt?.text).toBe(
      `Sent to ${ANA}: Re: Lunch. It was in Sent already, so quail didn't send it again.`,
    );
    expect(server.box.sent).toHaveLength(0);
  });

  it('sends nothing again from a database that was put back, where the row is another number', async () => {
    const key = keyNamed('one cause');
    expect((await run(saidYes(reply(), key))).state).toBe('done');
    closeDb();
    vi.stubEnv('QUAIL_DB', join(realTempDir('perform-mail-copy'), 'quail.db'));
    startRunning(Date.now());
    arrives();
    expect((await run(saidYes(reply(), key))).state).toBe('done');
    expect(server.box.sent).toHaveLength(1);
  });

  it('gives one mail when the line is lost after the text, and says it can’t tell where nothing shows it', async () => {
    server.box.dropAfterData = true;
    const after = await run(saidYes(reply()));
    expect(server.box.sent).toHaveLength(1);
    expect(after.state).toBe('unknown');
    expect(after.why).toMatch(/Quail can't tell whether it was done/);
  });

  it('gives one mail when the line is lost after the text, and finds it where the server keeps what it sends', async () => {
    server.box.asGmail();
    server.box.dropAfterData = true;
    const after = await run(saidYes(reply()));
    expect(server.box.sent).toHaveLength(1);
    expect(after).toMatchObject({ state: 'done', receipt: { text: `Sent to ${ANA}: Re: Lunch.` } });
  });

  it('is done when one of two people is refused, says so, and keeps who it was for no Ask again', async () => {
    server.box.refuses.add('gone@example.com');
    const after = await run(saidYes({ action: 'send', to: `${ANA}, gone@example.com`, subject: 'Lunch', text: 'Hi.' }));
    expect(after.state).toBe('done');
    expect(after.receipt).toEqual({
      text: `Sent to ${ANA}: Lunch. The mail server refused gone@example.com.`,
      ref: { messageId: expect.stringMatching(/^[0-9a-f]{32}@example\.com$/), refused: ['gone@example.com'] },
    });
    expect(server.box.sent.map(({ to }) => to)).toEqual([[ANA]]);
  });

  it('has failed when the server refuses everyone, and nothing went out', async () => {
    server.box.refuses.add(ANA);
    const after = await run(saidYes(reply()));
    expect(after).toMatchObject({ state: 'failed', why: expect.stringContaining(`The mail server refused ${ANA}`) });
    expect(server.box.sent).toHaveLength(0);
  });

  it('asks again when Ana wrote again since, and sends nothing', async () => {
    const row = saidYes(reply());
    // Dated as if it came first: what counts is when quail got it.
    const got = new Date(2099, 11, 29, 14, 5, 9).getTime();
    arrives({ id: 'later@example.com', got, at: 0 });
    const after = await run(row);
    expect(after.state).toBe('waiting');
    expect(after.why).toBe(
      `${ANA} has written again since this was drafted (Tuesday 29 December 2099, 14:05:09). Read it again.`,
    );
    expect(server.box.sent).toHaveLength(0);
    // A yes to that card counts, until somebody writes again.
    getDb().prepare(YES).run({ id: row.id, digest: row.digest, now: Date.now(), on: 'terminal', news: after.why });
    expect((await run(row)).state).toBe('done');
    arrives({ id: 'latest@example.com', got: got + 1000 });
    expect(performerOf('mail.send').stale?.(row)).toMatch(/\(Tuesday 29 December 2099, 14:05:10\)/);
  });

  it('asks again of a draft when Ana wrote after the draft, before the row', async () => {
    const id = drafted('Yes, Thursday.');
    arrives({ id: 'later@example.com', got: Date.now() - 30_000 });
    const after = await run(saidYes({ action: 'send', draft: id }));
    expect(after.state).toBe('waiting');
    expect(server.box.sent).toHaveLength(0);
  });

  it.each<[string, () => void]>([
    ['refused', () => void (server.box.refusesCommand = 'SEARCH')],
    ['damaged', () => void (server.box.toSearch = 'SEARCH x1')],
    ['cut short', () => void (server.box.dropAtCommand = 'SEARCH')],
  ])('sends nothing when the look in Sent is %s', async (_, breakIt) => {
    breakIt();
    const after = await run(saidYes(reply()));
    expect(after).toMatchObject({
      state: 'failed',
      why: "Quail couldn't look in Sent, so it sent nothing. Try again.",
    });
    expect(server.box.sent).toHaveLength(0);
  });

  it('sends where there is no Sent folder, says that no copy was kept, and can’t find it afterwards', async () => {
    server.box.boxes = server.box.boxes.filter((b) => b.use !== '\\Sent');
    const after = await run(saidYes(reply()));
    expect(after).toMatchObject({ state: 'done' });
    expect(after.receipt?.text).toBe(
      `Sent to ${ANA}: Re: Lunch. Your mail account has no Sent folder, so no copy was kept.`,
    );
    expect(await performerOf('mail.send').look(after)).toBe('unsure');
  });

  it('is done when the copy in Sent fails, since the mail is out', async () => {
    server.box.refusesCommand = 'APPEND';
    const after = await run(saidYes(reply()));
    expect(after).toMatchObject({
      state: 'done',
      receipt: { text: `Sent to ${ANA}: Re: Lunch. Quail couldn't keep a copy in Sent.` },
    });
    expect(server.box.sent).toHaveLength(1);
  });

  it('finds a mail it sent by its id alone, and says nothing of one it can’t find', async () => {
    const after = await run(saidYes(reply()));
    arrives({ id: 'later@example.com', subject: 'Other', got: Date.now() + 1000 });
    const looked = await performerOf('mail.send').look(after);
    expect(looked).toMatchObject({ text: `Sent to ${ANA}: Re: Lunch.`, ref: after.receipt?.ref });
    const other = saidYes({ action: 'send', to: BO, subject: 'Hi', text: 'Hi.' });
    expect(await performerOf('mail.send').look(other)).toBe('unsure');
  });

  it.each<[string, () => void, RegExp]>([
    [
      'the password is for another account',
      () => settings({ ...server.account, address: 'you@example.com' }),
      /another mail account/,
    ],
    ['the assistant is switched off', () => settings(server.account, false), /^The assistant is switched off/],
    [
      'the mail account was removed',
      () => writeFileSync(configPath(), '[assistant]\non = true\n'),
      /isn't set up any more/,
    ],
    [
      'the thread is forgotten',
      () => getDb().exec('DELETE FROM inbox'),
      /^There is no mail thread .* Nothing was sent\.$/,
    ],
    ['the server refuses the password to send', () => void (server.box.toSend = { password: 'x' }), /password/],
  ])('has failed, and sent nothing, when %s', async (_, change, why) => {
    const row = saidYes(reply());
    change();
    const after = await run(row);
    expect(after).toMatchObject({ state: 'failed', why: expect.stringMatching(why) });
    expect(server.box.sent).toHaveLength(0);
  });

  it('has failed, and sent nothing, when it is stopped while it looks in Sent', async () => {
    server.box.silentAtCommand = 'SEARCH';
    const stop = new AbortController();
    const going = run(saidYes(reply()), stop.signal);
    await vi.waitFor(() => expect(server.box.asked.some((a) => a.includes('SEARCH'))).toBe(true));
    stop.abort();
    expect(await going).toMatchObject({
      state: 'failed',
      why: 'Quail was stopped before it sent anything. Nothing was sent.',
    });
    expect(server.box.sent).toHaveLength(0);
  });

  it("asks again when it can't tell whether somebody wrote since, and the yes to that counts once", async () => {
    const row = saidYes(reply());
    writeFileSync(configPath(), '[assistant\non = true\n');
    const after = await run(row);
    expect(after).toMatchObject({
      state: 'waiting',
      why: "Quail couldn't tell whether somebody wrote in this thread since. Read it again.",
    });
    getDb().prepare(YES).run({ id: row.id, digest: row.digest, now: Date.now(), on: 'terminal', news: after.why });
    // The same reason again is no new one: the act runs, and can't read the settings either.
    expect(await run(row)).toMatchObject({ state: 'failed', why: expect.stringMatching(/Nothing was sent\.$/) });
    expect(server.box.sent).toHaveLength(0);
  });

  it('has failed, and sent nothing, when anything goes wrong before the mail is handed over', async () => {
    const row = saidYes({ action: 'send', to: BO, subject: 'Hi', text: 'Hi.' });
    writeFileSync(configPath(), '[assistant\non = true\n'); // no thread, so only the act reads it
    const after = await run(row);
    expect(after).toMatchObject({
      state: 'failed',
      why: "Quail couldn't get this mail ready to send. Nothing was sent.",
    });
    expect(server.box.sent).toHaveLength(0);
  });

  it('has failed, and sent nothing, when it is stopped before the text goes', async () => {
    server.box.silentAtSmtp = 'RCPT';
    const stop = new AbortController();
    const going = run(saidYes(reply()), stop.signal);
    await vi.waitFor(() => expect(server.box.askedToSend.some((a) => a.startsWith('RCPT'))).toBe(true));
    stop.abort();
    expect(await going).toMatchObject({ state: 'failed' });
    expect(server.box.sent).toHaveLength(0);
  });

  it('is done when it is stopped while it keeps the copy in Sent: the mail is out', async () => {
    server.box.silentAtCommand = 'APPEND';
    const stop = new AbortController();
    const going = run(saidYes(reply()), stop.signal);
    await vi.waitFor(() => expect(server.box.asked.some((a) => a.startsWith('APPEND'))).toBe(true));
    expect(server.box.sent).toHaveLength(1);
    stop.abort();
    expect(await going).toMatchObject({
      state: 'done',
      receipt: { text: `Sent to ${ANA}: Re: Lunch. Quail couldn't keep a copy in Sent.` },
    });
  });

  /** A row that a quail left in `sending` when it died after the server took its mail, long enough ago to be looked at. */
  async function leftSending(): Promise<EffectRow> {
    const row = saidYes(reply());
    const messageId = messageIdOf(row.key, OWN);
    const mail = { messageId, to: [ANA], cc: [], subject: 'Re: Lunch', text: 'Thursday at one works.' };
    await (await openOutbox(server.account)).send(mail, new AbortController().signal);
    const then = Date.now() - 5 * MINUTE - 150_000 - 1000;
    getDb().prepare("UPDATE effects SET state = 'sending', changed = ? WHERE id = ?").run(then, row.id);
    return row;
  }

  it('settles a mail a dead quail left being sent as done where the server keeps what it sends', async () => {
    server.box.asGmail();
    const row = await leftSending();
    await settleUnfinished(Date.now());
    expect(readEffect(row.id)).toMatchObject({ state: 'done', receipt: { text: `Sent to ${ANA}: Re: Lunch.` } });
    expect(server.box.sent).toHaveLength(1);
  });

  it('settles a mail a dead quail left being sent as unknown where nothing shows it, and sends it no second time', async () => {
    const row = await leftSending();
    await settleUnfinished(Date.now());
    expect(readEffect(row.id)?.state).toBe('unknown');
    expect(server.box.sent).toHaveLength(1);
  });

  it('keeps no angle brackets in the id it notes, so the mail source finds the row by it', async () => {
    const after = await run(saidYes(reply()));
    const { messageId } = (after.receipt?.ref ?? {}) as { messageId: string };
    expect(messageId).not.toMatch(/[<>]/);
    expect(after.key.startsWith(messageId.slice(0, 32))).toBe(true);
  });
});

describe('leaving a draft', () => {
  beforeEach(() => arrives());
  const drafts = () => server.box.box('Drafts');

  it('leaves it once, and Undo takes it back', async () => {
    const row = saidYes({ action: 'draft', draft: drafted('Yes, Thursday.') });
    const after = await run(row);
    expect(after).toMatchObject({ state: 'done', receipt: { text: `Left a draft to ${ANA}: Re: Lunch.` } });
    expect(drafts()?.mails).toHaveLength(1);
    expect(server.box.sent).toHaveLength(0);
    expect(await performerOf('mail.draft').look(after)).toMatchObject({ ref: after.receipt?.ref });
    expect(await performerOf('mail.draft').undo?.(after)).toBe('undone');
    expect(drafts()?.mails).toHaveLength(0);
    // One that is gone already is taken back as well.
    expect(await performerOf('mail.draft').undo?.(after)).toBe('undone');
  });

  it('says nothing was taken back when the line drops while it moves the draft, and can try again', async () => {
    const after = await run(saidYes({ action: 'draft', thread: THREAD, text: 'Mine.' }));
    server.box.dropAtCommand = 'MOVE';
    await expect(performerOf('mail.draft').undo?.(after)).rejects.toThrow();
    expect(drafts()?.mails).toHaveLength(1);
    server.box.dropAtCommand = undefined;
    expect(await performerOf('mail.draft').undo?.(after)).toBe('undone');
    expect(drafts()?.mails).toHaveLength(0);
  });

  it('leaves one the owner changed where it is', async () => {
    const after = await run(saidYes({ action: 'draft', thread: THREAD, text: 'Mine.' }));
    const [left] = drafts()?.mails ?? [];
    left.headers = left.headers.map(([n, v]) => (n.toLowerCase() === 'subject' ? [n, 'Changed'] : [n, v]));
    left.raw = Buffer.from(left.raw?.toString().replace('Subject: Re: Lunch', 'Subject: Changed') ?? '');
    expect(await performerOf('mail.draft').undo?.(after)).toBe('changed');
    expect(drafts()?.mails).toHaveLength(1);
  });

  it('has failed where there is no Drafts folder, and leaves nothing', async () => {
    server.box.boxes = server.box.boxes.filter((b) => b.use !== '\\Drafts');
    const after = await run(saidYes({ action: 'draft', thread: THREAD, text: 'Mine.' }));
    expect(after).toMatchObject({ state: 'failed', why: 'Your mail server has no folder for drafts.' });
  });

  it('leaves none in the Drafts of an account set up since the owner said yes', async () => {
    const row = saidYes({ action: 'draft', thread: THREAD, text: 'Mine.' });
    const other = { ...server.account, address: 'me@example.org' };
    settings(other);
    writePrivateFile(mailPasswordPath(), passwordText(other, server.password));
    const after = await run(row);
    expect(after).toMatchObject({
      state: 'failed',
      why: expect.stringMatching(/^What was to be sent isn't what the card/),
    });
    expect(drafts()?.mails).toHaveLength(0);
  });

  it('leaves no second one where it is there already', async () => {
    const row = saidYes({ action: 'draft', thread: THREAD, text: 'Mine.' });
    const id = `${row.key.slice(0, 32)}@example.com`;
    drafts()?.save(Buffer.from(`Message-ID: <${id}>\r\nSubject: Re: Lunch\r\n\r\nMine.\r\n`), ['\\Draft']);
    expect((await run(row)).receipt?.text).toBe(`Left a draft to ${ANA}: Re: Lunch. It was in Drafts already.`);
    expect(drafts()?.mails).toHaveLength(1);
  });
});

describe('the row of a mail', () => {
  it('is read back as it was written', async () => {
    arrives();
    const row = saidYes(reply());
    expect(readEffect(row.id)).toMatchObject({ kind: 'mail.send', tool: 'mail', args: reply() });
  });
});
