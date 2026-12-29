import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EffectSource, proposeCall } from '../src/autonomy/actions';
import { type Answer, createDesk, type Desk, type Told } from '../src/autonomy/desk';
import type { Json } from '../src/autonomy/digest';
import type { EffectRow } from '../src/autonomy/effect';
import { checkEpochOnce } from '../src/autonomy/epoch';
import { OWNER_SAID } from '../src/autonomy/label';
import { type Config, DEFAULTS } from '../src/config';
import type { EffectView } from '../src/interaction/assistant';
import { deleteOldNumbers } from '../src/keeper/daily';
import { configPath } from '../src/paths';
import { readEffect, readGrants, startRunning } from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { assistantRemindersTool } from '../src/tools/assistant/reminders';
import type { ToolResult } from '../src/tools/registry';
import { realTempDir, stubHome, toolCtx } from './helpers';

/**
 * The desk with quail's own tools and performers for Reminders, Calendar and Notes: a card written by a run in the
 * background, the owner's answer later, and what the app then has. test/desk.test.ts has stand-ins for all of these. The
 * apps are test/fakes/osascript.mjs, as in test/perform-apple.test.ts.
 */

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: () => Object.assign(new EventEmitter(), { kill: () => true, unref: () => {} }), // caffeinate
}));

const DAY = 24 * 3_600_000;
const NOW = new Date(2026, 11, 28, 14, 22).getTime();
const HOUR = 3600;
const at = (day: string, hour: number, minutes = 0) => `${day},${hour * HOUR + minutes * 60}`;

const macOfTheOwner = () => ({
  now: NOW,
  lists: [
    {
      ...{ id: 'list-a', name: 'Reminders' },
      reminders: [{ id: 'r-1', name: 'Renew the passport', body: '', due: at('2026,12,31', 9), completed: false }],
    },
  ],
  calendars: [
    {
      ...{ name: 'Home', writable: true },
      events: [
        {
          ...{ uid: 'e-1', title: 'Dentist', place: '', notes: '', url: '', allDay: false, rule: '', guests: [] },
          ...{ start: at('2026,12,31', 14), end: at('2026,12,31', 14, 45) },
        },
      ],
    },
  ],
  folders: [{ id: 'folder-a', name: 'Notes', shared: false, notes: [] as { text: string }[] }],
});
type FakeMac = ReturnType<typeof macOfTheOwner>;

const realPlatform = process.platform;
const pretendPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

let file: string;
let desk: Desk;
const theMac = (): FakeMac => JSON.parse(readFileSync(file, 'utf8'));
const remindersIn = (list: string) => theMac().lists.find(({ name }) => name === list)?.reminders ?? [];
const eventsIn = (calendar: string) => theMac().calendars.find(({ name }) => name === calendar)?.events ?? [];
const notesIn = (folder: string) => theMac().folders.find(({ name }) => name === folder)?.notes ?? [];

