import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { proposalOf } from '../src/agent/background';
import type { ApprovalRequest, Session } from '../src/agent/session';
import { createActions } from '../src/autonomy/actions';
import type { BackgroundHost } from '../src/autonomy/background';
import { createDesk } from '../src/autonomy/desk';
import type { EffectDraft, EffectRow } from '../src/autonomy/effect';
import { checkEpochOnce } from '../src/autonomy/epoch';
import { type Label, OWNER_SAID, QUAIL_SAID } from '../src/autonomy/label';
import { performerOf } from '../src/autonomy/perform';
import { settleUnfinished } from '../src/autonomy/run';
import { type Config, readConfig } from '../src/config';
import { gatedKinds, keptBack } from '../src/llm/share';
import { hostText, passwordText } from '../src/mail/account';
import { type Invitation, inviteText } from '../src/mail/invite';
import { type OutgoingMail, openOutbox } from '../src/mail/send';
import { createSession } from '../src/modes';
import { configPath, mailPasswordPath } from '../src/paths';
import { writePrivateFile } from '../src/privatefs';
import { addGrant, proposeRow, readEffect, startRunning } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { noteWritten } from '../src/store/nudges';
import { assistantRemindersTool } from '../src/tools/assistant/reminders';
import { parseArgs, type ToolContext } from '../src/tools/registry';
import { FakeOllama } from './fake-ollama';
import { startMailServer } from './fakes/mail-server';
import { realTempDir, stubHome, toolCtx } from './helpers';

/**
 * An invitation (event.invite): its text in the calendar's own form, its card, and what goes out after the yes, to a mail
 * server on this Mac and to test/fakes/osascript.mjs in Calendar's place. People get one invitation or none, and the
 * owner hears how it stands with both.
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
const NOW = new Date('2026-12-28T13:22:00Z').getTime();

beforeEach(() => {
  vi.stubEnv('TZ', 'Europe/Zurich');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** One property of a calendar text: its name, its parameters, and its value as it stands. */
