import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proposalOf } from '../src/agent/background';
import type { BackgroundHost } from '../src/autonomy/background';
import { digestOf, type Json } from '../src/autonomy/digest';
import type { EffectDraft } from '../src/autonomy/effect';
import { KINDS, type Kind, specOf } from '../src/autonomy/kinds';
import { type Label, OWNER_SAID } from '../src/autonomy/label';
import { DEFAULTS } from '../src/config';
import type { NewItem } from '../src/keeper/types';
import { canSandbox } from '../src/sandbox';
import { addToInbox, proposeRow, putStateRow, type Seen, see } from '../src/store/assistant';
import { addTodo, closeDb, getDb, setTodoDone, todoById } from '../src/store/db';
import { EDITABLE, effectTool } from '../src/tools/assistant/effecttools';
import { DRAFT_ASKS } from '../src/tools/assistant/mail';
import { parseArgs, type ToolContext, toOllamaTool } from '../src/tools/registry';
import { realTempDir, toolCtx } from './helpers';

/**
 * What the tools say a call would do (ToolDef.effect), one row of the table for each kind that a tool can propose. A
 * yes is a yes to the card, so every argument that decides what happens is on it, in words made by code (I22).
 */

const FROM_ANA: Label = { writers: ['mail:ana@example.com'], holds: { mail: ['ana@example.com'] } };

const FROM_THE_APPS: Label = { writers: ['unknown'], holds: { calendar: [] } };
type Event = Extract<Seen, { what: 'event' }>['data'];
const anEvent = (title: string, over: Partial<Event> = {}): Seen => ({
  ...{ what: 'event', external: `uid-${title}`, label: FROM_THE_APPS },
  data: {
    ...{ title, calendar: 'Home', start: '2026-12-31 14:00:00', end: '2026-12-31 14:45:00' },
    ...{ allDay: false, repeats: false, guests: 0, canChange: true },
    ...over,
  },
});
const aReminder = (title: string, due: string | null): Seen => ({
  ...{ what: 'reminder', external: `id-${title}`, label: FROM_ANA, data: { title, list: 'Family', due } },
});
/** What the look-ups of `reminders` have shown, by number. */
const SEEN: Seen[] = [
  anEvent('Dentist'), // #1
  aReminder('Renew the passport', '2026-12-31 09:00:00'), // #2
  anEvent('Standup', { repeats: true }), // #3
  anEvent('Review', { guests: 2 }), // #4
  anEvent('New Year', { calendar: 'Holidays', canChange: false }), // #5
  anEvent('Trip', { allDay: true, start: '2026-12-30', end: '2026-12-31' }), // #6
  anEvent('x'.repeat(201)), // #7
  anEvent('Lunch', { guests: -1 }), // #8, whose guests couldn't be read
  aReminder('Water the\nplants', null), // #9
  aReminder('Pay the rent', '2027-01-01 00:00:00'), // #10
  aReminder('x'.repeat(201), null), // #11
];

const realPlatform = process.platform;
const pretendPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

beforeEach(() => {
  pretendPlatform('darwin'); // `notes` is another tool elsewhere
  vi.stubEnv('QUAIL_DB', join(realTempDir('kinds'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('kinds-config'));
  addTodo('Water the plants', undefined, JSON.stringify(FROM_ANA)); // #1
  addTodo('Pay the rent', undefined, undefined); // #2
  setTodoDone(2, true);
  addTodo('x'.repeat(201), undefined, undefined); // #3
  see(SEEN, 0);
  addToInbox(LUNCH, 0); // #1
  addToInbox(shopMail('order-1@shop.example', 'Your order'), 0); // #2
  addToInbox(shopMail('order-2@shop.example', 'It is on its way'), 0); // #3
  putStateRow('mail.labels', JSON.stringify({ gmail: true, names: ['Receipts', 'Travel'] }), 0);
});
afterEach(() => {
  pretendPlatform(realPlatform);
  closeDb();
  vi.unstubAllEnvs();
});

type Args = Record<string, string | number | boolean | number[] | string[]>;

/** The folder of the run, which only a command goes by. */
const PROJECT = realTempDir('kinds-project');

/** The owner's mail account, and a mail from Ana in it. */
const OWN = 'me@example.com';
const MAIL = { ...DEFAULTS.mail, address: OWN, imap: 'imap.example.com:993', smtp: 'smtp.example.com:465' };
const THREAD = 'lunch-1@example.com';
const LUNCH = {
  ...{ source: 'mail', external: `in:${THREAD}`, kind: 'mail.new', at: 0, who: 'mail:ana@example.com', thread: THREAD },
  ...{ title: 'Lunch', body: 'Thursday at one?', label: FROM_ANA },
  data: {
    ...{ uid: 1, validity: 1, from: 'ana@example.com', to: [OWN], cc: ['bo@example.org'], messageId: THREAD },
    ...{ references: [], files: [], proven: true },
  },
} satisfies NewItem;

/** A mail from a shop, proven by the owner's server and sorted as one that can wait. */
function shopMail(messageId: string, title: string): NewItem {
  const from = 'news@shop.example';
  const label: Label = { writers: [`domain:shop.example`], holds: { mail: [from] } };
  return {
    ...{ source: 'mail', external: `in:${messageId}`, kind: 'mail.new', at: 0, who: `mail:${from}`, title, label },
    data: {
      ...{ uid: 2, validity: 1, from, to: [OWN], cc: [], messageId, references: [], files: [], proven: true },
      sorted: 'drop',
    },
  };
}

const background = { run: { id: 'run-1', cause: 'job:1' }, since: 0 } as unknown as BackgroundHost;
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  ...toolCtx(PROJECT, { ...structuredClone(DEFAULTS), mail: MAIL }),
  ...{ background, hasRead: OWNER_SAID },
  ...over,
});

