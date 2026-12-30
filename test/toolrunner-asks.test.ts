import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, Session } from '../src/agent/session';
import type { Label } from '../src/autonomy/label';
import { DEFAULTS } from '../src/config';
import { approvalChoices } from '../src/interaction/approvals';
import { createSession } from '../src/modes';
import { see } from '../src/store/assistant';
import { closeDb } from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { noStandIns, standIn } from './fakes/performers';
import { realTempDir, stubHome } from './helpers';

/**
 * What "always allow reminders" goes on meaning now that the tool can do more: a reminder in the usual list, and
 * nothing that others may see or that is there already. A real chat, with a model that calls what the test says and
 * performers that act on a list.
 */

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

const FROM_THE_APPS: Label = { writers: ['unknown'], holds: { calendar: [] } };
const TIMES = { start: '2026-12-31 14:00:00', end: '2026-12-31 14:45:00' };

/** Only a Mac has the tool, and CI runs on Linux. */
const realPlatform = process.platform;
const pretendPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  stubHome(realTempDir('asks-home'));
  vi.stubEnv('QUAIL_DB', join(realTempDir('asks-db'), 't.db'));
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 28, 14, 22) });
  pretendPlatform('darwin');
  vi.mocked(spawn).mockImplementation((() =>
    Object.assign(new EventEmitter(), { kill: vi.fn(), unref: () => {} })) as never); // caffeinate
  closeDb();
  see(
    [
      { what: 'reminder', external: 'r', label: FROM_THE_APPS, data: { title: 'Milk', list: 'Reminders', due: null } },
      {
        ...{ what: 'event', external: 'e', label: FROM_THE_APPS },
        data: {
          title: 'Dentist',
          calendar: 'Home',
          ...TIMES,
          allDay: false,
          repeats: false,
          guests: 0,
          canChange: true,
        },
      },
      {
        ...{ what: 'event', external: 'e-2', label: FROM_THE_APPS },
        data: {
          ...{ title: 'Workshop', calendar: 'Home', start: '2026-12-28 14:00:00', end: '2026-12-28 15:00:00' },
          ...{ allDay: false, repeats: false, guests: 0, canChange: true },
        },
      },
    ],
    0,
  );
});
afterEach(() => {
  closeDb();
  noStandIns();
  vi.useRealTimers();
  pretendPlatform(realPlatform);
  vi.unstubAllEnvs();
});

function chat(assistant: boolean): Session {
  const config = {
    ...structuredClone(DEFAULTS),
    ...{ host: fake.host, grounding: 'off' as const, checkpoints: false },
    models: { ...DEFAULTS.models, chat: 'small', heavy: 'big', fast: 'small' },
    assistant: { ...DEFAULTS.assistant, on: assistant },
  };
  return createSession({ config, mode: 'chat', cwd: realTempDir('asks'), model: 'small' });
}