interface Property {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** Reads a calendar text as RFC 5545 has it, and throws for one that isn't well formed. */
function parsed(ics: string): { calendar: Property[]; event: Property[] } {
  if (!ics.endsWith('\r\n') || /[\r\n]/.test(ics.replaceAll('\r\n', ''))) throw new Error('a line end that is none');
  const lines = ics.slice(0, -2).split('\r\n');
  for (const line of lines) if (Buffer.byteLength(line) > 75) throw new Error(`a long line: ${line}`);
  const whole = lines.join('\r\n').replaceAll('\r\n ', '').split('\r\n');
  const properties = whole.map((line) => {
    const m = /^([A-Z-]+)((?:;[A-Z-]+=[^;:"]*)*):(.*)$/s.exec(line);
    if (!m) throw new Error(`no property: ${line}`);
    const params = Object.fromEntries(
      m[2]
        .split(';')
        .slice(1)
        .map((p) => p.split('=')),
    );
    return { name: m[1], params, value: m[3] };
  });
  const at = (name: string, value: string) => properties.findIndex((p) => p.name === name && p.value === value);
  const [from, to] = [at('BEGIN', 'VEVENT'), at('END', 'VEVENT')];
  if (
    at('BEGIN', 'VCALENDAR') !== 0 ||
    at('END', 'VCALENDAR') !== properties.length - 1 ||
    from < 0 ||
    to !== properties.length - 2
  )
    throw new Error('not one event in one calendar');
  return { calendar: properties.slice(1, from), event: properties.slice(from + 1, to) };
}

/** A TEXT value as a mail program shows it. */
function shownText(value: string): string {
  if (/(?<!\\)(?:\\\\)*[;,]/.test(value)) throw new Error(`a separator: ${value}`);
  return value.replace(/\\([\\;,nN])/g, (_, c: string) => (c.toLowerCase() === 'n' ? '\n' : c));
}

const only = (properties: Property[], name: string): Property => {
  const found = properties.filter((p) => p.name === name);
  if (found.length !== 1) throw new Error(`${found.length} of ${name}`);
  return found[0];
};

const lunch: Invitation = {
  ...{ uid: '0123456789abcdef0123456789abcdef@example.com', made: new Date(NOW), from: OWN, to: [ANA, BO] },
  ...{ title: 'Lunch', start: new Date(2026, 11, 31, 13), end: new Date(2026, 11, 31, 14), allDay: false },
};
const NAMES = 'UID DTSTAMP SEQUENCE DTSTART DTEND SUMMARY LOCATION DESCRIPTION ORGANIZER ATTENDEE ATTENDEE'.split(' ');

describe('the calendar text', () => {
  it('has what a mail program needs to show buttons, and no more', () => {
    const { calendar, event } = parsed(inviteText({ ...lunch, place: 'Café Å', notes: 'Bring Bo.' }));
    expect(calendar.map(({ name, value }) => `${name}:${value}`)).toEqual([
      'VERSION:2.0',
      'PRODID:-//quail//quail//EN',
      'METHOD:REQUEST',
    ]);
    expect(event.map(({ name }) => name)).toEqual(NAMES);
    const value = (name: string) => only(event, name).value;
    expect(value('UID')).toBe(lunch.uid);
    expect(value('DTSTAMP')).toBe('20261228T132200Z');
    expect(value('SEQUENCE')).toBe('0');
    expect([value('SUMMARY'), value('LOCATION'), value('DESCRIPTION')]).toEqual(['Lunch', 'Café Å', 'Bring Bo.']);
    expect(value('ORGANIZER')).toBe(`mailto:${OWN}`);
    expect(event.filter((p) => p.name === 'ATTENDEE')).toEqual(
      [ANA, BO].map((address) => ({
        name: 'ATTENDEE',
        params: { ROLE: 'REQ-PARTICIPANT', PARTSTAT: 'NEEDS-ACTION', RSVP: 'TRUE' },
        value: `mailto:${address}`,
      })),
    );
  });

  it.each<[string, string, string, string]>([
    ['in winter', 'Europe/Zurich', '2026-12-31T13:00', '20261231T120000Z'],
    ['in summer', 'Europe/Zurich', '2027-07-01T13:00', '20270701T110000Z'],
    ['on another day in UTC', 'America/New_York', '2026-12-31T20:00', '20270101T010000Z'],
  ])('has its time in UTC, %s', (_, zone, local, utc) => {
    vi.stubEnv('TZ', zone);
    const start = new Date(local);
    const { event } = parsed(inviteText({ ...lunch, start, end: new Date(start.getTime() + 3_600_000) }));
    expect(only(event, 'DTSTART')).toEqual({ name: 'DTSTART', params: {}, value: utc });
  });

  it('lasts as long as it does on the night the clocks change', () => {
    const start = new Date(2027, 2, 28, 1, 30);
    const { event } = parsed(inviteText({ ...lunch, start, end: new Date(start.getTime() + 2 * 3_600_000) }));
    expect([only(event, 'DTSTART').value, only(event, 'DTEND').value]).toEqual([
      '20270328T003000Z',
      '20270328T023000Z',
    ]);
  });

  it.each(['Europe/Zurich', 'America/New_York', 'Pacific/Auckland'])('has a whole day as a date, in %s', (zone) => {
    vi.stubEnv('TZ', zone);
    const whole = { ...lunch, allDay: true, start: new Date(2026, 11, 31), end: new Date(2027, 0, 1) };
    const { event } = parsed(inviteText(whole));
    expect(only(event, 'DTSTART')).toEqual({ name: 'DTSTART', params: { VALUE: 'DATE' }, value: '20261231' });
    expect(only(event, 'DTEND')).toEqual({ name: 'DTEND', params: { VALUE: 'DATE' }, value: '20270101' });
  });

  it('folds long lines at 75 bytes and never inside a character', () => {
    const title = `${'å'.repeat(60)}${'🐦'.repeat(40)}${'x'.repeat(100)}`;
    for (const before of ['', 'a', 'ab', 'abc']) {
      const text = inviteText({ ...lunch, title: before + title });
      // Each line alone is whole UTF-8: bytes cut in two would come back as U+FFFD.
      for (const line of Buffer.from(text).toString('latin1').split('\r\n'))
        expect(Buffer.from(line, 'latin1').toString('utf8')).not.toContain('\ufffd');
      expect(shownText(only(parsed(text).event, 'SUMMARY').value)).toBe(before + title);
    }
  });

  it.each([
    'Lunch\r\nATTENDEE:mailto:eve@evil.example',
    'Lunch\nATTENDEE:mailto:eve@evil.example',
    'Lunch\rATTENDEE:mailto:eve@evil.example',
    'Lunch\u2028ATTENDEE:mailto:eve@evil.example',
    'Lunch\u0085ATTENDEE:mailto:eve@evil.example',
    'Lunch\\nEND:VEVENT',
    'a;b,c:d"e\\',
    '\\,\\;\\\\',
  ])('takes %j for a title, a place and notes, and not for more', (text) => {
    const { event } = parsed(inviteText({ ...lunch, title: text, place: text, notes: text }));
    expect(event.map(({ name }) => name)).toEqual(NAMES);
    for (const name of ['SUMMARY', 'LOCATION', 'DESCRIPTION'])
      expect(shownText(only(event, name).value)).toBe(
        text
          .replace(/[\r\u2028]/g, '\n')
          .replace(/\r?\n\n/, '\n')
          .replace('\u0085', ' '),
      );
  });

  it('writes an address so that it stays one, whatever its name has in it', () => {
    const to = ['ana?cc=eve%40evil.example&body=x@example.com', `ana+work@example.com`, `eve@evil.example\r\nX-A:b;c`];
    const people = parsed(inviteText({ ...lunch, to })).event.filter((p) => p.name === 'ATTENDEE');
    expect(people.map(({ value }) => value)).toEqual([
      'mailto:ana%3Fcc=eve%2540evil.example%26body=x@example.com',
      'mailto:ana+work@example.com',
      'mailto:eve@evil.example%0D%0AX-A%3Ab%3Bc',
    ]);
    expect(people.map(({ value }) => decodeURIComponent(new URL(value).pathname))).toEqual(to);
  });
});

interface FakeEvent {
  title: string;
  place: string;
  notes: string;
  url: string;
  start: string;
}
interface FakeMac {
  calendars: { name: string; writable: boolean; events: FakeEvent[] }[];
  mode?: string;
  only?: string;
  asked?: string[];
  hangs?: number;
}

let server: Awaited<ReturnType<typeof startMailServer>>;
let mac: string;
const theMac = (): FakeMac => JSON.parse(readFileSync(mac, 'utf8'));
const change = (over: Partial<FakeMac>) => writeFileSync(mac, JSON.stringify({ ...theMac(), ...over }));
const events = () => theMac().calendars.flatMap((c) => c.events);

const realPlatform = process.platform;
const pretendPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());

const config = (): Config => readConfig(configPath());
function settings(on = true): void {
  mkdirSync(dirname(configPath()), { recursive: true });
  const { address, imap, smtp } = server.account;
  const mail = `[mail]\naddress = "${address}"\nimap = "${hostText(imap)}"\nsmtp = "${hostText(smtp)}"\n`;
  writeFileSync(configPath(), `[assistant]\non = ${on}\n\n${mail}`);
}

/** The owner's Mac and mail, for what follows. */
function onTheMac(): void {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    pretendPlatform('darwin');
    fake.reset();
    const dir = realTempDir('invite');
    stubHome(join(dir, 'home'));
    vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
    vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
    vi.stubEnv('QUAIL_STATE_DIR', join(dir, 'state'));
    mac = join(dir, 'mac.json');
    writeFileSync(
      mac,
      JSON.stringify({ calendars: [{ name: 'Home', writable: true, events: [] }], lists: [], folders: [] }),
    );
    const program = join(dir, 'osascript');
    writeFileSync(
      program,
      `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, 'fakes', 'osascript.mjs')}' "$@"\n`,
    );
    chmodSync(program, 0o755);
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', program);
    vi.stubEnv('QUAIL_FAKE_MAC', mac);
    server = await startMailServer();
    settings();
    writePrivateFile(mailPasswordPath(), passwordText(server.account, server.password));
    startRunning(Date.now());
    checkEpochOnce();
  });
  afterEach(async () => {
    closeDb();
    await server.close();
    rmSync(mailPasswordPath(), { force: true });
    pretendPlatform(realPlatform);
    vi.useRealTimers();
  });
}

type Args = Record<string, string | number | string[]>;
const LUNCH: Args = { action: 'add_event', title: 'Lunch', when: '2026-12-31 13:00', invite: [ANA] };

const background = { run: { id: 'run-1', cause: 'job:1' }, since: 0 } as unknown as BackgroundHost;
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  ...toolCtx('/', config()),
  ...{ hasRead: OWNER_SAID },
  ...over,
});
function draftOf(args: Args, context = ctx()): EffectDraft | { problem: string } | undefined {
  const call = parseArgs(assistantRemindersTool, { ...args });
  if (!call.ok) throw new Error(call.error);
  return assistantRemindersTool.effect?.(call.args as never, context);
}
const card = (args: Args, context = ctx()) => draftOf(args, context) as EffectDraft;
const problem = (args: Args) => (draftOf(args) as { problem?: string }).problem;