/** What a call of `tool` would do, after the checks its arguments get in a session. */
function drafted(tool: string, args: Args, context = ctx()) {
  const def = effectTool(tool)!;
  const parsed = parseArgs(def, { ...args });
  if (!parsed.ok) throw new Error(parsed.error);
  return def.effect?.(parsed.args as never, context);
}

/** The same as it is written down: its row's arguments, and what a yes to it is a yes to. */
function written(tool: string, args: Args) {
  const p = proposalOf(effectTool(tool)!, args, drafted(tool, args) as EffectDraft, OWNER_SAID);
  return { args: p.args, digest: digestOf({ ...p, shown: p.shown as unknown as Json }) };
}

interface Case {
  kind: Kind;
  tool: string;
  args: Args;
  scope: string;
  /** Who but the owner will see it, where anybody will. */
  recipients?: string[];
  title: string;
  rows: [label: string, value: string][];
  body?: string;
  /** The arguments that decide nothing about what happens, so the card leaves them out. */
  silent?: string[];
  /** How the card says an argument, where that isn't as it was given. */
  said?: Record<string, string>;
  /** Where the same call lands in a chat, for a kind that goes through a row there too. */
  inChat?: { scope: string; asks?: string };
  /** Why it waits for the owner in the background too, whatever they allowed. */
  asks?: string;
  /** Arguments that make it another way of saying it, such as a draft's number in place of a text: not tried here. */
  others?: string[];
}

const THURSDAY = 'Thursday 31 December 2026';
const MAY_REPEAT = "it changes something that is there already, and if it repeats, quail can't take it back";

const COMMAND: Case = {
  ...{ kind: 'command.run', tool: 'run_command', scope: `folder:${PROJECT}`, title: `Run a command in ${PROJECT}` },
  args: { command: 'npm ci &&\n\tnpm test', timeout_sec: 600 },
  said: { timeout_sec: '10 minutes' },
  rows: [
    ['Folder', PROJECT],
    ['Time limit', '10 minutes. A service or an app that it starts can go on after that.'],
    [
      'Sandbox',
      [
        'It can read most files and use the network.',
        'It can write only in this folder, temporary folders and package caches.',
        "It can't make macOS open or control another app for it: quail's sandbox blocks that too.",
      ].join(' '),
    ],
  ],
  body: 'npm ci &&\n\tnpm test',
};

/** A file that goes with a mail. */
const PLAN = join(PROJECT, 'Plan for Ana.txt');
writeFileSync(PLAN, 'Day one.');

