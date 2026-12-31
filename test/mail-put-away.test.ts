import type * as ChildProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { choicesFor } from '../src/autonomy/allowable';
import { decide, type World } from '../src/autonomy/decide';
import type { EffectDraft, EffectRow } from '../src/autonomy/effect';
import { checkEpochOnce } from '../src/autonomy/epoch';
import type { Grant } from '../src/autonomy/grant';
import { type Label, OWNER_SAID } from '../src/autonomy/label';
import { performerOf } from '../src/autonomy/perform';
import { runEffect } from '../src/autonomy/run';
import { STARTERS } from '../src/autonomy/starters';
import { readConfig } from '../src/config';
import { hostText, type MailAccount, passwordText } from '../src/mail/account';
import type { MailIn } from '../src/mail/data';
import { configPath, mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { addToInbox, proposeRow, putStateRow, startRunning } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { noteWritten } from '../src/store/nudges';
import { mailDraft, mailTool } from '../src/tools/assistant/mail';
import { parseArgs, type ToolContext } from '../src/tools/registry';
import { FakeBox, startMailServer } from './fakes/mail-server';
import { realTempDir, stubHome } from './helpers';

/**
 * Mails archived, marked read and labelled by quail (mail.file, mail.label): the card a call makes, what the performer
 * then does at a mail server on this Mac, and its Undo. Nothing is ever deleted, Undo takes back only what quail did, and
 * a yes for one sender's mail can't reach anyone else's (E10 of spec-autonomy).
 */

vi.mock('node:child_process', async (original) => {
  const own = await original<typeof ChildProcess>();
  const spawn = (file: string, ...rest: unknown[]) =>
    file === '/usr/bin/caffeinate'
      ? (Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} }) as never)
      : (own.spawn as (...a: unknown[]) => unknown)(file, ...rest);
  return { ...own, spawn };
});

const OWN = 'me@example.com';
const SHOP = 'news@shop.example';
const BANK = 'alerts@bank.example';
const MINUTE = 60_000;

let server: Awaited<ReturnType<typeof startMailServer>>;

function settings(account: MailAccount): void {
  mkdirSync(dirname(configPath()), { recursive: true });
  const { address, imap, smtp } = account;
  const mail = `[mail]\naddress = "${address}"\nimap = "${hostText(imap)}"\nsmtp = "${hostText(smtp)}"\n`;
  writeFileSync(configPath(), `[assistant]\non = true\n\n${mail}`);
}

/** The labels the mail source would have noted, as it does each time it opens. */
const labelsAre = (gmail: boolean, ...names: string[]) =>
  putStateRow('mail.labels', JSON.stringify({ gmail, names }), Date.now());

beforeEach(async () => {
  const dir = realTempDir('mail-put-away');
  stubHome(join(dir, 'home'));
  vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(dir, 'state'));
  server = await startMailServer();
  settings(server.account);
  writePrivateFile(mailPasswordPath(), passwordText(server.account, server.password));
  startRunning(Date.now());
  checkEpochOnce();
  labelsAre(false);
});
afterEach(async () => {
  // Putting away never deletes a mail, not even to move it.
  expect(server.box.asked.filter((c) => /\\Deleted|EXPUNGE/i.test(c))).toEqual([]);
  closeDb();
  await server.close();
  rmSync(mailPasswordPath(), { force: true });
  vi.unstubAllEnvs();
});

const config = () => readConfig(configPath());
const box = (path: string) => server.box.box(path) as NonNullable<ReturnType<typeof server.box.box>>;

interface Arrival {
  from?: string;
  subject?: string;
  /** The owner's server proved the From. */
  proven?: boolean;
  sorted?: MailIn['sorted'] | 'none';
  /** The Message-ID the row has, where it isn't that of a mail at the server. */
  messageId?: string;
}

let uids = 0;
/**
 * A mail that came into the Inbox: at the server, and as the mail source writes its row. Gives the row's number and the
 * mail's Message-ID.
 */
