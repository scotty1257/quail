import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { proposalOf } from '../src/agent/background';
import type { ApprovalRequest, Session } from '../src/agent/session';
import { editedCall } from '../src/agent/toolcall';
import { remindersTool } from '../src/apple';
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
import { parseArgs, type ToolContext, type ToolDef } from '../src/tools/registry';
import { FakeOllama } from './fake-ollama';
import { startMailServer } from './fakes/mail-server';
import { realTempDir, stubHome, toolCtx } from './helpers';

/**
 * An invitation (event.invite): its text in the calendar's own form, its card, and what goes out after the yes, to a mail
 * server on this Mac. People get one invitation or none. The event in the owner's own calendar is an act of its own, which
 * test/fakes/osascript.mjs does in Calendar's place.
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
  asked?: string[];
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
/** What a run in the background has, again for each try of it. */
const ofAJob = () =>
  createActions({ origin: () => 'initiative', cause: 'job:1', model: () => 'ornith', session: () => null });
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
      ],
      body: 'Bring Bo.\nAnd photos.',
    });
    // It goes in no calendar, so one that is named is neither kept nor shown.
    expect(card({ ...LUNCH, list: 'Ho\u200bme' })).toEqual(card(LUNCH));
    expect(draft).toEqual(card({ ...LUNCH, minutes: 90, place: 'Kungsgatan 12', notes: 'Bring Bo.\nAnd photos.' }));
    expect(draft.until).toBe(new Date(2026, 11, 31, 13, 1).getTime());
  });

  it('is a plain event when nobody is named', () => {
    const { invite: _, ...event } = LUNCH;
    for (const invite of [[], [''], [' '], [','], [';\n']])
      expect(draftOf({ ...LUNCH, invite })).toEqual(draftOf(event));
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
    ['everybody', ['all'], 'invite takes each person by name or address, not "all".'],
    ['everybody among others', [`${ANA}, ALL`], 'invite takes each person by name or address, not "all".'],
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

  it('speaks of nothing that this tool has no field for', () => {
    const wrong = [[OWN], ['all'], ['Zoe'], ['subject'], ['a b@c'], ['x@'], [',;'], ['no-reply@shop.example']];
    const long = { title: 'x'.repeat(200), place: 'y'.repeat(200), notes: 'z'.repeat(1000) };
    for (const invite of wrong)
      for (const words of [{}, long]) {
        const said = problem({ ...LUNCH, ...words, invite }) ?? '';
        expect(said).not.toMatch(/subject (?:is|holds)|\btext\b|\bcc\b|\bto is\b|new mail/);
      }
  });

  const ELSEWHERE = [
    ...['attendees', 'guests', 'invitees', 'participants', 'people', 'invites', 'to', 'cc', 'with', 'Invite'],
    ...['guest_list', 'INVITED', 'attendeeEmails', 'recipients'],
  ];
  const TO_INVITE =
    'Nothing was added. To invite people by mail, put them in invite: addresses, or names of people the user writes to. Otherwise leave this out.';
  const WHILE_OFF =
    "Nothing was added. Quail can't invite people while the assistant is off. To add the event alone, leave this out, and say that nobody was invited.";
  const parsing = (tool: ToolDef, args: Record<string, unknown>) => parseArgs(tool, args);
  const { invite: _invite, ...EVENT } = LUNCH;

  it.each(ELSEWHERE)('refuses an event with people in %s, and names the field for them', (field) => {
    for (const people of [[ANA], ANA, [{ email: ANA }], { email: ANA }]) {
      const wide = parsing(assistantRemindersTool, { ...EVENT, [field]: people });
      expect(wide).toMatchObject({ ok: false, error: expect.stringContaining(`- ${field}: ${TO_INVITE}`) });
      const narrow = parsing(remindersTool, { ...EVENT, [field]: people });
      const off = `- ${field}: ${WHILE_OFF}`;
      expect(narrow).toMatchObject({ ok: false, error: expect.stringContaining(off) });
    }
  });

  it('refuses invite itself while the assistant is off, and numbers that are words all the same', () => {
    const args = { ...EVENT, invite: [ANA] };
    expect(parsing(remindersTool, args)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`- invite: ${WHILE_OFF}`),
    });
    expect(parsing(assistantRemindersTool, { ...EVENT, minutes: '30', guests: [ANA] })).toMatchObject({ ok: false });
  });

  it.each<[string, unknown]>([
    ...['none', 'None', 'null', 'N/A', 'n/a', '[]', '""', 'me', '["me"]', 'me, none', 'the owner', 'nobody'].map(
      (said): [string, unknown] => ['attendees', said],
    ),
    ['attendees', ['me']],
    ['guests', ['none', '']],
    ['participants', { name: 'me' }],
    ['with', 'Ana'],
    ['to', 'Home'],
    ['to', 'noon'],
    ['to', 'Friday 14:00'],
    ['cc', 'Ana'],
    ['with', ['me']],
  ])('adds the event as before with %s: %j', (field, value) => {
    for (const tool of [assistantRemindersTool, remindersTool])
      expect(parsing(tool, { ...EVENT, [field]: value })).toEqual({ ok: true, args: EVENT });
  });

  it.each<[string, unknown]>([
    ['attendees', 'Ana'],
    ['attendees', ['me', 'Ana']],
    ['guests', 'me and Ana'],
    ['people', [{ name: 'Ana' }]],
    ['to', `Ana <${ANA}>`],
    ['with', ['Ana']],
    ['cc', ['me', 'Bo']],
    ['with', { email: ANA }],
  ])('refuses it with %s: %j', (field, value) => {
    for (const tool of [assistantRemindersTool, remindersTool])
      expect(parsing(tool, { ...EVENT, [field]: value })).toMatchObject({ ok: false });
  });

  it('takes every other call as before, and drops what it has no field for', () => {
    for (const tool of [assistantRemindersTool, remindersTool]) {
      for (const nobody of [[], '', null, [''], false])
        expect(parsing(tool, { ...EVENT, attendees: nobody })).toEqual({ ok: true, args: EVENT });
      expect(parsing(tool, { ...EVENT, color: 'red', minutes: '30' })).toEqual({
        ok: true,
        args: { ...EVENT, minutes: 30 },
      });
      for (const time of ['2026-12-31 14:00', '14:00'])
        expect(parsing(tool, { ...EVENT, to: time })).toEqual({ ok: true, args: EVENT });
      const looks = { action: 'events', when: '2026-12-31' };
      expect(parsing(tool, { ...looks, with: 'Ana' })).toEqual({ ok: true, args: looks });
      expect(editedCall(tool, EVENT, { color: 'red' })).toEqual({ problem: 'reminders has no argument named color' });
    }
  });

  it('says who was invited to it before, since that invitation stays', async () => {
    const asks = (args: Args) => card({ ...LUNCH, ...args }).asks;
    await act({ ...LUNCH, invite: [ANA, BO] });
    const stays = 'for Thursday 31 December 2026, 13:00. That invitation stays';
    expect(asks({ when: '2026-12-31 14:00' })).toBe(`${ANA} was already invited ${stays}`);
    expect(asks({ when: '2026-12-31 14:00', invite: [BO, ANA] })).toBe(`${ANA}, ${BO} were already invited ${stays}`);
    expect(asks({ title: 'Dinner' })).toBeUndefined();
    expect(asks({ invite: ['dana@example.com'] })).toBeUndefined();
    getDb().exec("UPDATE effects SET state = 'undone' WHERE id = 1");
    expect(asks({})).toBeUndefined();
  });

  it.each<[string, string, boolean]>([
    ['some hours later', '2026-12-31 19:00', true],
    ['on the day after', '2027-01-01 13:00', true],
    ['two days sooner', '2026-12-29 13:00', true],
    ['all that day', '2026-12-31', true],
    ['after a weekend', '2027-01-04 13:00', true],
    ['a week later', '2027-01-07 13:00', false],
    ['a week later, a day sooner', '2027-01-06 13:00', false],
    ['a month later', '2027-01-31 13:00', false],
  ])('speaks of it for an event %s: %s, %s', async (_, when, warns) => {
    await act(LUNCH);
    expect(card({ ...LUNCH, when }).asks !== undefined).toBe(warns);
  });

  it('says so of one nobody can tell about, and leaves out who was turned away', async () => {
    server.box.refuses.add(BO);
    await act({ ...LUNCH, invite: [ANA, BO] });
    expect(card({ ...LUNCH, invite: [BO] }).asks).toBeUndefined();
    server.box.refuses.clear();
    server.box.dropAfterData = true;
    await act({ ...LUNCH, title: 'Tea' });
    expect(card({ ...LUNCH, title: 'Tea' }).asks).toBe(
      `${ANA} may already have been invited for Thursday 31 December 2026, 13:00. That invitation stays`,
    );
  });

  it('counts as sending something out, and a plain event doesn’t', () => {
    const sends = (args: Args) => assistantRemindersTool.sendsTo?.(args);
    expect([sends(LUNCH), sends({ ...LUNCH, invite: [''] }), sends(EVENT)]).toEqual([true, undefined, undefined]);
  });

  it('asks in a conversation with money records with all that it would tell, and says where that goes', () => {
    const why = (args: Args, holdsMoney = true) =>
      assistantRemindersTool.alwaysAsk?.(args as never, ctx({ holdsMoney })) as string;
    expect(why({ ...LUNCH, invite: [ANA, BO], place: 'Café Å', notes: 'I owe 300.' })).toBe(
      `send “Lunch, I owe 300., Café Å, 2026-12-31 13:00, ${ANA}, ${BO}” from a conversation with your money records: the invitation goes to other people, and other chats can read of it, also ones on hosted models`,
    );
    expect(why(LUNCH, false)).toBeUndefined();
    expect(why(EVENT)).toMatch(/^save “Lunch, .* other chats can read it/);
  });

  it('says in such a conversation as well who was invited before', async () => {
    await act(LUNCH);
    expect(assistantRemindersTool.alwaysAsk?.(LUNCH as never, ctx({ holdsMoney: true }))).toMatch(
      /hosted models\. ana@example\.com was already invited for .* That invitation stays$/,
    );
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
    expect(readEffect(1)).toMatchObject({ state: 'waiting', kind: 'event.invite', args: { invite: [ANA] } });
    expect(readEffect(1)?.args).not.toHaveProperty('list');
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

  function chat(): Session {
    const own = config();
    return createSession({
      config: {
        ...{ ...own, host: fake.host, grounding: 'off', checkpoints: false },
        models: { ...own.models, chat: 'small', heavy: 'big', fast: 'small' },
      },
      ...{ mode: 'chat', cwd: realTempDir('invite-chat'), model: 'small' },
    });
  }

  /** One turn in which the model makes these calls, and what the owner was asked before them. */
  async function calling(s: Session, args: Args | Args[], answer: 'yes' | 'no'): Promise<ApprovalRequest[]> {
    const calls = [args].flat().map((one) => ({ function: { name: 'reminders', arguments: one } }));
    fake.script = [{ tool_calls: calls }, { content: 'done' }];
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
    const s = chat();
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

  const { invite: _, ...EVENT } = LUNCH;
  const rowsNow = () => [1, 2, 3].flatMap((id) => readEffect(id) ?? []);

  it.each<[string, (s: Session) => Promise<ApprovalRequest[]>]>([
    ['in one turn', (s) => calling(s, [LUNCH, EVENT], 'yes')],
    ['in two turns', async (s) => [...(await calling(s, LUNCH, 'yes')), ...(await calling(s, EVENT, 'yes'))]],
  ])('adds the event as an act of its own behind the invitation, %s', async (_, both) => {
    const asked = await both(chat());
    expect(asked.map(({ shown }) => shown?.title)).toEqual([`Invite ${ANA}: Lunch`, 'Add an event: Lunch']);
    const [invited, added, ...more] = rowsNow();
    expect([invited, added]).toMatchObject([
      { kind: 'event.invite', state: 'done' },
      { kind: 'event.add', state: 'done', recipients: [] },
    ]);
    expect(more).toEqual([]);
    expect(added.key).not.toBe(invited.key);
    expect(added.cause).not.toBe(invited.cause);
    expect([server.box.sent.length, events().length]).toEqual([1, 1]);

    // The event is taken back by itself, and the invitation stays what it is.
    const desk = createDesk(config());
    expect(await desk.takeBack(invited.id, 'desktop')).toMatchObject({ ok: false });
    expect(events()).toHaveLength(1);
    expect(await desk.takeBack(added.id, 'desktop')).toMatchObject({ ok: true });
    expect(events()).toEqual([]);
    expect(rowsNow().map(({ state }) => state)).toEqual(['done', 'undone']);
    expect(server.box.sent).toHaveLength(1);
  });

  it('asks about a second invitation with what stays of the first', async () => {
    const s = chat();
    await calling(s, LUNCH, 'yes');
    const [request] = await calling(s, { ...LUNCH, when: '2026-12-31 14:00' }, 'no');
    const stays = `${ANA} was already invited for Thursday 31 December 2026, 13:00. That invitation stays`;
    expect(request.shown?.rows.at(-1)).toEqual({ label: 'Invited before', value: `${stays}.` });
    // It goes out all the same, after a yes, and the mail doesn't speak of it.
    await calling(s, { ...LUNCH, when: '2026-12-31 14:00' }, 'yes');
    expect(server.box.sent).toHaveLength(2);
    expect(partsOf(server.box.sent[1].raw)[0].text).not.toMatch(/already/);
  });

  it('asks before it moves an event that somebody may have been invited to', async () => {
    const s = chat();
    await calling(s, EVENT, 'yes');
    server.box.dropAfterData = true;
    await calling(s, LUNCH, 'yes');
    server.box.dropAfterData = false;
    await calling(s, { ...LUNCH, invite: [BO] }, 'yes');
    await calling(s, { action: 'events', when: '2026-12-31' }, 'yes');
    const [request] = await calling(s, { action: 'move_event', id: 1, when: '2026-12-31 15:00' }, 'no');
    expect(request.reason).toContain(
      `${BO} was invited to this and ${ANA} may have been invited to this, and moving it here doesn't tell them`,
    );
  });

  it('asks before it moves an event people were invited to, by the title and time the event has now', async () => {
    const s = chat();
    await calling(s, [{ ...LUNCH, invite: [ANA, BO] }, EVENT], 'yes');
    /** Looks the events up again, and gives why quail asks before it moves the one. */
    const asksToMove = async () => {
      await calling(s, { action: 'events', when: '2026-12-31' }, 'yes');
      const id = Number(getDb().prepare("SELECT max(id) AS id FROM seen WHERE what = 'event'").get()?.id);
      return (await calling(s, { action: 'move_event', id, when: '2026-12-31 15:00' }, 'no'))[0]?.reason;
    };
    const changed = (over: Partial<FakeEvent>) => {
      const now = theMac();
      Object.assign(now.calendars[0].events[0], over);
      change(now);
    };
    const why = `${ANA}, ${BO} were invited to this, and moving it here doesn't tell them`;
    expect(await asksToMove()).toContain(why);
    changed({ title: 'Lunch\u200b' });
    expect(await asksToMove()).toContain(why);
    changed({ title: 'Haircut' });
    expect(await asksToMove()).toContain('it changes something that is there already');
    changed({ title: 'Lunch', start: '2026,12,31,45000' });
    expect(await asksToMove()).toContain('it changes something that is there already');
  });
});

describe('in the background', () => {
  onTheMac();

  it('takes the event of a run for no second try of its invitation', async () => {
    const actions = ofAJob();
    const { invite: _, ...event } = LUNCH;
    const told: string[] = [];
    for (const args of [LUNCH, event, LUNCH]) {
      const p = proposalOf(assistantRemindersTool, args, card(args, ctx({ background })), OWNER_SAID);
      told.push((await actions.propose(p, undefined, new AbortController().signal)).output);
    }
    const rows = [1, 2, 3].flatMap((id) => readEffect(id) ?? []);
    expect(rows.map(({ kind, state }) => [kind, state])).toEqual([
      ['event.invite', 'waiting'],
      ['event.add', 'waiting'],
    ]);
    expect(rows[0].key).not.toBe(rows[1].key);
    expect(told[2]).toContain('This was already proposed');
  });
});

describe('the card of a second invitation in the background', () => {
  onTheMac();

  it('asks because of the first, and has to be read again when there is news of it', async () => {
    const later = { ...LUNCH, when: '2026-12-31 14:00' };
    const p = proposalOf(assistantRemindersTool, later, card(later, ctx({ background })), OWNER_SAID);
    await ofAJob().propose(p, undefined, new AbortController().signal);
    await act(LUNCH);
    const desk = createDesk(config());
    const yes = () => {
      const { digest, why } = readEffect(1)!;
      return desk.answer(1, digest, { answer: 'yes', why: why ?? undefined }, 'desktop');
    };
    expect(await yes()).toMatchObject({ ok: false });
    const stays = `${ANA} was already invited for Thursday 31 December 2026, 13:00. That invitation stays`;
    expect(readEffect(1)).toMatchObject({ state: 'waiting', why: expect.stringContaining(stays) });
    expect(await yes()).toMatchObject({ ok: true });
    expect(server.box.sent).toHaveLength(2);
  });
});

describe('a run in the background that starts again', () => {
  onTheMac();
  /** What a new try of the run proposes: how many rows there are after it, and what it was told. */
  async function tries(...given: Args[]): Promise<{ rows: number; told: string[] }> {
    const [actions, told] = [ofAJob(), [] as string[]];
    for (const args of given) {
      const p = proposalOf(assistantRemindersTool, args, card(args, ctx({ background })), OWNER_SAID);
      told.push((await actions.propose(p, undefined, new AbortController().signal)).output);
    }
    return { rows: Number(getDb().prepare('SELECT count(*) AS n FROM effects').get()?.n), told };
  }
  const ALREADY = /^This was already proposed/;

  it.each<[string, Args]>([
    ['one more of them', { invite: [ANA, BO] }],
    ['another title', { title: 'Lunch with Ana' }],
    ['another length', { minutes: 90 }],
    [
      'all of it in other words',
      { title: 'Ana and Bo', invite: [BO, ANA], minutes: 30, place: 'Café Å', notes: 'Hi.' },
    ],
  ])('invites nobody twice for one start, with %s', async (_, over) => {
    expect((await tries(LUNCH)).rows).toBe(1);
    const again = await tries({ ...LUNCH, ...over });
    expect([again.rows, again.told]).toEqual([1, [expect.stringMatching(ALREADY)]]);
    // Also in the same try, and after the owner's no.
    getDb().exec("UPDATE effects SET state = 'declined', decided = 1, decided_by = 'owner' WHERE id = 1");
    expect((await tries(LUNCH, { ...LUNCH, ...over })).rows).toBe(1);
  });

  it('has a card for each of two events, and for somebody else at the same time', async () => {
    const dinner = { ...LUNCH, title: 'Dinner', when: '2026-12-31 19:00' };
    expect((await tries(LUNCH, dinner, { ...LUNCH, invite: [BO] })).rows).toBe(3);
    const again = await tries({ ...dinner, invite: [ANA, BO] }, LUNCH);
    expect([again.rows, again.told]).toEqual([3, [expect.stringMatching(ALREADY), expect.stringMatching(ALREADY)]]);
  });

  it('knows the card the owner changed to another time for the one it asked for', async () => {
    await tries(LUNCH);
    const row = readEffect(1)!;
    const answer = { answer: 'yes', edit: { when: '2026-12-31 14:00' }, why: row.why ?? undefined } as const;
    expect(await createDesk(config()).answer(1, row.digest, answer, 'desktop')).toMatchObject({ ok: true });
    for (const invite of [[ANA], [ANA, BO]]) {
      const again = await tries({ ...LUNCH, invite });
      expect([again.rows, again.told]).toEqual([2, [expect.stringContaining('It was done at')]]);
    }
    expect(server.box.sent).toHaveLength(1);
  });
});

describe('what the model is told of an invitation', () => {
  onTheMac();
  const NEXT = "If it isn't in the calendar yet, add it there with add_event, without invite.";
  const SAID = `Invited ${ANA}: Lunch, Thursday 31 December 2026, 13:00, 1 hour. Quail added nothing to your own calendar.`;
  const actNow = (args: Args, callId = 'call-told') =>
    actionsFrom('chat:talk').actNow(proposed(args), 'owner', callId, new AbortController().signal);

  it('has how to add the event, which the owner isn’t told', async () => {
    const { output, effect } = await actNow(LUNCH);
    expect(output).toBe(`${SAID} ${NEXT}`);
    const desk = createDesk(config());
    expect(readEffect(effect!)?.receipt?.text).toBe(SAID);
    expect(JSON.stringify([readEffect(effect!), desk.view(), desk.receipts({})])).not.toContain('without invite');
  });

  it('has it when the line was lost and the mail is found in Sent at once, and not when nothing shows it', async () => {
    server.box.dropAfterData = true;
    const unsure = await actNow(LUNCH, 'call-unsure');
    expect(readEffect(unsure.effect!)?.state).toBe('unknown');
    expect(unsure.output).not.toContain(NEXT);
    server.box.asGmail();
    const found = await actNow(LUNCH, 'call-found');
    expect(readEffect(found.effect!)).toMatchObject({ state: 'done', receipt: { text: SAID } });
    expect(found.output).toBe(`${SAID} ${NEXT}`);
  });

  it('doesn’t have it when the mail was found after a crash: the next try hears only that it was done', async () => {
    const p = proposalOf(assistantRemindersTool, LUNCH, card(LUNCH, ctx({ background })), OWNER_SAID);
    const again = () => ofAJob().propose(p, undefined, new AbortController().signal);
    const { effect } = await again();
    const set = getDb().prepare('UPDATE effects SET state = ?, due = ?, decided = ?, decided_by = ? WHERE id = ?');
    set.run('held', NOW, NOW, 'owner', effect!);
    set.run('sending', NOW, NOW, 'owner', effect!);
    await performerOf('event.invite').act(readEffect(effect!)!, { signal: new AbortController().signal, now: NOW });
    await settleUnfinished(Date.now() + 86_400_000);
    expect(readEffect(effect!)).toMatchObject({ state: 'done', receipt: { text: SAID } });
    const { output } = await again();
    expect(output).toMatch(/^This was already proposed at .* It was done at .* Do not make the call again\.$/);
    expect(server.box.sent).toHaveLength(1);
  });

  it('speaks of the calendar to nobody while an event of quail’s with this title and start is there', async () => {
    const { invite: _, ...event } = LUNCH;
    const added = await actNow({ ...event, minutes: 30, list: 'Home' }, 'call-event');
    const invited = `Invited ${ANA}: Lunch, Thursday 31 December 2026, 13:00, 1 hour.`;
    const second = await actNow(LUNCH, 'call-second');
    expect([second.output, readEffect(second.effect!)?.receipt?.text]).toEqual([invited, invited]);
    // Another start is another event, and one that was taken back is there no more.
    expect((await actNow({ ...LUNCH, when: '2026-12-31 14:00' }, 'call-later')).output).toContain(NEXT);
    expect(await createDesk(config()).takeBack(added.effect!, 'desktop')).toMatchObject({ ok: true });
    expect((await actNow(LUNCH, 'call-third')).output).toBe(`${SAID} ${NEXT}`);
  });

  it('has it for no event, and for no invitation that failed', async () => {
    const { invite: _, ...event } = LUNCH;
    expect((await actNow(event)).output).not.toContain(NEXT);
    server.box.refuses.add(ANA);
    expect((await actNow(LUNCH, 'call-refused')).output).not.toContain(NEXT);
  });
});

describe('inviting', () => {
  onTheMac();
  const performer = performerOf('event.invite');
  const ID = /^[0-9a-f]{32}@example\.com$/;

  it('sends one mail with the invitation in it, and writes to nothing else', async () => {
    const row = await act({ ...LUNCH, place: 'Café Å', notes: 'Bring Bo.', invite: [ANA, BO] });
    expect(row).toMatchObject({ state: 'done', decidedBy: 'owner' });
    expect(row.receipt).toEqual({
      text: `Invited ${ANA}, ${BO}: Lunch, Thursday 31 December 2026, 13:00, 1 hour. Quail added nothing to your own calendar.`,
      ref: { messageId: expect.stringMatching(ID) },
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
    for (const { text } of [...parts, { text: raw }]) expect(text).not.toMatch(/quail:\/\//);
    // Calendar was not even asked.
    expect([events(), theMac().asked]).toEqual([[], undefined]);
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

  it('has failed when the mail did not go', async () => {
    server.box.refuses.add(ANA);
    expect(await act(LUNCH)).toMatchObject({ state: 'failed', why: expect.stringContaining(`refused ${ANA}`) });
    expect(events()).toEqual([]);
  });

  it('says who the server refused, when others were invited', async () => {
    server.box.refuses.add(BO);
    const { state, receipt } = await act({ ...LUNCH, invite: [ANA, BO] });
    expect(state).toBe('done');
    expect(receipt?.text).toMatch(
      new RegExp(
        `^Invited ${ANA}: Lunch, .* 1 hour\\. The mail server refused ${BO}\\. Quail added nothing to your own calendar\\.$`,
      ),
    );
  });

  it('takes the longest words that a card takes', async () => {
    const long = { title: 'x'.repeat(200), place: 'y'.repeat(200), notes: 'z'.repeat(1000) };
    expect(await act({ ...LUNCH, ...long })).toMatchObject({ state: 'done' });
    expect(server.box.sent).toHaveLength(1);
  });

  it('is unknown when the line is lost after the text, and never goes out again', async () => {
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
    expect(readEffect(row.id)?.receipt?.text).toBe(`Invite ${ANA}: Lunch: done, you said.`);
  });

  it.each([0, 1])('only looks in Sent after quail died, with %i mail sent by then', async (sent) => {
    const p = proposed(LUNCH);
    const { id } = proposeRow(p, {
      ...{ tool: p.tool, args: p.args, control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin: 'chat' },
      ...{ cause: 'chat:talk', key: 'c'.repeat(64), state: 'held', due: NOW, by: 'owner' },
    });
    getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(id);
    if (sent) await performer.act(readEffect(id)!, { signal: new AbortController().signal, now: NOW });
    await settleUnfinished(Date.now() + 86_400_000);
    const text = `Invited ${ANA}: Lunch, Thursday 31 December 2026, 13:00, 1 hour. Quail added nothing to your own calendar.`;
    expect(readEffect(id)).toMatchObject(
      sent
        ? { state: 'done', receipt: { text } }
        : { state: 'unknown', why: expect.stringContaining('Look there, then say.') },
    );
    expect([server.box.sent.length, events()]).toEqual([sent, []]);
  });

  it('sends no second one from a database that was put back', async () => {
    const first = await act(LUNCH, 'call-same');
    closeDb();
    vi.stubEnv('QUAIL_DB', join(realTempDir('invite-copy'), 'quail.db'));
    startRunning(Date.now());
    const again = await act(LUNCH, 'call-same');
    expect(again.key).toBe(first.key);
    expect(again.receipt?.text).toMatch(
      / 1 hour\. It was in Sent already, so quail didn't send it again\. Quail added nothing to your own calendar\.$/,
    );
    expect([server.box.sent.length, events()]).toEqual([1, []]);
  });

  it('has failed, and is not unknown, when something breaks before the mail is ready', async () => {
    const p = proposed(LUNCH);
    const zone = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new RangeError('no such zone');
    });
    const { effect } = await actionsFrom('chat:talk').actNow(p, 'owner', 'call-broken', new AbortController().signal);
    zone.mockRestore();
    expect(readEffect(effect!)).toMatchObject({
      state: 'failed',
      why: "Quail couldn't get this mail ready to send. Nothing was sent.",
    });
    expect(server.box.sent).toEqual([]);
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

  it('can’t be undone', async () => {
    const row = await act(LUNCH);
    expect(await createDesk(config()).takeBack(row.id, 'desktop')).toEqual({
      ok: false,
      text: "This can't be undone.",
    });
    expect(readEffect(row.id)?.state).toBe('done');
    expect(performer.takes?.(row).ms).toBe(performerOf('mail.send').takes?.(row).ms);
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