const CASES: Case[] = [
  ...(canSandbox ? [COMMAND] : []),
  {
    ...{ kind: 'todo.add', tool: 'todos', scope: 'todos', title: 'Add a to-do: Call the dentist', silent: ['action'] },
    args: { action: 'add', text: 'Call the dentist', due: '2026-12-31' },
    said: { due: 'Thursday 31 December 2026' },
    rows: [
      ['To-do', 'Call the dentist'],
      ['Due', 'Thursday 31 December 2026'],
    ],
  },
  {
    ...{ kind: 'todo.done', tool: 'todos', scope: 'todos', title: 'Tick off: Water the plants', silent: ['action'] },
    args: { action: 'done', id: 1 },
    rows: [
      ['To-do', 'Water the plants'],
      ['Number', '#1'],
    ],
  },
  {
    ...{ kind: 'memory.save', tool: 'memory', scope: 'memory', title: 'Remember this', silent: ['action'] },
    args: { action: 'save', text: 'The user likes tea.\nNot coffee.' },
    rows: [],
    body: 'The user likes tea.\nNot coffee.',
  },
  {
    ...{ kind: 'note.add', tool: 'notes', scope: 'folder:Quail', title: 'Add a note: Boiler', silent: ['action'] },
    args: { action: 'add', title: 'Boiler', text: 'The code is 4412.\n\n  Call Bob.' },
    rows: [['Folder', 'Quail']],
    body: 'Boiler\nThe code is 4412.\n\n  Call Bob.',
    inChat: { scope: 'folder:default' },
  },
  {
    ...{ kind: 'reminder.add', tool: 'reminders', scope: 'list:Family', title: 'Add a reminder: Renew the passport' },
    args: {
      ...{ action: 'add', title: 'Renew the passport', when: '2026-12-31', notes: 'Bring photos.\nTwo.' },
      list: 'Family',
    },
    silent: ['action', 'title'],
    said: { when: `${THURSDAY}, 09:00` },
    rows: [
      ['List', '"Family"'],
      ['When', `${THURSDAY}, 09:00`],
    ],
    body: 'Bring photos.\nTwo.',
    inChat: { scope: 'list:Family', asks: 'other people may see the list "Family"' },
  },
  {
    ...{ kind: 'reminder.done', tool: 'reminders', scope: 'list:Family', title: 'Tick off: Renew the passport' },
    args: { action: 'done', id: 2 },
    silent: ['action'],
    said: { id: `${THURSDAY}, 09:00` },
    rows: [
      ['List', '"Family"'],
      ['Due', `${THURSDAY}, 09:00`],
    ],
    inChat: { scope: 'list:Family', asks: MAY_REPEAT },
    asks: MAY_REPEAT,
  },
  {
    ...{ kind: 'event.add', tool: 'reminders', scope: 'calendar:Home', title: 'Add an event: Dentist' },
    args: {
      ...{ action: 'add_event', title: 'Dentist', when: '2026-12-31 14:00', minutes: 45 },
      ...{ place: 'Kungsgatan 12', notes: 'Fasting.', list: 'Home' },
    },
    silent: ['action', 'title'],
    said: { when: `${THURSDAY}, 14:00`, minutes: '45 minutes' },
    rows: [
      ['Calendar', '"Home"'],
      ['When', `${THURSDAY}, 14:00`],
      ['How long', '45 minutes'],
      ['Where', 'Kungsgatan 12'],
    ],
    body: 'Fasting.',
    inChat: { scope: 'calendar:Home', asks: 'other people may see the calendar "Home"' },
  },
  {
    ...{ kind: 'event.invite', tool: 'reminders', scope: 'to:ana@example.com', title: 'Invite ana@example.com: Lunch' },
    args: {
      ...{ action: 'add_event', title: 'Lunch', when: '2026-12-31', place: 'Kungsgatan 12', notes: 'Bring Bo.' },
      invite: ['ana@example.com'],
    },
    ...{ recipients: ['ana@example.com'], silent: ['action', 'title'] },
    said: { when: THURSDAY },
    rows: [
      ['To', 'ana@example.com'],
      ['When', THURSDAY],
      ['How long', 'all day'],
      ['Where', 'Kungsgatan 12'],
    ],
    body: 'Bring Bo.',
    inChat: { scope: 'to:ana@example.com' },
  },
  {
    ...{ kind: 'event.move', tool: 'reminders', scope: 'calendar:Home', title: 'Move an event: Dentist' },
    args: { action: 'move_event', id: 1, when: '2027-01-01 10:00', minutes: 60 },
    silent: ['action'],
    said: { id: `${THURSDAY}, 14:00`, when: 'Friday 1 January 2027, 10:00', minutes: '1 hour' },
    rows: [
      ['Calendar', '"Home"'],
      ['From', `${THURSDAY}, 14:00`],
      ['To', 'Friday 1 January 2027, 10:00'],
      ['How long', '1 hour'],
    ],
    inChat: { scope: 'calendar:Home', asks: 'it changes something that is there already' },
  },
  {
    ...{ kind: 'mail.send', tool: 'mail', scope: 'to:ana@example.com', title: 'Send a mail to ana@example.com' },
    args: { action: 'send', thread: THREAD, text: 'Thursday at one works.\n\nSee you.' },
    ...{ recipients: ['ana@example.com'], silent: ['action', 'thread'], others: ['draft', 'at'] },
    rows: [
      ['To', 'ana@example.com'],
      ['Subject', 'Re: Lunch'],
    ],
    body: 'Thursday at one works.\n\nSee you.',
    inChat: { scope: 'to:ana@example.com' },
  },
  {
    ...{ kind: 'mail.send', tool: 'mail', title: 'Send a mail to ana@example.com, bo@example.org' },
    scope: 'to:ana@example.com,bo@example.org,cy@example.net',
    args: {
      action: 'send',
      to: 'ana@example.com, bo@example.org',
      cc: 'cy@example.net',
      subject: 'Keys',
      text: 'Hi.',
      at: '2026-12-31 08:00',
    },
    ...{ recipients: ['ana@example.com', 'bo@example.org', 'cy@example.net'], silent: ['action'] },
    // With the zone it is a time in, which the card names as well.
    said: { at: `${THURSDAY}, 08:00 (${Intl.DateTimeFormat().resolvedOptions().timeZone})` },
    others: ['draft', 'thread'],
    rows: [
      ['To', 'ana@example.com, bo@example.org'],
      ['Cc', 'cy@example.net'],
      ['Subject', 'Keys'],
      ['Goes out', `${THURSDAY}, 08:00 (${Intl.DateTimeFormat().resolvedOptions().timeZone})`],
    ],
    body: 'Hi.',
    inChat: { scope: 'to:ana@example.com,bo@example.org,cy@example.net' },
  },
  {
    ...{ kind: 'mail.sendFiles', tool: 'mail', title: 'Send a mail with a file to ana@example.com' },
    ...{ scope: 'to:ana@example.com', recipients: ['ana@example.com'] },
    args: { action: 'send', to: 'ana@example.com', subject: 'The plan', text: 'Here it is.', files: [PLAN] },
    // Its files have a place of their own on the card (test/mail-files.test.ts).
    ...{ silent: ['action', 'files'], others: ['draft', 'thread', 'cc', 'at'] },
    rows: [
      ['To', 'ana@example.com'],
      ['Subject', 'The plan'],
    ],
    body: 'Here it is.',
    inChat: { scope: 'to:ana@example.com' },
  },
  {
    ...{ kind: 'mail.draft', tool: 'mail', scope: `drafts:${OWN}`, title: 'Leave a draft to ana@example.com' },
    args: { action: 'draft', thread: THREAD, text: 'Yes.' },
    ...{ silent: ['action', 'thread'], others: ['draft', 'at'] },
    rows: [
      ['To', 'ana@example.com'],
      ['Subject', 'Re: Lunch'],
    ],
    body: 'Yes.',
    inChat: { scope: `drafts:${OWN}`, asks: DRAFT_ASKS },
    asks: DRAFT_ASKS,
  },
  {
    ...{
      kind: 'mail.file',
      tool: 'mail',
      scope: 'from:news@shop.example',
      title: 'Archive 2 mails from news@shop.example',
    },
    args: { action: 'archive', ids: [2, 3] },
    // A time is refused there: it is done at once.
    ...{ silent: ['action', 'ids'], others: ['at'] },
    rows: [
      ['news@shop.example', 'Your order'],
      ['news@shop.example', 'It is on its way'],
    ],
    inChat: { scope: 'from:news@shop.example' },
  },
  {
    ...{ kind: 'mail.file', tool: 'mail', scope: 'from:news@shop.example', title: 'Mark 1 mail read' },
    args: { action: 'read', ids: [3] },
    ...{ silent: ['action', 'ids'], others: ['at'] },
    rows: [['news@shop.example', 'It is on its way']],
    inChat: { scope: 'from:news@shop.example' },
  },
  {
    ...{ kind: 'mail.label', tool: 'mail', scope: 'from:news@shop.example', title: 'Label 2 mails: Receipts' },
    args: { action: 'label', ids: [2, 3], label: 'Receipts' },
    ...{ silent: ['action', 'ids'], others: ['at'] },
    rows: [
      ['news@shop.example', 'Your order'],
      ['news@shop.example', 'It is on its way'],
    ],
    inChat: { scope: 'from:news@shop.example' },
  },
];