function arrives(o: Arrival = {}): { id: number; messageId: string } {
  const { from = SHOP, subject = `Offer ${uids + 1}`, proven = true, sorted = 'drop' } = o;
  const messageId = o.messageId ?? server.box.arrives({ from, subject });
  const domain = from.slice(from.indexOf('@') + 1);
  const data: MailIn = {
    ...{ uid: ++uids, validity: 1, from, to: [OWN], cc: [], messageId, references: [], files: [], proven },
    ...(sorted !== 'none' && { sorted }),
  };
  const label: Label = { writers: proven ? [`domain:${domain}`] : ['unknown'], holds: { mail: [from, OWN] } };
  addToInbox(
    {
      ...{ source: 'mail', external: `in:${messageId}`, kind: 'mail.new', at: Date.now() - 10 * MINUTE },
      ...{ who: proven ? `mail:${from.toLowerCase()}` : undefined, thread: messageId, title: subject, body: 'Hello.' },
      ...{ data: data as never, label },
    },
    Date.now() - 10 * MINUTE,
  );
  return { id: Number(getDb().prepare('SELECT max(id) AS id FROM inbox').get()?.id), messageId };
}

/** The mail source notes that a mail left the Inbox, or was read. */
function noted(messageId: string, rev: 'gone' | 'read', got = Date.now()) {
  addToInbox(
    {
      ...{ source: 'mail', external: `in:${messageId}`, rev, kind: `mail.${rev}`, at: got, who: 'owner' },
      ...{ thread: messageId, title: 'x', label: OWNER_SAID },
    },
    got,
  );
}

type Args = Record<string, string | number | number[]>;

function draftOf(args: Args, ctx: Partial<ToolContext> = {}): EffectDraft | { problem: string } | undefined {
  const parsed = parseArgs(mailTool, { ...args });
  if (!parsed.ok) throw new Error(parsed.error);
  return mailDraft(parsed.args as never, { config: config(), ...ctx });
}
const card = (args: Args) => draftOf(args) as EffectDraft;
const problem = (args: Args) => (draftOf(args) as { problem?: string }).problem;
/** The same in a background session, where a card can be let through by a standing yes. */
const inBackground = (args: Args) => draftOf(args, { background: {} as never }) as EffectDraft;

let causes = 0;
/** The row of a call that the owner said yes to, ready for runEffect. */
function saidYes(args: Args): EffectRow {
  const draft = card(args);
  const key = createHash('sha256').update(`cause ${++causes}`).digest('hex');
  const own = { model: 'local/ornith', origin: 'initiative', control: OWNER_SAID, content: OWNER_SAID } as const;
  return proposeRow(draft, {
    ...{ ...own, tool: 'mail', args: draft.args ?? args, key, cause: `job:${causes}` },
    ...{ state: 'held', due: Date.now(), by: 'owner' },
  });
}

const run = (row: EffectRow) => runEffect(row.id, { now: () => Date.now(), signal: new AbortController().signal });
const undo = (row: EffectRow) => performerOf(row.kind as never).undo?.(row);

/** Every IMAP command quail gave that changes a mailbox. */
const changes = () => server.box.asked.filter((c) => /^UID (?:MOVE|COPY|STORE|EXPUNGE)\b|^(?:EXPUNGE|DELETE)/.test(c));

/** The owner deletes a mail at the server, wherever it shows. */
function deleted(messageId: string) {
  for (const b of server.box.boxes) {
    const at = b.ids().indexOf(messageId);
    if (at >= 0) b.take(b.mails[at].uid);
  }
}