/** One turn in which the model makes this call; what the owner was asked before it. */
async function calling(s: Session, args: Record<string, unknown>, name = 'reminders'): Promise<ApprovalRequest[]> {
  fake.script = [{ tool_calls: [{ function: { name, arguments: args } }] }, { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const approve = async (r: ApprovalRequest) => {
    asked.push(r);
    return 'yes' as const;
  };
  for await (const _ of s.run('go', { signal: new AbortController().signal, approve, interactive: true }));
  return asked;
}

/** The ways to have allowed `reminders` before. */
const ALLOWED: [string, (s: Session) => void][] = [
  ['a saved allow rule', (s) => void (s.settings.rules = { ...s.settings.rules, allow: ['reminders'] })],
  ['"don’t ask again"', (s) => void s.allowed.add('reminders')],
  ['auto mode', (s) => void (s.auto = true)],
];

describe.each(ALLOWED)('with %s', (_how, allow) => {
  it.each<[string, Record<string, unknown>]>([
    ['reminder.add', { action: 'add', title: 'Call Ana' }],
    ['reminder.add', { action: 'add', title: 'Call Ana', list: 'Quail' }],
    ['event.add', { action: 'add_event', title: 'Fair', when: '2026-12-31' }],
  ])('%s in the usual place runs: %j', async (kind, args) => {
    const act = standIn(kind as 'reminder.add');
    const s = chat(true);
    allow(s);
    expect(await calling(s, args)).toEqual([]);
    expect(act.did.map(({ decidedBy }) => decidedBy)).toEqual(['rule']);
  });

  const THERE_ALREADY = 'it changes something that is there already';
  it.each<[string, Record<string, unknown>, string]>([
    ['reminder.done', { action: 'done', id: 1 }, THERE_ALREADY],
    ['event.move', { action: 'move_event', id: 2, when: '2027-01-01 10:00' }, THERE_ALREADY],
    ['reminder.add', { action: 'add', title: 'Milk', list: 'Groceries' }, 'other people may see the list "Groceries"'],
    [
      'event.add',
      { action: 'add_event', title: 'Fair', when: '2026-12-31', list: 'Home' },
      'other people may see the calendar "Home"',
    ],
  ])('%s asks each time all the same, and offers no "always": %j', async (kind, args, reason) => {
    const act = standIn(kind as 'reminder.add');
    const s = chat(true);
    allow(s);
    for (const time of [1, 2]) {
      const asked = await calling(s, args);
      expect(asked).toMatchObject([{ reason: expect.stringMatching(`^${reason}`) }]);
      expect(asked[0].rule).toBeUndefined();
      expect(act.did).toHaveLength(time);
    }
    expect(act.did[0].decidedBy).toBe('owner');
  });
});

describe('what the owner is asked about', () => {
  it('is on the card whole: which thing it is, and where it goes', async () => {
    standIn('event.move');
    standIn('reminder.add');
    const s = chat(true);
    const [moving] = await calling(s, { action: 'move_event', id: 2, when: '2027-01-01 10:00', minutes: 60 });
    // What it would do takes the place of the tool's preview, which said the same in other words.
    expect(moving.preview).toBeUndefined();
    expect(moving.shown).toEqual({
      title: 'Move an event: Dentist',
      rows: [
        { label: 'Calendar', value: '"Home"' },
        { label: 'From', value: 'Thursday 31 December 2026, 14:00' },
        { label: 'To', value: 'Friday 1 January 2027, 10:00' },
        { label: 'How long', value: '1 hour' },
      ],
    });
    const [adding] = await calling(s, { action: 'add', title: 'Call Ana', notes: 'About lunch.' });
    expect(adding.shown).toEqual({
      title: 'Add a reminder: Call Ana',
      rows: [
        { label: 'List', value: 'the default one in Reminders' },
        { label: 'When', value: 'no time' },
      ],
      body: 'About lunch.',
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['event.move', { action: 'move_event', id: 2, when: '2027-01-01 10:00' }],
    ['reminder.done', { action: 'done', id: 1 }],
  ])('%s offers no "always" and no "don\u2019t ask again", as it asks each time', async (kind, args) => {
    standIn(kind as 'event.move');
    const [asked] = await calling(chat(true), args);
    expect(asked.shown).toBeDefined();
    expect(asked.reason).toBeTruthy();
    const answers = approvalChoices(asked).map((c) => c.answer);
    expect(answers).toEqual(['yes', 'feedback']);
    expect(
      approvalChoices(asked)
        .map((c) => c.label)
        .join(' '),
    ).not.toMatch(/always|don't ask again/i);
  });

  it('can be an event that is running, which goes on for longer', async () => {
    const act = standIn('event.move');
    const s = chat(true);
    const longer = { action: 'move_event', id: 3, when: '2026-12-28 14:00', minutes: 120 };
    expect(await calling(s, longer)).toHaveLength(1);
    expect(act.did).toMatchObject([{ args: longer }]);
    // Not to an end that has passed as well.
    expect(await calling(s, { ...longer, minutes: 15 })).toEqual([]);
    expect(act.did).toHaveLength(1);
  });

  it('is nothing for a time that has passed, or a number no look-up showed', async () => {
    const act = standIn('event.move');
    const s = chat(true);
    expect(await calling(s, { action: 'move_event', id: 2, when: '2026-12-28 14:21' })).toEqual([]);
    expect(await calling(s, { action: 'move_event', id: 9, when: '2027-01-01 10:00' })).toEqual([]);
    const told = s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    expect(told[0]).toMatch(/ has passed, so the event was not moved\. It is now /);
    expect(told[1]).toMatch(/There is no event #9\./);
    expect(act.asked).toEqual([]);
  });
});

describe('which of the two tools a chat has', () => {
  const schemaOf = (s: Session) => JSON.stringify(s.tools.find((t) => t.name === 'reminders')?.schema.shape);
  const actions = (s: Session) =>
    s.tools.find((t) => t.name === 'reminders')?.schema.safeParse({ action: 'move_event' }).success;

  it('goes by the assistant, when the conversation is made', () => {
    expect(actions(chat(true))).toBe(true);
    expect(actions(chat(false))).toBe(false);
  });

  it('stays the same for as long as the conversation goes on', async () => {
    standIn('reminder.add');
    const s = chat(false);
    const before = schemaOf(s);
    s.config.assistant.on = true;
    await calling(s, { action: 'add', title: 'Call Ana' });
    expect(schemaOf(s)).toBe(before);
    expect(actions(s)).toBe(false);
  });

  it('adds through a row with the assistant off too', async () => {
    const act = standIn('reminder.add');
    expect(await calling(chat(false), { action: 'add', title: 'Call Ana' })).toMatchObject([{ label: 'Call Ana' }]);
    expect(act.did).toMatchObject([{ kind: 'reminder.add', scope: 'list:default', origin: 'chat' }]);
  });
});