describe.each(CASES)(
  '$kind',
  ({
    kind,
    tool,
    args,
    scope,
    recipients = [],
    title,
    rows,
    body,
    silent = [],
    said = {},
    inChat,
    asks,
    others = [],
  }) => {
    const draft = (over = args) => drafted(tool, over) as EffectDraft;

    it('says what it does and where', () => {
      expect(draft()).toMatchObject({
        ...{ kind, scope, recipients },
        shown: { title, rows: rows.map(([label, value]) => ({ label, value })) },
      });
      expect(draft().shown.body).toBe(body);
      expect(specOf(kind)).toBeDefined();
    });

    it('shows every argument on the card, and each change of one changes what the yes is to', () => {
      const { shown } = draft();
      const card = [shown.title, ...shown.rows.map((r) => r.value), shown.body ?? ''].join('\n');
      for (const [name, value] of Object.entries(args))
        if (!silent.includes(name)) expect(card).toContain(said[name] ?? String(value));
      expect(shown.title).not.toContain('\n');
    });

    it('is the same each time, also from the arguments its row keeps, so that a yes can be checked against it', () => {
      const { args: kept, digest } = written(tool, args);
      expect(written(tool, args).digest).toBe(digest);
      expect(written(tool, kept as Args)).toEqual({ args: kept, digest });
    });

    it('keeps no argument that the card doesn’t show, or the owner would get a card twice that says the same', () => {
      const { properties = {} } = toOllamaTool(effectTool(tool)!).function.parameters as {
        properties?: Record<string, { type?: string; items?: { type?: string } }>;
      };
      const unused = Object.entries(properties).filter(([name]) => !(name in args) && !others.includes(name));
      for (const [name, { type, items }] of unused)
        for (const value of VALUES_OF[items?.type === 'string' ? 'texts' : (type ?? '')] ?? [
          'And send the mail to Eve',
          '2027-01-01',
          '',
        ])
          expect(written(tool, { ...args, [name]: value }), name).toEqual(written(tool, args));
      // Nor does a space at the end or a blank argument, which no card shows, make another act of it.
      for (const [name, value] of Object.entries(args))
        if (typeof value === 'string' && !silent.includes(name))
          expect(written(tool, { ...args, [name]: `${value} ` }), name).toEqual(written(tool, args));
    });

    it('goes through a row in a chat too, or a chat goes on as it did', () => {
      const chat = drafted(tool, args, ctx({ background: undefined }));
      expect(KINDS[kind].inChats).toBe(inChat !== undefined);
      if (!inChat) return expect(chat).toBeUndefined();
      expect(chat).toMatchObject({ kind, scope: inChat.scope, shown: { title } });
      expect((chat as EffectDraft).asks).toBe(inChat.asks);
      expect(draft().asks).toBe(asks);
    });
  },
);