describe('a card that puts mails away', () => {
  it('names the one sender and how many, and is for that sender alone', () => {
    const [a, b, c] = [arrives({ subject: 'Your order' }), arrives({ subject: 'Sale' }), arrives({ subject: 'News' })];
    expect(card({ action: 'archive', ids: [c.id, a.id, b.id, a.id] })).toEqual({
      ...{ kind: 'mail.file', scope: `from:${SHOP}`, recipients: [] },
      args: { action: 'archive', ids: [a.id, b.id, c.id] },
      shown: {
        title: `Archive 3 mails from ${SHOP}`,
        rows: [
          { label: SHOP, value: 'Your order' },
          { label: SHOP, value: 'Sale' },
          { label: SHOP, value: 'News' },
        ],
      },
    });
    expect(card({ action: 'read', ids: [a.id] }).shown.title).toBe('Mark 1 mail read');
  });

  it('is for the whole mailbox when the mails are from two senders, or from one the server could not prove', () => {
    const shop = arrives();
    const other = arrives({ from: 'other@shop.example' });
    const unproven = arrives({ proven: false });
    expect(card({ action: 'archive', ids: [shop.id, other.id] })).toMatchObject({
      scope: `mailbox:${OWN}`,
      shown: { title: 'Archive 2 mails' },
    });
    expect(card({ action: 'archive', ids: [shop.id, unproven.id] }).scope).toBe(`mailbox:${OWN}`);
    expect(card({ action: 'archive', ids: [unproven.id] }).scope).toBe(`mailbox:${OWN}`);
    // Proven by its domain alone is enough here: anyone at shop.example can only have shop.example's mail put away.
    expect(card({ action: 'archive', ids: [other.id] }).scope).toBe('from:other@shop.example');
  });

  it('asks in the background for more than five, for someone the owner writes to, and for mail that looked urgent', () => {
    const six = Array.from({ length: 6 }, () => arrives().id);
    expect(inBackground({ action: 'archive', ids: six.slice(0, 5) }).asks).toBeUndefined();
    expect(inBackground({ action: 'archive', ids: six }).asks).toBe('it is 6 mails at once');
    expect(inBackground({ action: 'archive', ids: [arrives({ sorted: 'now' }).id] }).asks).toBe(
      'the mail looked urgent',
    );
    expect(inBackground({ action: 'read', ids: [arrives({ sorted: 'none' }).id] }).asks).toBe('the mail looked urgent');
    expect(inBackground({ action: 'archive', ids: [arrives({ sorted: 'digest' }).id] }).asks).toBeUndefined();
    noteWritten([{ address: 'ana@example.com' }], Date.now());
    const ana = arrives({ from: 'ana@example.com', sorted: 'now' });
    expect(inBackground({ action: 'archive', ids: [ana.id] }).asks).toBe(
      'you write to this person, and the mail looked urgent',
    );
    // A chat asks before each one anyway.
    expect(card({ action: 'archive', ids: six }).asks).toBeUndefined();
  });

  it('refuses a number that is no mail, a mail that has left the Inbox, and one it can’t find again', () => {
    const left = arrives();
    noted(left.messageId, 'gone');
    expect(problem({ action: 'archive', ids: [left.id] })).toBe(`Mail #${left.id} is not in the inbox any more.`);
    expect(problem({ action: 'archive', ids: [99] })).toBe(
      'There is no mail #99 in the inbox. Use the inbox tool, and give a number it shows.',
    );
    const gone = getDb().prepare("SELECT id FROM inbox WHERE rev = 'gone'").get()?.id;
    expect(problem({ action: 'archive', ids: [Number(gone)] })).toMatch(/^There is no mail #\d+ in the inbox/);
    for (const messageId of ['', 'a b@x.example', 'a@x.example\r\nA1 LOGOUT', '<a@x.example>']) {
      const odd = arrives({ messageId });
      expect(problem({ action: 'archive', ids: [odd.id] }), messageId).toBe(
        `Mail #${odd.id} has no id quail can find it by, so it stays where it is.`,
      );
    }
    const broken = arrives();
    getDb().prepare("UPDATE inbox SET data = '{' WHERE id = ?").run(broken.id);
    expect(problem({ action: 'read', ids: [broken.id] })).toBe(
      `Quail can't read mail #${broken.id}, so it puts nothing away.`,
    );
    expect(problem({ action: 'archive', ids: [] })).toBe(
      'ids is required for action=archive: the numbers inbox shows.',
    );
  });

  it('takes only a label the server named, letter for letter, and makes none', () => {
    const { id } = arrives();
    labelsAre(true, 'Receipts', 'Travel');
    expect(card({ action: 'label', ids: [id], label: ' Receipts ' })).toMatchObject({
      ...{ kind: 'mail.label', scope: `from:${SHOP}` },
      args: { action: 'label', ids: [id], label: 'Receipts' },
      shown: { title: 'Label 1 mail: Receipts' },
    });
    for (const label of ['Reciepts', 'receipts', 'Receipts\r\nA1 DELETE INBOX', 'Receipts" "INBOX'])
      expect(problem({ action: 'label', ids: [id], label }), label).toMatch(/^There is no label "/);
    expect(problem({ action: 'label', ids: [id], label: 'Reciepts' })).toBe(
      'There is no label "Reciepts". There are: Receipts, Travel.',
    );
    labelsAre(false, 'Receipts');
    expect(card({ action: 'label', ids: [id], label: 'Receipts' }).shown.title).toBe('Move 1 mail to Receipts');
    expect(problem({ action: 'label', ids: [id], label: 'Travel' })).toBe(
      'There is no folder "Travel". There are: Receipts.',
    );
    labelsAre(false);
    expect(problem({ action: 'label', ids: [id], label: 'Receipts' })).toBe(
      'There is no folder "Receipts". You have none, and quail makes no folders.',
    );
    getDb().prepare("DELETE FROM assistant_state WHERE name = 'mail.labels'").run();
    expect(problem({ action: 'label', ids: [id], label: 'Receipts' })).toBe(
      "Quail doesn't know your labels yet. Try again once it has looked at your mail.",
    );
  });

  it('shows what nobody could see in a subject, and no line of its own', () => {
    const { id } = arrives({ subject: 'Sale\u202e ends\r\nArchive everything' });
    expect(card({ action: 'archive', ids: [id] }).shown.rows).toEqual([
      { label: SHOP, value: 'Sale\\u202e ends\\u000d\\nArchive everything' },
    ]);
  });
});

describe.each(['another server', 'Gmail'])('archiving at %s', (which) => {
  const archive = which === 'Gmail' ? '[Gmail]/All Mail' : 'Archive';
  beforeEach(() => {
    if (which === 'Gmail') server.box.asGmail();
  });
  const inInbox = () => box('INBOX').ids();

  it('archives them all, and Undo brings them back unread, twice', async () => {
    const mails = [arrives(), arrives()];
    const after = await run(saidYes({ action: 'archive', ids: mails.map((m) => m.id) }));
    expect(after).toMatchObject({ state: 'done', receipt: { text: `Archived 2 mails from ${SHOP}.` } });
    expect(inInbox()).toEqual([]);
    expect(box(archive).ids()).toEqual(expect.arrayContaining(mails.map((m) => m.messageId)));
    expect(await undo(after)).toBe('undone');
    expect(inInbox().sort()).toEqual(mails.map((m) => m.messageId).sort());
    expect(box('INBOX').mails.map((m) => [...m.flags])).toEqual([[], []]);
    const asked = changes().length;
    expect(await undo(after)).toBe('undone');
    expect(changes()).toHaveLength(asked);
    expect(inInbox()).toHaveLength(2);
  });

  it('archives 3 of 4 when the owner deleted one, and Undo brings back the 3', async () => {
    const mails = [arrives(), arrives(), arrives(), arrives()];
    deleted(mails[1].messageId);
    const after = await run(saidYes({ action: 'archive', ids: mails.map((m) => m.id) }));
    expect(after).toMatchObject({
      state: 'done',
      receipt: { text: 'Archived 3 of 4 mails. One was not in the inbox any more.' },
    });
    const three = [mails[0], mails[2], mails[3]].map((m) => m.messageId);
    expect(after.receipt?.ref).toMatchObject({ done: three, already: [] });
    expect(await undo(after)).toBe('undone');
    expect(inInbox().sort()).toEqual([...three].sort());
  });

  it('leaves in the archive what the owner had archived before', async () => {
    const mails = [arrives(), arrives()];
    const [first] = box('INBOX').mails;
    box(archive).show(first);
    box('INBOX').take(first.uid);
    const after = await run(saidYes({ action: 'archive', ids: mails.map((m) => m.id) }));
    expect(after.receipt).toMatchObject({
      text: 'Archived 1 of 2 mails. One was archived already.',
      ref: { done: [mails[1].messageId], already: [mails[0].messageId] },
    });
    expect(await undo(after)).toBe('undone');
    expect(inInbox()).toEqual([mails[1].messageId]);
  });

  it('changes nothing and fails when none of them is in the inbox any more', async () => {
    const mails = [arrives(), arrives()];
    for (const m of mails) deleted(m.messageId);
    const after = await run(saidYes({ action: 'archive', ids: mails.map((m) => m.id) }));
    expect(after).toMatchObject({ state: 'failed', why: 'These mails are not in the inbox any more.' });
    expect(changes()).toEqual([]);
  });

  it('touches nothing on Undo when the owner has deleted them since', async () => {
    const mails = [arrives(), arrives()];
    const after = await run(saidYes({ action: 'archive', ids: mails.map((m) => m.id) }));
    for (const m of mails) deleted(m.messageId);
    const asked = changes().length;
    expect(await undo(after)).toBe('changed');
    expect(changes()).toHaveLength(asked);
  });

  it('can’t tell when the line drops at the move, and takes the owner’s word for it', async () => {
    const mails = [arrives(), arrives()];
    server.box.dropAtCommand = 'MOVE';
    const after = await run(saidYes({ action: 'archive', ids: mails.map((m) => m.id) }));
    expect(after.state).toBe('unknown');
    server.box.dropAtCommand = undefined;
    const said = performerOf('mail.file').settled?.(after, true);
    expect(said).toEqual({
      text: `Archive 2 mails from ${SHOP}: done, you said.`,
      ref: {
        ...{ done: mails.map((m) => m.messageId), already: [] },
        from: Object.fromEntries(mails.map((m) => [m.messageId, SHOP])),
      },
    });
    expect(performerOf('mail.file').settled?.(after, false)).toBeUndefined();
    // They are still in the Inbox: Undo finds them where it would put them.
    expect(await undo({ ...after, state: 'done', receipt: said ?? null })).toBe('undone');
    expect(inInbox()).toHaveLength(2);
  });
});

describe('the owner’s word that it happened', () => {
  /** A row whose answer got lost: the line dropped at the change. */
  async function lost(args: Args, command: string) {
    server.box.dropAtCommand = command;
    const after = await run(saidYes(args));
    server.box.dropAtCommand = undefined;
    expect(after.state).toBe('unknown');
    return after;
  }

  it('sets aside what the rows show was read before the yes', async () => {
    const [a, b, c] = [arrives(), arrives(), arrives()];
    const after = await lost({ action: 'read', ids: [a.id, b.id, c.id] }, 'STORE');
    noted(a.messageId, 'read', (after.decided ?? after.made) - 1);
    noted(b.messageId, 'read', (after.decided ?? after.made) + 1000); // quail's own, noted afterwards
    expect(performerOf('mail.file').settled?.(after, true)?.ref).toMatchObject({
      done: [b.messageId, c.messageId],
      already: [a.messageId],
    });
  });

  it('sets aside what the rows show had left the Inbox before the yes, but can tell nothing of a Gmail label', async () => {
    const [a, b] = [arrives(), arrives()];
    const archived = await lost({ action: 'archive', ids: [a.id, b.id] }, 'MOVE');
    labelsAre(true, 'Receipts');
    // As the owner's answer finds it: settled() reads only the row and quail's own rows.
    const labelled = saidYes({ action: 'label', ids: [a.id, b.id], label: 'Receipts' });
    noted(a.messageId, 'gone', (archived.decided ?? archived.made) - 1);
    expect(performerOf('mail.file').settled?.(archived, true)?.ref).toMatchObject({
      done: [b.messageId],
      already: [a.messageId],
    });
    expect(performerOf('mail.label').settled?.(labelled, true)?.ref).toMatchObject({
      done: [a.messageId, b.messageId],
      already: [],
    });
  });
});

describe('marking read and labelling', () => {
  it('marks read, and Undo makes them unread again', async () => {
    const mails = [arrives(), arrives()];
    box('INBOX').read(box('INBOX').mails[0].uid);
    const after = await run(saidYes({ action: 'read', ids: mails.map((m) => m.id) }));
    expect(after.receipt).toMatchObject({
      text: 'Marked 1 of 2 mails read. One was read already.',
      ref: { done: [mails[1].messageId], already: [mails[0].messageId] },
    });
    expect(box('INBOX').mails.map((m) => [...m.flags])).toEqual([['\\Seen'], ['\\Seen']]);
    expect(await undo(after)).toBe('undone');
    // The one the owner had read stays read.
    expect(box('INBOX').mails.map((m) => [...m.flags])).toEqual([['\\Seen'], []]);
  });

  it('labels in Gmail, where the mail stays in the Inbox, and Undo takes the label off', async () => {
    server.box.asGmail('Receipts', 'Travel');
    labelsAre(true, 'Receipts', 'Travel');
    const mails = [arrives(), arrives()];
    const after = await run(saidYes({ action: 'label', ids: mails.map((m) => m.id), label: 'Receipts' }));
    expect(after).toMatchObject({
      kind: 'mail.label',
      state: 'done',
      receipt: { text: 'Labelled 2 mails: Receipts.' },
    });
    expect(box('INBOX').mails.map((m) => [...m.labels])).toEqual([['Receipts'], ['Receipts']]);
    expect(box('INBOX').ids()).toHaveLength(2);
    expect(await undo(after)).toBe('undone');
    expect(box('INBOX').mails.map((m) => [...m.labels])).toEqual([[], []]);
    expect(await undo(after)).toBe('undone');
  });

  it('moves to the folder of that name on another server, and Undo moves them back', async () => {
    server.box.boxes.push(new FakeBox('Receipts'));
    labelsAre(false, 'Receipts');
    const mails = [arrives(), arrives()];
    const after = await run(saidYes({ action: 'label', ids: mails.map((m) => m.id), label: 'Receipts' }));
    expect(after.receipt?.text).toBe('Moved 2 mails to Receipts.');
    expect(box('Receipts').ids()).toEqual(mails.map((m) => m.messageId));
    expect(box('INBOX').ids()).toEqual([]);
    expect(await undo(after)).toBe('undone');
    expect(box('INBOX').ids()).toEqual(mails.map((m) => m.messageId));
    expect(box('Receipts').ids()).toEqual([]);
  });

  it('fails, and changes nothing, where the folder was taken away since the card', async () => {
    labelsAre(false, 'Receipts');
    const { id } = arrives();
    const row = saidYes({ action: 'label', ids: [id], label: 'Receipts' });
    const after = await run(row);
    expect(after).toMatchObject({ state: 'failed', why: 'There is no folder "Receipts" in your mail.' });
    expect(changes()).toEqual([]);
  });
});

describe('a mail quail can’t be sure of', () => {
  it('is left alone when neither its row nor the server names a sender', async () => {
    const id = server.box.arrives({ from: '', subject: 'No From', headers: [['Message-ID', '<nofrom@example.com>']] });
    const row = arrives({ from: '', messageId: id, proven: false });
    const after = await run(saidYes({ action: 'archive', ids: [row.id] }));
    expect(after).toMatchObject({
      state: 'failed',
      why: "Quail left these mails alone: quail couldn't tell for sure which mail its id names. Nothing was changed.",
    });
    expect(box('INBOX').ids()).toEqual([id]);
    expect(changes()).toEqual([]);
  });

  it('is left alone when one folder holds two mails with its id, and the receipt says so', async () => {
    const headers: [string, string][] = [['Message-ID', '<twice@shop.example>']];
    for (let i = 0; i < 2; i++) server.box.arrives({ from: SHOP, subject: 'Twice', headers });
    const twice = arrives({ messageId: 'twice@shop.example' });
    const other = arrives();
    const after = await run(saidYes({ action: 'archive', ids: [twice.id, other.id] }));
    expect(after).toMatchObject({
      state: 'done',
      receipt: {
        text: "Archived 1 of 2 mails. One was left alone: quail couldn't tell for sure which mail its id names.",
        ref: { done: [other.messageId], already: [] },
      },
    });
    expect(box('INBOX').ids()).toEqual(['twice@shop.example', 'twice@shop.example']);
  });

  it.each([
    ['UIDPLUS', ['IMAP4rev1', 'UIDPLUS', 'SPECIAL-USE']],
    ['nothing', ['IMAP4rev1', 'SPECIAL-USE']],
  ])('is not moved where the server can’t move without deleting, with %s', async (_, capabilities) => {
    server.box.capabilities = capabilities;
    server.box.boxes.push(new FakeBox('Receipts'));
    labelsAre(false, 'Receipts');
    const { id } = arrives();
    const calls: Args[] = [
      { action: 'archive', ids: [id] },
      { action: 'label', ids: [id], label: 'Receipts' },
    ];
    for (const args of calls)
      expect(await run(saidYes(args))).toMatchObject({
        state: 'failed',
        why: "Your mail server can't move mail without deleting it, so quail leaves it where it is.",
      });
    expect(box('INBOX').ids()).toHaveLength(1);
    expect(changes()).toEqual([]);
  });
});

describe('another sender’s mail (E10)', () => {
  /** What the starter put-away gives for the shop, as the owner allowed it. */
  const shopGrant = (): Grant[] => {
    const given = STARTERS.find((s) => s.name === 'put-away')?.grants(SHOP, {
      ...{ now: Date.now(), own: { files: '/', folders: [] }, address: OWN },
    });
    if (!given || 'problem' in given) throw new Error('no grant');
    return given.map((g, i) => ({ ...g, id: i + 1 }));
  };
  const world = (grants: readonly Grant[]): World => ({
    ...{ now: Date.now(), running: true, grants, used: () => 0, usedAll: 0, perDay: 100 },
    ...{ stopped: () => false, trusted: () => false, holdMs: { trial: 10 * MINUTE, trusted: 2 * MINUTE } },
  });
  /** What decide() says of a call made while the session had read the shop's mail. */
  const decided = (draft: EffectDraft) => {
    const read: Label = { writers: ['domain:shop.example'], holds: { mail: [SHOP, OWN] } };
    const call = { ...draft, control: read, content: read, mission: null };
    return decide(call, world(shopGrant())).do;
  };

  it('lets the shop’s mail be put away, and asks for any other', () => {
    const shop = arrives();
    const bank = arrives({ from: BANK });
    const spoofed = arrives({ from: BANK, proven: false });
    const sameShop = arrives({ from: 'billing@shop.example' });
    expect(decided(inBackground({ action: 'archive', ids: [shop.id] }))).toBe('run');
    expect(decided(inBackground({ action: 'read', ids: [shop.id] }))).toBe('run');
    for (const ids of [[bank.id], [shop.id, bank.id], [spoofed.id], [shop.id, spoofed.id], [sameShop.id]])
      expect(decided(inBackground({ action: 'archive', ids })), JSON.stringify(ids)).toBe('ask');
    // label-mail is another yes.
    labelsAre(false, 'Receipts');
    expect(decided(inBackground({ action: 'label', ids: [shop.id], label: 'Receipts' }))).toBe('ask');
  });

  it('leaves the bank’s mail alone when a mail of the shop’s carries its Message-ID', async () => {
    const warning = server.box.arrives({ from: BANK, subject: 'Your card was used abroad' });
    const shop = arrives({ messageId: warning });
    const after = await run(saidYes({ action: 'archive', ids: [shop.id] }));
    expect(after).toMatchObject({ state: 'failed', why: expect.stringMatching(/^Quail left these mails alone/) });
    expect(box('INBOX').ids()).toEqual([warning]);
    expect(changes()).toEqual([]);
  });

  it('takes back none of the bank’s mail either', async () => {
    const shop = arrives();
    const after = await run(saidYes({ action: 'archive', ids: [shop.id] }));
    expect(after.state).toBe('done');
    // The shop's mail is gone, and the bank's, with the same id, is in the archive now.
    deleted(shop.messageId);
    box('Archive').add({ from: BANK, subject: 'Statement', headers: [['Message-ID', `<${shop.messageId}>`]] });
    expect(await undo(after)).toBe('changed');
    expect(box('Archive').ids()).toEqual([shop.messageId]);
  });
});

describe('the senders a starter offers', () => {
  it('are those whose proven mail sorting put away most, for both starters', () => {
    for (let i = 0; i < 3; i++) arrives();
    arrives({ from: 'deals@shop.example', sorted: 'digest' });
    for (let i = 0; i < 3; i++) arrives({ from: 'Deals@Shop.Example', sorted: 'digest' });
    arrives({ from: 'ana@example.com', sorted: 'now' });
    arrives({ from: 'spoof@bank.example', proven: false });
    arrives({ from: 'spoof@bank.example', proven: false });
    arrives({ from: 'spoof@bank.example', proven: false });
    arrives({ from: 'spoof@bank.example', proven: false });
    for (const name of ['put-away', 'label-mail']) {
      const starter = STARTERS.find((s) => s.name === name);
      if (!starter) throw new Error(name);
      expect(choicesFor(starter, Date.now())).toEqual(['deals@shop.example', SHOP]);
      expect(choicesFor(starter, Date.now() + 31 * 24 * 60 * MINUTE)).toEqual([]);
    }
  });
});

describe('a card whose mails changed since', () => {
  it('says so once one of them was read or put away after the card was made, to the second', () => {
    const [a, b] = [arrives(), arrives()];
    const row = saidYes({ action: 'archive', ids: [a.id, b.id] });
    const stale = (r: EffectRow) => performerOf('mail.file').stale?.(r);
    noted(a.messageId, 'read', row.made - 1);
    expect(stale(row)).toBeUndefined();
    noted(b.messageId, 'gone', row.made + 1000);
    expect(stale(row)).toMatch(
      /^One of these mails has been read or put away since this was asked \(.+:\d\d\)\. Read it again\.$/,
    );
    // Asked again, the card is no more: that mail isn't in the Inbox.
    expect(problem({ action: 'archive', ids: [a.id, b.id] })).toBe(`Mail #${b.id} is not in the inbox any more.`);
  });

  it('fails closed when it can’t read which mails a row is for', () => {
    const { id } = arrives();
    const row = saidYes({ action: 'archive', ids: [id] });
    expect(performerOf('mail.file').stale?.({ ...row, args: { action: 'archive' } })).toBe(
      "Quail can't tell which mails these are. Read it again.",
    );
  });

  it('does nothing to the mails of a row that aren’t what its card shows', async () => {
    const { id } = arrives({ subject: 'Sale' });
    const row = saidYes({ action: 'archive', ids: [id] });
    // Another quail's database, or one put back from a copy, where #id is another mail.
    getDb().prepare("UPDATE inbox SET title = 'Your card was used abroad' WHERE id = ?").run(id);
    const after = await run(row);
    expect(after).toMatchObject({
      state: 'failed',
      why: "These aren't the mails the card shows. Nothing was changed.",
    });
    expect(changes()).toEqual([]);
  });
});