const actionsFrom = (cause: string) =>
  createActions({ origin: () => 'chat', cause, model: () => 'ornith', session: () => 'talk' });
const proposed = (args: Args) => proposalOf(assistantRemindersTool, args, card(args), OWNER_SAID);
let calls = 0;
/** Does a call as a chat does after the owner's yes, and gives its row afterwards. */
async function act(args: Args, callId = `call-${++calls}`, cause = 'chat:talk'): Promise<EffectRow> {
  const signal = new AbortController().signal;
  const { effect, output } = await actionsFrom(cause).actNow(proposed(args), 'owner', callId, signal);
  if (effect === undefined) throw new Error(output);
  return readEffect(effect)!;
}

/** A part of a mail: its headers and its bytes, decoded. */
function partsOf(raw: string): { type: string; text: string }[] {
  const boundary = /boundary="([^"]+)"/.exec(raw)?.[1];
  return raw
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => {
      const end = part.indexOf('\r\n\r\n');
      const [head, body] = [part.slice(0, end).replace(/\r\n[ \t]+/g, ' '), part.slice(end + 4)];
      const type = /^Content-Type: (.*)$/im.exec(head)?.[1].trim() ?? '';
      const how = /^Content-Transfer-Encoding: (.*)$/im.exec(head)?.[1].trim();
      const unquoted = body
        .replace(/=\r\n/g, '')
        .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
      const bytes =
        how === 'base64'
          ? Buffer.from(body, 'base64')
          : Buffer.from(how === 'quoted-printable' ? unquoted : body, 'latin1');
      return { type, text: bytes.toString('utf8') };
    });
}
const calendarIn = (raw: string) => partsOf(raw).find(({ type }) => type.startsWith('text/calendar'))!;