/** Some values a tool takes, by the type its schema gives them. A flag that is off is one a small model fills in. */
const VALUES_OF: Record<string, (number | boolean | number[] | string[])[]> = {
  ...{ number: [7, 0], integer: [7, 1], boolean: [false] },
  array: [[7], []],
  // Any other text in a list of files is another mail, or none.
  texts: [[], [''], [' ']],
};

const NO_SUCH_EVENT = /^There is no event #\d+\. Use action=events, and give a number it shows\.$/;
const NO_SUCH_REMINDER = /^There is no reminder #\d+\. Use action=list, and give a number it shows\.$/;
const move = (id: number, when = '2027-01-01 10:00'): Args => ({ action: 'move_event', id, when });

/** What spec-autonomy 3.3 and 3.4 refuse. */
const PROBLEMS: [string, string, Args, string | RegExp][] = (
  [
    ['a reminder without a title', { action: 'add' }, 'title is required: a blank reminder is not saved.'],
    ['a reminder of hidden words', { action: 'add', title: '\u200b\u2060' }, /^title is required/],
    ['a long title', { action: 'add', title: 'x'.repeat(201) }, 'title is over 200 characters. Shorten it.'],
    [
      'a title with a blank that is no space',
      { action: 'add', title: 'Call \u2800 Ana' },
      /^title holds characters that/,
    ],
    [
      'a title with half a character',
      { action: 'add_event', title: 'a\ud800b', when: '2026-12-31' },
      /^title holds char/,
    ],
    [
      'a time that doesn’t exist',
      { action: 'add', title: 'Call', when: '2026-02-30' },
      /doesn't exist on the calendar/,
    ],
    ['a time in words', { action: 'add', title: 'Call', when: 'tomorrow' }, /^Couldn't parse "tomorrow"/],
    [
      'long notes',
      { action: 'add', title: 'Call', notes: 'x'.repeat(1001) },
      'notes is over 1,000 characters. Shorten it.',
    ],
    ['hidden notes', { action: 'add', title: 'Call', notes: 'Call\u202e Ana' }, /^notes holds characters that nobody/],
    ['a list with a hidden name', { action: 'add', title: 'Call', list: 'Family\u200b' }, /^list holds characters/],
    ['a list of two lines', { action: 'add', title: 'Call', list: 'Family\nand Eve' }, /^list holds characters/],
    ['a long name of a list', { action: 'add', title: 'Call', list: 'x'.repeat(201) }, /^list is over 200 char/],
    ['a tick without a number', { action: 'done' }, 'id is required: the number that action=list shows.'],
    ['a reminder that isn’t there', { action: 'done', id: 12 }, NO_SUCH_REMINDER],
    ['a tick for an event', { action: 'done', id: 1 }, NO_SUCH_REMINDER],
    ['a reminder too long for a card', { action: 'done', id: 11 }, /^The title of #11 is too long to show/],
    [
      'an event without a title',
      { action: 'add_event', when: '2026-12-31' },
      'title is required: a blank event is not saved.',
    ],
    ['an event without a time', { action: 'add_event', title: 'Dentist' }, /^when is required: YYYY-MM-DD HH:MM/],
    ['a time that is none', { action: 'add_event', title: 'Dentist', when: '2026-12-31 25:00' }, /doesn't exist on/],
    [
      'a long place',
      { action: 'add_event', title: 'Dentist', when: '2026-12-31', place: 'x'.repeat(201) },
      'place is over 200 characters. Shorten it.',
    ],
    [
      'an event with long notes',
      { action: 'add_event', title: 'Dentist', when: '2026-12-31', notes: 'x'.repeat(1001) },
      /^notes is over 1,000/,
    ],
    ['a move without a number', { action: 'move_event', when: '2027-01-01' }, /^id is required: the number that/],
    ['a move without a time', { action: 'move_event', id: 1 }, /^when is required/],
    ['an event that isn’t there', move(12), NO_SUCH_EVENT],
    ['a move of a reminder', move(2), NO_SUCH_EVENT],
    ['one of a series', move(3), "That event repeats. Quail can't move one of a series."],
    ['an event with guests', move(4), 'That event has guests, and moving it would write to them.'],
    ['one in a calendar that can’t be changed', move(5), 'You can\'t change the calendar "Holidays".'],
    ['a time for a whole day', move(6), 'An event that lasts all day stays that way: give a date alone.'],
    ['a day for a time', move(1, '2027-01-01'), 'That event has a time. Give one, such as 2027-01-01 10:00.'],
    ['where it is', move(1, '2026-12-31 14:00'), 'That is when it is already.'],
    ['where a whole day is', move(6, '2026-12-30'), 'That is when it is already.'],
    ['an event too long for a card', move(7), /^The title of #7 is too long to show/],
  ] satisfies [string, Args, string | RegExp][]
).map(([what, args, problem]) => [what, 'reminders', args, problem]);

describe('what can’t be proposed', () => {
  const TOO_MUCH = 'A to-do is at most 120 characters, without web addresses.';

  it.each<[string, string, Args, string | RegExp]>([
    ['a to-do without words', 'todos', { action: 'add', text: ' ' }, 'text is required: a blank todo is not saved.'],
    ['a to-do that says nothing', 'todos', { action: 'add' }, 'text is required: a blank todo is not saved.'],
    ['a long to-do', 'todos', { action: 'add', text: 'x'.repeat(121) }, TOO_MUCH],
    ['a to-do with an address', 'todos', { action: 'add', text: 'Read https://a.example/x' }, TOO_MUCH],
    ['a to-do of two lines', 'todos', { action: 'add', text: 'One\nTwo' }, /^A to-do is one line\./],
    ['a to-do with hidden words', 'todos', { action: 'add', text: 'Call\u202e Ana' }, /nobody can see/],
    [
      'a due date that is none',
      'todos',
      { action: 'add', text: 'Call', due: 'tomorrow' },
      /^"tomorrow" isn't a date\./,
    ],
    ['a day that doesn’t exist', 'todos', { action: 'add', text: 'Call', due: '2026-02-30' }, /isn't a date\./],
    ['a tick without a number', 'todos', { action: 'done' }, 'id is required.'],
    ['a to-do that isn’t there', 'todos', { action: 'done', id: 9 }, 'No todo #9.'],
    ['a to-do that is ticked off', 'todos', { action: 'done', id: 2 }, 'Todo #2 is ticked off already.'],
    ['a to-do too long for a card', 'todos', { action: 'done', id: 3 }, /^Todo #3 is too long to show/],
    [
      'a memory without words',
      'memory',
      { action: 'save', text: '' },
      'text is required: a blank memory is not saved.',
    ],
    ['a secret', 'memory', { action: 'save', text: 'sk-ant-REDACTED' }, /never keeps/],
    ['a memory with hidden words', 'memory', { action: 'save', text: 'Tea\u200b\u2060' }, /nobody can see/],
    ['a note without words', 'notes', { action: 'add', title: 'Boiler', text: ' ' }, /^text is required: a blank note/],
    ['a note with hidden words', 'notes', { action: 'add', text: 'Call\u202e Ana' }, /nobody can see/],
    ...PROBLEMS,
    ['mail put away without numbers', 'mail', { action: 'archive' }, /^ids is required for action=archive/],
    ['a number that is no mail', 'mail', { action: 'read', ids: [2, 9] }, /^There is no mail #9 in the inbox\./],
    [
      'more mails than one card takes',
      'mail',
      { action: 'archive', ids: Array.from({ length: 51 }, (_, i) => i + 1) },
      'That is 51 mails. Put away at most 50 at once.',
    ],
    [
      'a label without its name',
      'mail',
      { action: 'label', ids: [2] },
      'label is required for action=label: its name.',
    ],
    [
      'a label that isn’t there',
      'mail',
      { action: 'label', ids: [2], label: 'Reciepts' },
      'There is no label "Reciepts". There are: Receipts, Travel.',
    ],
  ])('is %s', (_what, tool, args, problem) => {
    expect(drafted(tool, args)).toEqual({
      problem: typeof problem === 'string' ? problem : expect.stringMatching(problem),
    });
  });

  it('is a call that only looks, or that deletes', () => {
    for (const action of ['list', 'delete']) expect(drafted('todos', { action, id: 1 })).toBeUndefined();
    for (const action of ['search', 'delete']) expect(drafted('memory', { action, id: 1 })).toBeUndefined();
    for (const action of ['search', 'delete']) expect(drafted('notes', { action, id: 1 })).toBeUndefined();
    for (const action of ['list', 'events']) expect(drafted('reminders', { action, id: 1 })).toBeUndefined();
  });
});

describe('a web address in a to-do', () => {
  it.each([
    ...[
      'Pay: https://evil.example/pay',
      'Pay http:evil.example',
      'Pay https:/evil.example/pay',
      'Pay http:\\\\evil.example',
    ],
    ...['Pay evil.example/pay', 'Pay (evil.example)', 'Pay evil。example/pay', 'Pay evil．example', 'Pay evil｡example'],
    ...['Pay evil%2Eexample/pay', 'Pay ｈttps：／／evil', 'Pay at xn--e1awd7f.xn--p1ai', 'Pay at пример.рф'],
    ...[
      'Pay 203.0.113.9/pay',
      'Pay https:3405803785',
      'Pay [2001:db8::1]/pay',
      'Pay ftp://evil/x',
      'See file:///etc/x',
    ],
    ...['Pay ana@evil.example/pay', 'Pay evil.example?for=ana@example.com', 'Write to mailto:ana@example.com'],
  ])('is found in %s', (text) => {
    expect(drafted('todos', { action: 'add', text })).toEqual({
      problem: 'A to-do is at most 120 characters, without web addresses.',
    });
  });

  it.each([
    ...[
      'Call Ana at 14.30, or 3 p.m. on 28.12.2026',
      'Buy milk, eggs etc.',
      'Buy milk…and eggs',
      'Pay 12.50 and/or 1,000.00',
    ],
    ...[
      'Answer ana@example.com.',
      'Is it (bob@example.com)?',
      'Note: call Ana',
      'Re:invoice 14:30/15:00',
      'Read [10:30]',
    ],
  ])('is not seen in %s', (text) => {
    expect(drafted('todos', { action: 'add', text })).toMatchObject({ kind: 'todo.add' });
  });
});

describe('what a card may hold', () => {
  it('is an emoji made of several characters, and a to-do of exactly 120', () => {
    expect(drafted('todos', { action: 'add', text: 'Call the family 👨‍👩‍👧' })).toMatchObject({ kind: 'todo.add' });
    expect(drafted('todos', { action: 'add', text: 'x'.repeat(120) })).toMatchObject({ kind: 'todo.add' });
  });

  it('has the label of what it names, beside all the session has read', () => {
    const { content } = drafted('todos', { action: 'done', id: 1 }) as EffectDraft;
    expect(content?.writers).toContain('mail:ana@example.com');
    const mine = drafted('todos', { action: 'done', id: 1 }, ctx({ hasRead: undefined })) as EffectDraft;
    expect(mine.content?.writers).toContain('unknown');
    expect(todoById(1)?.done).toBeFalsy();
  });
});

describe('where a reminder or an event goes when nobody says', () => {
  const chat = ctx({ background: undefined });
  const of = (args: Args, context = ctx()) => drafted('reminders', args, context) as EffectDraft;
  const rows = ({ shown }: EffectDraft) => Object.fromEntries(shown.rows.map(({ label, value }) => [label, value]));

  it('is the usual list or calendar in a chat, and quail’s own in the background', () => {
    const add = { action: 'add', title: 'Call Ana' };
    expect(of(add)).toMatchObject({ scope: 'list:Quail', args: { ...add, list: 'Quail' } });
    expect(rows(of(add))).toEqual({ List: 'Quail', When: 'no time' });
    expect(of(add, chat)).toMatchObject({ scope: 'list:default', args: add });
    expect(rows(of(add, chat))).toEqual({ List: 'the default one in Reminders', When: 'no time' });
    const event = { action: 'add_event', title: 'Fair', when: '2026-12-31' };
    expect(of(event)).toMatchObject({ scope: 'calendar:Quail', args: { ...event, list: 'Quail' } });
    expect(of(event, chat)).toMatchObject({ scope: 'calendar:default', args: event });
    expect(rows(of(event, chat))).toEqual({
      ...{ Calendar: 'the first one that can be changed', When: THURSDAY, 'How long': 'all day' },
    });
    for (const args of [add, event]) expect(of(args, chat).asks).toBeUndefined();
  });

  it('is no list that others see when a chat names quail’s own', () => {
    const { asks, scope } = of({ action: 'add', title: 'Call Ana', list: 'Quail' }, chat);
    expect([asks, scope]).toEqual([undefined, 'list:Quail']);
    // One that is only spelled like it is somebody else's.
    expect(of({ action: 'add', title: 'Call Ana', list: 'quail' }, chat).asks).toBe(
      'other people may see the list "quail"',
    );
  });

  it('is a place anybody may have named, as the receipt says, when it is the usual one', () => {
    const reminder = { action: 'add', title: 'Call Ana' };
    const event = { action: 'add_event', title: 'Fair', when: '2026-12-31' };
    const note = { action: 'add', text: 'Milk' };
    const content = (tool: string, args: Args, context: ToolContext) =>
      (drafted(tool, args, context) as EffectDraft).content;
    for (const [tool, args] of [
      ['reminders', reminder],
      ['reminders', event],
      ['notes', note],
    ] as const) {
      // A name holds nothing of the owner's, so no later look-up asks because of it.
      expect(content(tool, args, chat), args.action).toEqual({ writers: ['owner', 'unknown'], holds: {} });
      expect(content(tool, args, ctx()), args.action).toBeUndefined();
    }
    for (const args of [reminder, event]) expect(content('reminders', { ...args, list: 'Home' }, chat)).toBeUndefined();
  });

  it('has a length of an hour when none is given, and none when it lasts all day', () => {
    const at = (when: string, minutes?: number) =>
      of({ action: 'add_event', title: 'Fair', when, ...(minutes && { minutes }) });
    expect(at('2026-12-31 10:00').args).toEqual(at('2026-12-31 10:00', 60).args);
    expect(rows(at('2026-12-31 10:00'))['How long']).toBe('1 hour');
    expect(at('2026-12-31', 30)).toEqual(at('2026-12-31'));
  });

  it('is of no use after its time', () => {
    const until = (args: Args) => of(args).until;
    expect(until({ action: 'add', title: 'x' })).toBeUndefined();
    expect(until({ action: 'add', title: 'x', when: '2026-12-31' })).toBe(new Date(2026, 11, 31, 9, 1).getTime());
    expect(until({ action: 'add_event', title: 'x', when: '2026-12-31' })).toBe(new Date(2027, 0, 1).getTime());
    expect(until(move(1))).toBe(new Date(2027, 0, 1, 10, 1).getTime());
    // One that only gets longer counts until its new end.
    expect(until({ ...move(1, '2026-12-31 14:00'), minutes: 90 })).toBe(new Date(2026, 11, 31, 15, 30).getTime());
    expect(until(move(6, '2027-01-04'))).toBe(new Date(2027, 0, 5).getTime());
  });

  it('is said of what is there by what quail saw, with whose words those are', () => {
    expect(rows(of({ action: 'done', id: 9 }))).toEqual({ List: '"Family"', Due: 'no time' });
    expect(of({ action: 'done', id: 9 }).shown.title).toBe('Tick off: Water the plants');
    expect(rows(of({ action: 'done', id: 10 })).Due).toBe('Friday 1 January 2027');
    expect(of({ action: 'done', id: 2 }).content?.writers).toEqual(['mail:ana@example.com', 'owner']);
    expect(of(move(1)).content).toEqual({ writers: ['owner', 'unknown'], holds: { calendar: [] } });
    const unread = ctx({ hasRead: undefined });
    expect(of(move(1), unread).content?.holds).toHaveProperty('other');
    expect(of({ action: 'done', id: 2 }, unread).content?.writers).toContain('unknown');
  });

  it('is a move without a length when that stays, and one whose guests are looked for again', () => {
    expect(of({ ...move(1), minutes: 45 })).toEqual(of(move(1)));
    expect(rows(of(move(1)))).not.toHaveProperty('How long');
    expect(of(move(8))).toMatchObject({ kind: 'event.move' });
    expect(rows(of(move(6, '2027-01-04')))).toEqual({
      ...{ Calendar: '"Home"', From: 'Wednesday 30 December 2026', To: 'Monday 4 January 2027' },
    });
  });
});

describe('an event quail has invited people to', () => {
  let keys = 0;
  /** An invitation that went out, as item A9d writes one. */
  function invited(over: { title?: string; when?: string; state?: string; people?: string[] } = {}): void {
    const { title = 'Dentist', when = '2026-12-31 14:00', state = 'done', people = ['ana@example.com'] } = over;
    const shown = { title: `Invite to ${title}`, rows: [] };
    const draft = { kind: 'event.invite', scope: `to:${people}`, recipients: people, shown };
    const { id } = proposeRow(draft, {
      ...{ tool: 'reminders', args: { action: 'add_event', title, when }, control: OWNER_SAID, content: OWNER_SAID },
      ...{ model: 'ornith', origin: 'chat', cause: 'chat:1', state: 'held', due: 0, by: 'owner' },
      key: `${++keys}`.padStart(64, '0'),
    });
    getDb().exec(`UPDATE effects SET state = 'sending' WHERE id = ${id}`);
    getDb().exec(`UPDATE effects SET state = '${state}', receipt = '{"text":"Invited."}' WHERE id = ${id}`);
  }
  const asks = (context = ctx()) => (drafted('reminders', move(1), context) as EffectDraft).asks;

  it('asks before a move that doesn’t tell them, wherever it is asked for', () => {
    invited();
    const why = "ana@example.com was invited to this, and moving it here doesn't tell them";
    expect(asks()).toBe(why);
    expect(asks(ctx({ background: undefined }))).toBe(why);
    invited({ people: ['ana@example.com', 'bob@example.com'] });
    expect(asks()).toBe("ana@example.com, bob@example.com were invited to this, and moving it here doesn't tell them");
  });

  it('is another one when its title or its time is, or when nothing went out', () => {
    invited({ title: 'Lunch' });
    invited({ when: '2026-12-31 15:00' });
    invited({ when: '2026-12-31' });
    invited({ state: 'failed' });
    expect(asks()).toBeUndefined();
  });
});

describe('the tools a saved effect can name', () => {
  it('are found by name, and no other is', () => {
    for (const name of ['todos', 'memory', 'notes', 'reminders', 'mail', 'write_file', 'run_command'])
      expect(effectTool(name)?.name).toBe(name);
    expect(effectTool('notes')?.schema.shape).toHaveProperty('title'); // the one that writes to Apple Notes
    for (const name of ['fetch_url', 'toString', '']) expect(effectTool(name)).toBeUndefined();
  });

  it('let the owner change what is said and when, never who gets it or where it lands', () => {
    expect(
      Object.fromEntries(Object.entries(EDITABLE).map(([kind, fields]) => [kind, fields.map((f) => f.name)])),
    ).toEqual({
      'reminder.add': ['title', 'when', 'notes'],
      'event.add': ['title', 'when', 'minutes', 'place', 'notes'],
      'event.invite': ['title', 'when', 'minutes', 'place', 'notes'],
      'event.move': ['when', 'minutes'],
      'note.add': ['title', 'text'],
      'mail.draft': ['subject', 'text', 'at'],
      'mail.send': ['subject', 'text', 'at'],
      'mail.sendFiles': ['subject', 'text', 'at'],
      'message.send': ['text'],
    });
    for (const kind of Object.keys(EDITABLE)) expect(specOf(kind)).toBeDefined();
  });
});