beforeEach(() => {
  vi.stubEnv('TZ', 'America/New_York');
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  const dir = realTempDir('desk-apple');
  stubHome(join(dir, 'home'));
  mkdirSync(join(dir, 'home', 'Quail'), { recursive: true });
  file = join(dir, 'mac.json');
  writeFileSync(file, JSON.stringify(macOfTheOwner()));
  const program = join(dir, 'osascript');
  const fake = join(import.meta.dirname, 'fakes', 'osascript.mjs');
  writeFileSync(program, `#!/bin/sh\nexec '${process.execPath}' '${fake}' "$@"\n`);
  chmodSync(program, 0o755);
  vi.stubEnv('QUAIL_OSASCRIPT_BIN', program);
  vi.stubEnv('QUAIL_FAKE_MAC', file);
  vi.stubEnv('QUAIL_DB', join(dir, 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(dir, 'config'));
  vi.stubEnv('QUAIL_STATE_DIR', join(dir, 'state'));
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), '[assistant]\non = true\n');
  pretendPlatform('darwin');
  startRunning(NOW);
  checkEpochOnce();
  const config: Config = { ...structuredClone(DEFAULTS), models: { ...DEFAULTS.models, chat: 'local/ornith' } };
  desk = createDesk(config);
});
afterEach(() => {
  pretendPlatform(realPlatform);
  closeDb();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

type Args = Record<string, string | number>;
let jobs = 0;
/** What a run in the background proposes, as the row it wrote. */
async function proposed(tool: string, args: Args): Promise<EffectRow> {
  const own = { origin: () => 'initiative', cause: `job:${++jobs}`, model: () => 'local/ornith', session: () => null };
  const call = { tool, args: args as { [name: string]: Json }, control: OWNER_SAID };
  const said = await proposeCall(own as EffectSource, call, undefined, new AbortController().signal);
  if (said.effect === undefined) throw new Error(said.output);
  return readEffect(said.effect) as EffectRow;
}
/** The number a look-up of a run shows this with. */
async function numberOf(title: string, args: Args): Promise<number> {
  const ctx = { ...toolCtx('/'), hasRead: OWNER_SAID };
  const { output } = (await assistantRemindersTool.run(args as never, ctx as never)) as ToolResult;
  const line = output.split('\n').find((one) => one.includes(title));
  return Number(/^#(\d+) /.exec(line ?? '')?.[1]);
}

const shown = (id: number) => desk.receipts({ ids: [id] })[0] as EffectView;
/** The owner's yes to what a page draws of the card now. */
function yes({ id }: EffectRow, o: Partial<Answer> = {}): Promise<Told> {
  const { digest, why, offer } = shown(id);
  return desk.answer(id, digest, { answer: 'yes', why, ...(o.fromNowOn && { said: offer }), ...o }, 'desktop');
}

describe('the owner answers what quail would do in the apps', () => {
  it('a reminder is added after their yes, and from then on without one, and each can be taken back', async () => {
    const card = await proposed('reminders', { action: 'add', title: 'Call Ana', when: '2026-12-28 16:00' });
    expect(card.state).toBe('waiting');
    expect(shown(card.id).can).toEqual(['answer', 'change', 'fromNowOn']);
    const { text } = await yes(card, { fromNowOn: true });
    expect(text).toMatch(
      /^Added to the list Quail: Call Ana, Monday 28 December 2026, 16:00\..* Quail now does this by itself\.$/,
    );
    expect(remindersIn('Quail')).toMatchObject([{ name: 'Call Ana', due: at('2026,12,28', 16) }]);
    const next = await proposed('reminders', { action: 'add', title: 'Buy milk' });
    expect(next).toMatchObject({ state: 'done', decidedBy: 'grant' });
    expect(remindersIn('Quail')).toHaveLength(2);
    for (const { id } of [card, next]) expect(await desk.takeBack(id, 'desktop')).toMatchObject({ ok: true });
    expect(remindersIn('Quail')).toEqual([]);
  });

  it('an event is moved to the time they changed it to, and back', async () => {
    const id = await numberOf('Dentist', { action: 'events', days: 7 });
    const card = await proposed('reminders', { action: 'move_event', id, when: '2027-01-01 10:00' });
    expect(await yes(card, { edit: { when: '2027-01-02 11:30' } })).toMatchObject({ ok: true });
    expect(readEffect(card.id)?.state).toBe('edited');
    expect(eventsIn('Home')).toMatchObject([{ start: at('2027,1,2', 11, 30), end: at('2027,1,2', 12, 15) }]);
    const moved = desk.receipts({}).find(({ state }) => state === 'done') as EffectView;
    expect(await desk.takeBack(moved.id, 'desktop')).toMatchObject({ ok: true });
    expect(eventsIn('Home')).toMatchObject([{ start: at('2026,12,31', 14) }]);
  });

  it('a note is written with their words, and not the ones it was proposed with', async () => {
    const card = await proposed('notes', { action: 'add', title: 'Boiler', text: 'Code 4412' });
    expect(await yes(card, { edit: { text: 'Code 4413' } })).toMatchObject({ ok: true });
    expect(notesIn('Quail')).toMatchObject([{ text: expect.stringContaining('Code 4413') }]);
  });

  it('ticking off a reminder waits for them each time, so quail offers nowhere to stop asking', async () => {
    const id = await numberOf('passport', { action: 'list' });
    const card = await proposed('reminders', { action: 'done', id });
    expect(shown(card.id)).toMatchObject({ can: ['answer'], noOffer: expect.stringMatching(/^Quail asks each time/) });
    expect(await yes(card)).toMatchObject({ ok: true });
    expect(remindersIn('Reminders')).toMatchObject([{ completed: true }]);
    vi.setSystemTime(NOW + 60 * DAY);
    deleteOldNumbers(Date.now()); // the tool can't say any more that it asks
    expect(getDb().prepare('SELECT 1 FROM seen').get()).toBeUndefined();
    expect(shown(card.id).can).not.toContain('fromNowOn');
    expect(desk.view().starters.map(({ name }) => name)).not.toContain('tick');
    for (const from of [{ effect: card.id }, { starter: 'tick', place: 'Quail' }]) {
      const said = (desk.allow(from, 'desktop') as { said?: string }).said;
      expect(desk.allow(from, 'desktop', said)).toMatchObject({ ok: false });
    }
    expect(readGrants(Date.now())).toEqual([]);
  });

  it('setup gives what then lets a reminder and an event through', async () => {
    const { gives } = desk.view().outcomes.find(({ name }) => name === 'day') ?? {};
    expect(gives?.split('\n').map((line) => line.split(' by itself')[0])).toEqual([
      ...['Add to-dos', 'Tick off to-dos', 'Add reminders to the list Quail', 'Put events in the calendar Quail'],
    ]);
    expect(desk.setUp('day', 'yes', 'desktop', undefined, gives)).toMatchObject({ ok: true });
    const event = { action: 'add_event', title: 'Lunch', when: '2026-12-31 12:30', minutes: 45 };
    for (const args of [{ action: 'add', title: 'Call Ana' }, event])
      expect(await proposed('reminders', args)).toMatchObject({ state: 'done', decidedBy: 'grant' });
    expect(remindersIn('Quail')).toHaveLength(1);
    expect(eventsIn('Quail')).toMatchObject([{ title: 'Lunch' }]);
  });
});