describe('the card of an invitation', () => {
  onTheMac();

  it('shows who gets it and all that it tells them, with the clock it goes by', () => {
    const draft = card({
      ...LUNCH,
      minutes: 90,
      place: 'Kungsgatan 12',
      notes: 'Bring Bo.\nAnd photos.',
      list: 'Home',
    });
    expect(draft).toMatchObject({ kind: 'event.invite', scope: `to:${ANA}`, recipients: [ANA] });
    expect(draft.shown).toEqual({
      title: `Invite ${ANA}: Lunch`,
      rows: [
        { label: 'To', value: ANA },
        { label: 'When', value: 'Thursday 31 December 2026, 13:00 (Europe/Zurich)' },
        { label: 'How long', value: '1 hour 30 minutes' },
        { label: 'Where', value: 'Kungsgatan 12' },
        { label: 'Your calendar', value: '"Home"' },
      ],
      body: 'Bring Bo.\nAnd photos.',
    });
    expect(draft.until).toBe(new Date(2026, 11, 31, 13, 1).getTime());
  });

  it('is a plain event when nobody is named', () => {
    const { invite: _, ...event } = LUNCH;
    for (const invite of [[], [''], [' ']]) expect(draftOf({ ...LUNCH, invite })).toEqual(draftOf(event));
    expect(card(event).kind).toBe('event.add');
  });

  it('takes the list as a small model writes it, and each person once', () => {
    const both = { scope: `to:${ANA},${BO}`, recipients: [ANA, BO], args: { invite: [ANA, BO] } };
    for (const invite of [[BO, ANA, 'ANA@example.com'], `${BO}, ${ANA}`, `["${BO}","${ANA}"]`, `${BO}\n${ANA}`])
      expect(card({ ...LUNCH, invite })).toMatchObject(both);
  });

  it('finds a person by name among those the owner writes to, and says so to a model that may have mail alone', () => {
    noteWritten([{ address: 'dana@example.com', name: 'Dana Kowalski' }], NOW);
    expect(card({ ...LUNCH, invite: ['Dana'] }).args).toMatchObject({ invite: ['dana@example.com'] });
    noteWritten([{ address: 'dana.k@example.org', name: 'Dana' }], NOW);
    expect(problem({ ...LUNCH, invite: ['Dana'] })).toMatch(/^There are two you may mean: dana.k@example.org/);

    const brought = (args: Args) => assistantRemindersTool.brings?.(args as never) as Label;
    const kept = (shared: ('calendar' | 'mail')[]) =>
      keptBack(false, { holds: gatedKinds(brought(LUNCH)), background: false, shared });
    expect([kept(['calendar']), kept(['calendar', 'mail'])]).toEqual([['mail'], []]);
    expect(brought({ ...LUNCH, invite: [] })).toEqual(QUAIL_SAID);
  });

  it.each<[string, string[], string | RegExp]>([
    ['the owner', [ANA, OWN], 'That is your own address. Use a note or a reminder instead.'],
    ['a machine', ['no-reply@shop.example'], 'Nobody reads mail sent to no-reply@shop.example.'],
    ['an address that looks like another', ['аna@example.com'], /^Quail can't send to an address with letters/],
    ['a name with its address', [`Ana <${ANA}>`], /is not a mail address quail can send to/],
    ['a group', [`Team: ${ANA}`], /is not a mail address quail can send to/],
    ['everybody', ['all'], /"all" is for a reply/],
    ['an address of two lines', [`${ANA}\r\nBcc: eve@evil.example`], /is not a mail address|Quail can't send/],
    ['somebody unknown', ['Zoe'], 'Quail knows no address for Zoe. Ask for it.'],
    [
      'eleven people',
      Array.from({ length: 11 }, (_, i) => `p${i}@example.com`),
      'That is 11 people. A mail goes to at most 10 people.',
    ],
  ])('is none for %s, as for a new mail', (_, invite, said) => {
    expect(problem({ ...LUNCH, invite })).toEqual(typeof said === 'string' ? said : expect.stringMatching(said));
  });

  it('is none for words nobody can see, or while no mail is set up', () => {
    expect(problem({ ...LUNCH, notes: 'Lunch\u202e, Eve' })).toMatch(/^notes holds characters that nobody can see/);
    // A title and a place are one line, as for every event: what goes out is what the card shows.
    const { shown, args } = card({ ...LUNCH, title: 'Lunch\u202e,\nEve', place: 'Café\r\nA' });
    expect(shown.title).toBe(`Invite ${ANA}: Lunch , Eve`);
    expect(args).toMatchObject({ title: 'Lunch , Eve', place: 'Café A' });
    writeFileSync(configPath(), '[assistant]\non = true\n');
    expect(problem(LUNCH)).toBe("Your mail isn't set up. Run quail mail setup.");
  });

  it('says that only a new event invites people', () => {
    const only = 'invite is for action=add_event: a new event. Leave it out here.';
    for (const action of ['add', 'done', 'move_event'])
      expect(problem({ action, title: 'Lunch', id: 1, when: '2026-12-31 13:00', invite: [ANA] })).toBe(only);
  });

  it('waits for the owner in the background, also under a standing yes that should not be there', async () => {
    const grant = { kind: 'event.invite', scope: `to:${ANA}`, from: 'anyone', mayTell: ['calendar', 'mail'] } as const;
    addGrant({ ...grant, mission: null, perDay: 10, expires: NOW + 1e9 }, { said: 'Go on.', on: 'desktop', now: NOW });
    const p = proposalOf(assistantRemindersTool, LUNCH, card(LUNCH, ctx({ background })), OWNER_SAID);
    await createActions({
      origin: () => 'initiative',
      cause: 'job:1',
      model: () => 'ornith',
      session: () => null,
    }).propose(...([p, undefined, new AbortController().signal] as const));
    expect(readEffect(1)).toMatchObject({ state: 'waiting', kind: 'event.invite', args: { list: 'Quail' } });
    expect(server.box.sent).toEqual([]);

    // On the card the owner may change what it says, and never who gets it.
    const desk = createDesk(config());
    const row = readEffect(1)!;
    const yes = (edit: Args) =>
      desk.answer(row.id, row.digest, { answer: 'yes', edit, why: row.why ?? undefined }, 'desktop');
    expect(await yes({ invite: [BO] })).toEqual({
      ok: false,
      text: "invite can't be changed here. Press No, and ask for it.",
    });
    expect(server.box.sent).toEqual([]);
    expect(await yes({ title: 'Dinner' })).toMatchObject({ ok: true });
    expect(server.box.sent.map(({ to }) => to)).toEqual([[ANA]]);
    expect(only(parsed(calendarIn(server.box.sent[0].raw).text).event, 'SUMMARY').value).toBe('Dinner');
  });
});

describe('in a chat', () => {
  onTheMac();

  /** One turn in which the model makes this call, and what the owner was asked before it. */
  async function calling(s: Session, args: Args, answer: 'yes' | 'no'): Promise<ApprovalRequest[]> {
    fake.script = [{ tool_calls: [{ function: { name: 'reminders', arguments: args } }] }, { content: 'done' }];
    const asked: ApprovalRequest[] = [];
    const approve = async (r: ApprovalRequest) => {
      asked.push(r);
      return answer;
    };
    for await (const _ of s.run('go', { signal: new AbortController().signal, approve, interactive: true }));
    return asked;
  }

  it.each<[string, (s: Session) => void]>([
    ['an allow rule', (s) => void (s.settings.rules = { ...s.settings.rules, allow: ['reminders'] })],
    ['"don’t ask again"', (s) => void s.allowed.add('reminders')],
    ['auto mode', (s) => void (s.auto = true)],
  ])('goes out only after a yes to its card, with %s', async (_, allow) => {
    const own = config();
    const s = createSession({
      config: {
        ...{ ...own, host: fake.host, grounding: 'off', checkpoints: false },
        models: { ...own.models, chat: 'small', heavy: 'big', fast: 'small' },
      },
      ...{ mode: 'chat', cwd: realTempDir('invite-chat'), model: 'small' },
    });
    allow(s);
    const [request] = await calling(s, LUNCH, 'no');
    expect(request).toMatchObject({
      reason: expect.stringContaining("it goes to other people and can't be called back"),
      shown: { title: `Invite ${ANA}: Lunch` },
    });
    expect(request.rule).toBeUndefined();
    expect([server.box.sent, events()]).toEqual([[], []]);
    expect(await calling(s, LUNCH, 'yes')).toHaveLength(1);
    expect(server.box.sent).toHaveLength(1);
  });
});

describe('inviting', () => {
  onTheMac();
  const performer = performerOf('event.invite');
  const ID = /^[0-9a-f]{32}@example\.com$/;

  it('sends one mail with the invitation in it, and puts the event in the owner’s calendar', async () => {
    const row = await act({ ...LUNCH, place: 'Café Å', notes: 'Bring Bo.', invite: [ANA, BO] });
    expect(row).toMatchObject({ state: 'done', decidedBy: 'owner' });
    expect(row.receipt).toEqual({
      text: `Invited ${ANA}, ${BO}. Added to the calendar "Home": Lunch, Thursday 31 December 2026, 13:00, 1 hour.`,
      ref: { messageId: expect.stringMatching(ID), event: expect.objectContaining({ title: 'Lunch' }) },
    });
    expect(server.box.sent).toHaveLength(1);
    const [{ from, to, raw }] = server.box.sent;
    expect([from, to]).toEqual([OWN, [ANA, BO]]);
    expect(raw).toMatch(/^Content-Type: multipart\/alternative;/im);
    expect(raw).toMatch(/^Subject: Invitation: Lunch, Thursday 31 December 2026, 13:00\r$/m);
    const parts = partsOf(raw);
    expect(parts.map(({ type }) => type)).toEqual([
      'text/plain; charset=utf-8',
      'text/calendar; charset=utf-8; method=REQUEST',
    ]);
    expect(parts[0].text.trim().replaceAll('\r\n', '\n')).toBe(
      [
        'You are invited to: Lunch',
        '',
        'When: Thursday 31 December 2026, 13:00 (Europe/Zurich)',
        'How long: 1 hour',
        'Where: Café Å',
        '',
        'Bring Bo.',
      ].join('\n'),
    );
    const { event } = parsed(parts[1].text);
    expect(event.map(({ name }) => name)).toEqual(NAMES);
    expect(row.receipt?.ref).toMatchObject({ messageId: only(event, 'UID').value });
    expect(only(event, 'DTSTART').value).toBe('20261231T120000Z');
    expect(only(event, 'DTEND').value).toBe('20261231T130000Z');
    // Which calendar the owner keeps it in, and quail's mark in it, are nobody else's.
    for (const { text } of [...parts, { text: raw }]) expect(text).not.toMatch(/Home|quail:\/\//);
    expect(events()).toMatchObject([
      { title: 'Lunch', place: 'Café Å', notes: 'Bring Bo.', start: '2026,12,31,46800' },
    ]);
    expect(server.box.box('Sent')?.ids()).toHaveLength(1);
  });

  it('has a whole day as a day', async () => {
    const row = await act({ ...LUNCH, when: '2026-12-31' });
    expect(row.shown.rows[1]).toEqual({ label: 'When', value: 'Thursday 31 December 2026' });
    const { event } = parsed(calendarIn(server.box.sent[0].raw).text);
    expect([only(event, 'DTSTART').value, only(event, 'DTEND').value]).toEqual(['20261231', '20270101']);
  });

  it('puts nothing into the mail that the words would add to it', async () => {
    const eve = 'Lunch\r\nBcc: eve@evil.example\r\nATTENDEE:mailto:eve@evil.example';
    await act({ ...LUNCH, title: eve, place: eve, notes: `${eve}\n.\n` });
    const [{ to, raw }] = server.box.sent;
    expect(to).toEqual([ANA]);
    expect(raw.slice(0, raw.indexOf('\r\n\r\n'))).not.toMatch(/^Bcc:/im);
    const { event } = parsed(calendarIn(raw).text);
    expect(event.filter(({ name }) => name === 'ATTENDEE').map(({ value }) => value)).toEqual([`mailto:${ANA}`]);
  });

  it('puts nothing in the calendar when the mail did not go', async () => {
    server.box.refuses.add(ANA);
    expect(await act(LUNCH)).toMatchObject({ state: 'failed', why: expect.stringContaining(`refused ${ANA}`) });
    expect(events()).toEqual([]);
  });

  it('says who the server refused, when others were invited', async () => {
    server.box.refuses.add(BO);
    const { state, receipt } = await act({ ...LUNCH, invite: [ANA, BO] });
    expect(state).toBe('done');
    expect(receipt?.text).toMatch(new RegExp(`^Invited ${ANA}\\. The mail server refused ${BO}\\. Added to`));
  });

  it.each<[string, () => void, string]>([
    [
      'has no calendar that can be changed',
      () => change({ calendars: [] }),
      "It isn't in your own calendar. The Calendar app has no calendar that can be changed.",
    ],
    [
      'doesn’t let quail in',
      () => change({ mode: 'not allowed' }),
      "It isn't in your own calendar. Quail isn't allowed to use Calendar. Turn it on in System Settings, Privacy & Security, Automation, and under Calendars there too.",
    ],
  ])('is done when Calendar %s, and says so', async (_, breakIt, said) => {
    breakIt();
    const row = await act(LUNCH);
    expect(row).toMatchObject({ state: 'done' });
    expect(row.receipt).toEqual({
      text: `Invited ${ANA}: Lunch, Thursday 31 December 2026, 13:00, 1 hour. ${said}`,
      ref: { messageId: expect.stringMatching(ID) },
    });
    expect(server.box.sent).toHaveLength(1);
  });

  it('looks for the event when Calendar did it and then failed', async () => {
    change({ mode: 'breaks after', only: 'event.add' });
    expect((await act(LUNCH)).receipt?.text).toMatch(/Added to the calendar "Home"/);
    expect(events()).toHaveLength(1);
  });

  it('can’t tell when Calendar fails at the look as well', async () => {
    change({ mode: 'breaks after' });
    const row = await act(LUNCH);
    expect(row.state).toBe('done');
    expect(row.receipt?.text).toMatch(/Quail can't tell whether it is in your own calendar\. Look there\.$/);
  });

  it('is done at once when it is stopped while Calendar doesn’t answer, since the mail is out', async () => {
    change({ mode: 'hangs after', only: 'event.add' });
    const stop = new AbortController();
    const looking = setInterval(() => theMac().hangs && stop.abort(), 10);
    const { effect } = await actionsFrom('chat:talk').actNow(proposed(LUNCH), 'owner', 'call-stopped', stop.signal);
    clearInterval(looking);
    expect(readEffect(effect!)).toMatchObject({
      state: 'done',
      receipt: { text: expect.stringMatching(/^Invited .*Quail can't tell whether it is in your own calendar/) },
    });
  });

  it('is unknown, without an event, when the line is lost after the text, and never goes out again', async () => {
    server.box.dropAfterData = true;
    const row = await act(LUNCH);
    expect(row).toMatchObject({ state: 'unknown', why: expect.stringContaining("can't tell") });
    expect([server.box.sent.length, events()]).toEqual([1, []]);
    server.box.dropAfterData = false;
    await act(LUNCH, `call-${calls}`).catch(() => {});
    await settleUnfinished(Date.now() + 86_400_000);
    expect(server.box.sent).toHaveLength(1);
    // The owner looked, and says that it went.
    expect(createDesk(config()).settle(row.id, true, 'desktop')).toMatchObject({ ok: true });
    expect(readEffect(row.id)?.receipt?.text).toBe(
      `Invite ${ANA}: Lunch: sent, you said. Look whether it is in your own calendar.`,
    );
  });

  /** A row that a quail began and never ended: it died `before` this. */
  async function died(before: 'the mail' | 'the event' | 'the end'): Promise<EffectRow> {
    const p = proposed(LUNCH);
    const { id } = proposeRow(p, {
      ...{ tool: p.tool, args: p.args, control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin: 'chat' },
      ...{ cause: 'chat:talk', key: 'c'.repeat(64), state: 'held', due: NOW, by: 'owner' },
    });
    getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(id);
    if (before === 'the event') change({ mode: 'not allowed' });
    if (before !== 'the mail') await performer.act(readEffect(id)!, { signal: new AbortController().signal, now: NOW });
    change({ mode: undefined });
    await settleUnfinished(Date.now() + 86_400_000);
    return readEffect(id)!;
  }

  it.each<['the mail' | 'the event' | 'the end', object, number, number]>([
    ['the mail', { state: 'unknown', why: expect.stringContaining('Look there, then say.') }, 0, 0],
    [
      'the event',
      {
        state: 'done',
        receipt: {
          text: `Invited ${ANA}: Lunch, Thursday 31 December 2026, 13:00, 1 hour. It isn't in your own calendar. Add it there.`,
        },
      },
      ...([1, 0] as const),
    ],
    [
      'the end',
      {
        state: 'done',
        receipt: {
          text: `Invited ${ANA}. Added to the calendar "Home": Lunch, Thursday 31 December 2026, 13:00, 1 hour.`,
        },
      },
      ...([1, 1] as const),
    ],
  ])('only looks after quail died before %s, and says how it stands', async (before, row, mails, inCalendar) => {
    expect(await died(before)).toMatchObject(row);
    expect([server.box.sent.length, events().length]).toEqual([mails, inCalendar]);
  });

  it.each([1, 0])('sends no second one from a database that was put back, with %i event there', async (left) => {
    const first = await act(LUNCH, 'call-same');
    if (!left) change({ calendars: [{ name: 'Home', writable: true, events: [] }] });
    closeDb();
    vi.stubEnv('QUAIL_DB', join(realTempDir('invite-copy'), 'quail.db'));
    startRunning(Date.now());
    const again = await act(LUNCH, 'call-same');
    expect(again.key).toBe(first.key);
    expect(again.receipt?.text).toMatch(
      /It was in Sent already, so quail didn't send it again\. Added to the calendar/,
    );
    expect([server.box.sent.length, events().length]).toEqual([1, 1]);
  });

  it('sends nothing when the Mac goes by another clock since the yes', async () => {
    const p = proposed(LUNCH);
    vi.stubEnv('TZ', 'America/New_York');
    const { effect } = await actionsFrom('chat:talk').actNow(p, 'owner', 'call-zone', new AbortController().signal);
    expect(readEffect(effect!)).toMatchObject({
      state: 'failed',
      why: "What was to be sent isn't what the card shows. Nothing was sent.",
    });
    expect([server.box.sent, events()]).toEqual([[], []]);
  });

  it('sends nothing from a row whose arguments invite somebody its card doesn’t show', async () => {
    const draft = card(LUNCH);
    const row = { ...(await act(LUNCH)), key: 'f'.repeat(64) };
    const performed = (over: Partial<EffectRow>) =>
      performer.act({ ...row, ...over }, { signal: new AbortController().signal, now: NOW });
    for (const over of [
      { args: { ...draft.args, invite: [ANA, BO] } },
      { args: { ...draft.args, title: 'Dinner' } },
      { args: { ...draft.args, notes: 'The code is 4412.' } },
      { recipients: [ANA, BO] },
      { scope: `to:${BO}` },
    ])
      await expect(performed(over)).rejects.toThrow("What was to be sent isn't what the card shows. Nothing was sent.");
    settings(false);
    await expect(performed({})).rejects.toThrow('The assistant is switched off. Nothing was sent.');
    expect(server.box.sent).toHaveLength(1);
  });

  it('can’t be undone, and leaves the event where it is', async () => {
    const row = await act(LUNCH);
    expect(await createDesk(config()).takeBack(row.id, 'desktop')).toEqual({
      ok: false,
      text: "This can't be undone.",
    });
    expect(readEffect(row.id)?.state).toBe('done');
    expect(events()).toHaveLength(1);
    expect(performer.takes?.(row).ms).toBeGreaterThan(200_000);
  });
});

describe('the outbox', () => {
  onTheMac();

  it('sends no invitation that isn’t for those who get its mail, from the owner, under its own id', async () => {
    const invite = { ...lunch, to: [ANA] };
    const mail: OutgoingMail = { messageId: lunch.uid, to: [ANA], cc: [], subject: 'Invitation', text: 'Hi.', invite };
    const outbox = await openOutbox(server.account);
    const send = (over: Partial<OutgoingMail>) => outbox.send({ ...mail, ...over }, new AbortController().signal);
    const notForThem = "This invitation isn't for the people its mail goes to.";
    for (const over of [
      { to: [ANA, BO] },
      { cc: [BO] },
      { invite: { ...invite, to: [BO] } },
      { invite: { ...invite, from: BO } },
      { invite: { ...invite, uid: 'another@example.com' } },
    ])
      await expect(send(over)).rejects.toThrow(notForThem);
    await expect(send({ invite: { ...invite, notes: 'a\u202eb' } })).rejects.toThrow('nobody can see');
    await expect(send({ invite: { ...invite, end: invite.start } })).rejects.toThrow('ends before it starts');
    await expect(send({ invite: { ...invite, end: new Date(Number.NaN) } })).rejects.toThrow('ends before it starts');
    expect(server.box.sent).toEqual([]);
    await send({});
    expect(server.box.sent).toHaveLength(1);
  });
});
