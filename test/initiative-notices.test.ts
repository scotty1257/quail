import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft } from '../src/autonomy/effect';
import { OWNER_SAID } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { type Config, DEFAULTS, readConfig } from '../src/config';
import * as delivering from '../src/initiative/deliver';
import { askNotice, noticeName, WAITING_AGAIN_MS } from '../src/initiative/notices';
import { DELIVER, NOTICES, nudgesRunner } from '../src/initiative/nudges';
import { deleteOldNotices, trimOldNudges } from '../src/keeper/daily';
import { createKeeper, DAILY, macParts, withFeatures } from '../src/keeper/keeper';
import { RUNNERS } from '../src/keeper/runners';
import type { AssistantNotice, Job, Keeper, Presence } from '../src/keeper/types';
import { configPath } from '../src/paths';
import { showNotification } from '../src/schedule/notify';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { heldInBar, openNotices, refuseNotice, toldSince } from '../src/store/nudges';
import { fakeParts } from './fakes/keeper-parts';
import { realTempDir } from './helpers';

vi.mock('../src/schedule/notify', () => ({ showNotification: vi.fn(() => true) }));
vi.mock('../src/initiative/deliver', async (real) => {
  const actual = await real<typeof delivering>();
  return { ...actual, deliverDue: vi.fn(actual.deliverDue), deliver: vi.fn(actual.deliver) };
});
vi.mock('../src/store/assistant', async (real) => {
  const actual = await real<typeof store>();
  return { ...actual, worldNow: vi.fn(actual.worldNow) };
});

/**
 * The one gate every interruption goes through (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 4.6):
 * a card, a held act, a source that stopped and a mission ask the same runner, which lets six through in 24 hours and
 * none at night. What goes out unless the owner stops it is never held back by either.
 */

/** A time of day on this Mac's clock, since the quiet hours go by that. */
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(28, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ANA = 'ana@example.com';

const settings = (o: Partial<Config['assistant']> = {}): Config => ({
  ...structuredClone(DEFAULTS),
  assistant: { ...DEFAULTS.assistant, on: true, quietHours: '22:00-7:30', ...o },
});

/** Just back at the Mac: a break, so what waits for one may go. */
const backAt = (now: number): Presence => ({ state: 'typing', since: now - MINUTE, back: now - MINUTE });
const LOCKED: Presence = { state: 'locked', since: NOW - HOUR };

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('notices'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('notices-config'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('notices-data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('notices-state'), 'quail'));
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

/** A gate with its own clock and its own owner, and what it put up. */
function gate(config = settings()) {
  const shown: { notice: AssistantNotice; way: 'sound' | 'silent'; row: number }[] = [];
  const g = {
    now: NOW,
    where: backAt(NOW) as Presence | undefined,
    shown,
    failing: false,
    /** What went up, by name and way. */
    said: () => shown.map(({ notice, way }) => `${noticeName(notice)} ${way}`),
  };
  const runner = nudgesRunner(config, {
    now: () => g.now,
    presence: () => g.where,
    show: (notice, way, row) => {
      if (g.failing) throw new Error('the engine has gone');
      shown.push({ notice, way, row });
    },
  });
  const job: Job = { id: 1, runner: 'nudges', ref: NOTICES, woke: [], cause: 'notices', tries: 1, before: [] };
  /** One pass of the keeper: the job when due() says there is one. */
  const pass = async () => {
    if (runner.due?.(g.now).includes(NOTICES)) await runner.run(job, { signal: new AbortController().signal });
  };
  /** Moves the time on, and the owner with it: still just back. */
  const later = (ms: number) => {
    g.now += ms;
    if (g.where && g.where.state !== 'locked') g.where = backAt(g.now);
  };
  return Object.assign(g, { runner, pass, later, ask: (n: AssistantNotice) => askNotice(n, g.now) });
}

const MAIL: EffectDraft = {
  kind: 'mail.send',
  scope: `to:${ANA}`,
  recipients: [ANA],
  shown: { title: 'Send a mail to Ana', rows: [{ label: 'To', value: ANA }], body: 'Yes, Thursday.' },
};

let count = 0;
/** The one standing yes to answer Ana, made the first time it is needed in a test. */
let anaGrant: number | undefined;
beforeEach(() => {
  anaGrant = undefined;
});
const grant = () =>
  (anaGrant ??= store.addGrant(
    {
      kind: 'mail.send',
      scope: `to:${ANA}`,
      from: 'anyone',
      mayTell: [],
      mission: null,
      perDay: 9,
      expires: NOW + DAY,
    },
    { said: 'Answer Ana by itself.', on: 'desktop', now: NOW },
  ));

/** An act a standing yes holds for ten minutes, and the notice of it. */
function heldAct(due = NOW + 10 * MINUTE): AssistantNotice {
  count++;
  const { id } = store.proposeRow(
    { ...MAIL, shown: { ...MAIL.shown, body: `Yes, Thursday. ${count}` } },
    {
      ...{ tool: 'mail', args: { n: count }, key: `key ${count}`, cause: `job:${count}` },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin: 'mission', state: 'held', due },
      ...{ by: 'grant' as const, grant: grant() },
    } as store.NewEffect,
    NOW,
  );
  return { what: 'held', effect: id, due, title: 'Send a mail to Ana' };
}

/** A card that waits for the owner. */
function card(): number {
  count++;
  return store.proposeRow(
    { ...MAIL, shown: { ...MAIL.shown, body: `Card ${count}` } },
    {
      ...{ tool: 'mail', args: { n: count }, key: `key ${count}`, cause: `job:${count}` },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin: 'mission', state: 'waiting' },
    } as store.NewEffect,
    NOW,
  ).id;
}

/** An act nobody can say went out. */
function unsure(): AssistantNotice {
  const { effect } = heldAct() as Extract<AssistantNotice, { what: 'held' }>;
  getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(effect);
  getDb().prepare("UPDATE effects SET state = 'unknown' WHERE id = ?").run(effect);
  return { what: 'unknown', effect, title: 'Send a mail to Ana' };
}

/** A source that can't go on. */
function stuck(source: 'mail' | 'calendar' | 'reminders'): AssistantNotice {
  getDb().prepare("INSERT OR REPLACE INTO sources (name, state, changed) VALUES (?, 'denied', ?)").run(source, NOW);
  return { what: 'source', source };
}

const WAITING: AssistantNotice = { what: 'waiting', count: 1, title: 'Send a mail to Ana' };
const mission = (id: number): AssistantNotice => ({ what: 'mission', id, came: 'done' });

/** Uses up the day's interruptions with ones that went out an hour ago. */
function toldAlready(times: number, when = NOW - HOUR) {
  for (let i = 0; i < times; i++)
    getDb()
      .prepare("INSERT INTO notices (name, notice, way, counts, made, went) VALUES (?, '{}', 'silent', 1, ?, ?)")
      .run(`earlier:${i}`, when, when);
}

describe('the gate', () => {
  it('lets five features that ask at once through one at a time, and counts them in one number', async () => {
    const g = gate();
    card();
    g.ask(WAITING);
    const held = heldAct();
    g.ask(held);
    g.ask(unsure());
    g.ask(stuck('mail'));
    g.ask(mission(7));
    expect(g.shown).toEqual([]);
    await g.pass();
    expect(g.said()).toEqual([
      'waiting silent',
      `held:${(held as { effect: number }).effect} sound`,
      expect.stringMatching(/^unknown:\d+ silent$/),
      'source:mail silent',
      'mission:7 silent',
    ]);
    expect(toldSince(g.now)).toHaveLength(5);
    expect(openNotices()).toEqual([]);

    // The sixth goes; the seventh waits for the summary.
    g.ask(mission(8));
    g.ask(mission(9));
    await g.pass();
    expect(g.said().slice(5)).toEqual(['mission:8 silent']);
    expect(toldSince(g.now)).toHaveLength(NUMBERS.nudges.day);
    const kept = getDb().prepare("SELECT way, counts FROM notices WHERE name = 'mission:9'").get();
    expect(kept).toEqual({ way: 'summary', counts: 0 });
  });

  it('with none of the six left, keeps cards, sources and missions for the summary, but never what is held', async () => {
    const g = gate();
    toldAlready(NUMBERS.nudges.day);
    card();
    g.ask(WAITING);
    g.ask(stuck('calendar'));
    g.ask(mission(3));
    const held = heldAct();
    g.ask(held);
    const notSure = unsure();
    g.ask(notSure);
    await g.pass();
    // Something goes out unless the owner stops it, and maybe already did: they hear of both, and both count.
    expect(g.said()).toEqual([
      `held:${(held as { effect: number }).effect} sound`,
      `unknown:${(notSure as { effect: number }).effect} silent`,
    ]);
    expect(toldSince(g.now)).toHaveLength(NUMBERS.nudges.day + 2);
    const ways = getDb().prepare("SELECT name, way FROM notices WHERE way = 'summary' ORDER BY id").all();
    expect(ways.map((r) => r.name)).toEqual(['waiting', 'source:calendar', 'mission:3']);
  });

  it('has the six again once 24 hours have passed since they went', async () => {
    const g = gate();
    toldAlready(NUMBERS.nudges.day, NOW - DAY);
    g.ask(mission(1));
    await g.pass();
    expect(g.said()).toEqual(['mission:1 silent']);
  });

  it('says nothing at night but what is held, and that without sound; the rest goes in the morning', async () => {
    const g = gate();
    g.now = at(28, 23);
    g.where = backAt(g.now);
    card();
    g.ask(WAITING);
    g.ask(stuck('mail'));
    g.ask(mission(2));
    const held = heldAct(g.now + 10 * MINUTE);
    g.ask(held);
    await g.pass();
    expect(g.said()).toEqual([`held:${(held as { effect: number }).effect} silent`]);
    // They wait: the night is no reason to keep them for the summary.
    expect(openNotices().map((r) => r.name)).toEqual(['waiting', 'source:mail', 'mission:2']);

    g.now = at(29, 7, 29);
    g.where = backAt(g.now);
    await g.pass();
    expect(g.said()).toHaveLength(1);
    g.now = at(29, 7, 30);
    g.where = backAt(g.now);
    await g.pass();
    expect(g.said().slice(1)).toEqual(['waiting silent', 'source:mail silent', 'mission:2 silent']);
  });

  it('counts no interruption for a notification that macOS did not show', async () => {
    const g = gate();
    toldAlready(NUMBERS.nudges.day - 1);
    g.ask(mission(1));
    await g.pass();
    expect(g.said()).toEqual(['mission:1 silent']);
    expect(toldSince(g.now)).toHaveLength(NUMBERS.nudges.day);
    refuseNotice(g.shown[0].row);
    expect(toldSince(g.now)).toHaveLength(NUMBERS.nudges.day - 1);
    g.ask(mission(2));
    await g.pass();
    expect(g.said()).toEqual(['mission:1 silent', 'mission:2 silent']);
  });

  it('counts none either for one the app could not be asked to show', async () => {
    const g = gate();
    g.failing = true;
    g.ask(mission(1));
    await g.pass();
    expect(toldSince(g.now)).toEqual([]);
    expect(openNotices()).toEqual([]);
  });

  it('while the Mac is locked tells only what is held, and the rest when the owner is back', async () => {
    const g = gate();
    g.where = LOCKED;
    card();
    g.ask(WAITING);
    g.ask(mission(4));
    const held = heldAct();
    g.ask(held);
    await g.pass();
    expect(g.said()).toEqual([`held:${(held as { effect: number }).effect} sound`]);
    g.later(MINUTE);
    await g.pass();
    expect(g.said()).toHaveLength(1);
    g.where = { state: 'typing', since: g.now, back: g.now };
    await g.pass();
    expect(g.said().slice(1)).toEqual(['waiting silent', 'mission:4 silent']);
  });

  it('waits for a break for what can wait, and lets it go after an hour and a half all the same', async () => {
    const g = gate();
    g.where = { state: 'typing', since: NOW - HOUR };
    g.ask(mission(5));
    await g.pass();
    expect(g.said()).toEqual([]);
    g.now += 90 * MINUTE;
    g.where = { state: 'typing', since: NOW - HOUR };
    await g.pass();
    expect(g.said()).toEqual(['mission:5 silent']);
  });

  it('says that something waits once, and not again within 10 minutes', async () => {
    const g = gate();
    card();
    g.ask(WAITING);
    await g.pass();
    card();
    g.later(9 * MINUTE);
    g.ask({ what: 'waiting', count: 2 });
    await g.pass();
    expect(g.said()).toEqual(['waiting silent']);
    g.later(WAITING_AGAIN_MS - 9 * MINUTE);
    await g.pass();
    expect(g.shown.map((s) => s.notice)).toEqual([WAITING, { what: 'waiting', count: 2 }]);
  });

  it('says how many cards wait when it goes out, and names one only when it is the one there is', async () => {
    const g = gate();
    g.where = { state: 'typing', since: NOW - HOUR };
    card();
    g.ask(WAITING);
    card();
    g.where = backAt(g.now);
    await g.pass();
    expect(g.shown.map((s) => s.notice)).toEqual([{ what: 'waiting', count: 2 }]);
  });

  it('drops what is no longer so before it is said: the card was answered, the act stopped, the source works', async () => {
    const g = gate();
    g.where = LOCKED;
    const id = card();
    g.ask(WAITING);
    g.ask(stuck('mail'));
    g.ask(mission(6));
    await g.pass();
    getDb().prepare("UPDATE effects SET state = 'declined' WHERE id = ?").run(id);
    getDb().prepare("UPDATE sources SET state = 'ok' WHERE name = 'mail'").run();
    g.where = backAt(g.now);
    await g.pass();
    expect(g.said()).toEqual(['mission:6 silent']);
    expect(openNotices()).toEqual([]);

    const held = heldAct() as Extract<AssistantNotice, { what: 'held' }>;
    g.ask(held);
    getDb().prepare("UPDATE effects SET state = 'stopped' WHERE id = ?").run(held.effect);
    await g.pass();
    expect(g.said()).toEqual(['mission:6 silent']);
  });

  it('puts up no notification for what a trusted yes holds: the menu bar has it with Stop', async () => {
    const g = gate();
    const real = vi.mocked(store.worldNow).getMockImplementation() as typeof store.worldNow;
    vi.mocked(store.worldNow).mockImplementation((now, model) => ({ ...real(now, model), trusted: () => true }));
    try {
      const held = heldAct() as Extract<AssistantNotice, { what: 'held' }>;
      g.ask(held);
      await g.pass();
      expect(g.said()).toEqual([]);
      expect(getDb().prepare('SELECT way, counts FROM notices').get()).toEqual({ way: 'bar', counts: 0 });

      // Where no app runs there is no menu bar: then it is a notification after all, without sound.
      g.where = undefined;
      const other = heldAct() as Extract<AssistantNotice, { what: 'held' }>;
      g.ask(other);
      await g.pass();
      expect(g.said()).toEqual([`held:${other.effect} silent`]);
    } finally {
      vi.mocked(store.worldNow).mockImplementation(real);
    }
  });

  it('has the menu bar list every act a trusted yes holds, however many there are', async () => {
    const g = gate();
    const real = vi.mocked(store.worldNow).getMockImplementation() as typeof store.worldNow;
    vi.mocked(store.worldNow).mockImplementation((now, model) => ({ ...real(now, model), trusted: () => true }));
    try {
      const trusted = [1, 2, 3, 4].map(() => heldAct() as Extract<AssistantNotice, { what: 'held' }>);
      for (const held of trusted) g.ask(held);
      await g.pass();
      expect(g.said()).toEqual([]);
      expect(heldInBar()).toEqual(trusted.map((h) => h.effect));
      // One that has gone out, or was stopped, is no longer in it.
      getDb().prepare("UPDATE effects SET state = 'stopped' WHERE id = ?").run(trusted[0].effect);
      expect(heldInBar()).toEqual(trusted.slice(1).map((h) => h.effect));
    } finally {
      vi.mocked(store.worldNow).mockImplementation(real);
    }
  });

  it('tells of a held act it cannot judge, without sound, since the act may still go out', async () => {
    const g = gate();
    g.where = LOCKED;
    const held = heldAct();
    g.ask(held);
    g.ask(mission(1));
    const real = vi.mocked(store.worldNow).getMockImplementation() as typeof store.worldNow;
    vi.mocked(store.worldNow).mockImplementation(() => {
      throw new Error('database is locked');
    });
    try {
      await g.pass();
    } finally {
      vi.mocked(store.worldNow).mockImplementation(real);
    }
    expect(g.said()).toEqual([`held:${(held as { effect: number }).effect} silent`]);
    expect(toldSince(g.now)).toHaveLength(1);
    expect(openNotices().map((r) => r.name)).toEqual(['mission:1']);
  });

  it('tells what is held as early as its hold, also when it is on screen and it is late at night', async () => {
    const g = gate();
    g.now = at(28, 23, 30);
    g.where = LOCKED;
    const held = {
      ...(heldAct(g.now + 10 * MINUTE) as Extract<AssistantNotice, { what: 'held' }>),
      screen: true as const,
    };
    g.ask(held);
    await g.pass();
    expect(g.shown).toEqual([
      { notice: { ...held, due: g.now + 10 * MINUTE }, way: 'silent', row: expect.any(Number) },
    ]);
  });

  it('asks again with the newer words while the older still waits, and says it once', async () => {
    const g = gate();
    g.where = LOCKED;
    card();
    g.ask(WAITING);
    card();
    g.ask({ what: 'waiting', count: 2 });
    expect(openNotices()).toHaveLength(1);
    g.where = backAt(g.now);
    await g.pass();
    expect(g.shown.map((s) => s.notice)).toEqual([{ what: 'waiting', count: 2 }]);
  });

  it('has nothing due when nothing waits, or nothing could go now', async () => {
    const g = gate();
    expect(g.runner.due?.(g.now)).toEqual([]);
    g.where = LOCKED;
    g.ask(mission(1));
    expect(g.runner.due?.(g.now)).toEqual([]);
    g.where = backAt(g.now);
    expect(g.runner.due?.(g.now)).toEqual([NOTICES]);
  });

  it('is on whenever the assistant is, and needs no model', () => {
    const config = settings();
    const g = gate(config);
    expect(g.runner).toMatchObject({ name: 'nudges', usesModel: false });
    expect(g.runner.on()).toBe(true);
    config.assistant.on = false;
    expect(g.runner.on()).toBe(false);
    config.assistant.on = true;
    config.assistant.initiative = false;
    expect(g.runner.on()).toBe(true);
  });

  it('tells of something planned that was not sent, and drops that once it is no longer so', async () => {
    const g = gate();
    const { effect } = heldAct() as Extract<AssistantNotice, { what: 'held' }>;
    getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(effect);
    g.ask({ what: 'failed', effect, title: 'Send a mail to Ana' });
    await g.pass();
    expect(g.said()).toEqual([]);
    getDb().prepare("UPDATE effects SET state = 'failed' WHERE id = ?").run(effect);
    g.ask({ what: 'failed', effect, title: 'Send a mail to Ana' });
    await g.pass();
    expect(g.said()).toEqual([`failed:${effect} silent`]);
  });

  it.each([
    ['again', 'waiting'],
    ['late', 'held'],
    ['over', 'expired'],
    ['replaced', 'expired'],
  ] as const)('tells of something planned that is %s only while it is %s', async (how, state) => {
    for (const now of ['held', 'waiting', 'expired', 'stopped']) {
      const g = gate();
      const { effect } = heldAct() as Extract<AssistantNotice, { what: 'held' }>;
      getDb().prepare('UPDATE effects SET state = ? WHERE id = ?').run(now, effect);
      g.ask({ what: 'failed', effect, how });
      await g.pass();
      expect(g.said()).toEqual(now === state ? [`failed:${effect} silent`] : []);
    }
  });

  it.each([
    [undefined, 'failed'],
    ['over', 'expired'],
    ['replaced', 'expired'],
  ] as const)('says nothing of something planned (%s) once the owner has asked for it again', async (how, state) => {
    const g = gate();
    const { effect } = heldAct() as Extract<AssistantNotice, { what: 'held' }>;
    if (state === 'failed') getDb().prepare("UPDATE effects SET state = 'sending' WHERE id = ?").run(effect);
    getDb().prepare('UPDATE effects SET state = ? WHERE id = ?').run(state, effect);
    store.proposeRow(
      MAIL,
      {
        ...{ tool: 'mail', args: {}, key: `again ${effect}`, cause: 'job:again', after: effect, control: OWNER_SAID },
        ...{ content: OWNER_SAID, model: 'ornith', origin: 'mission', state: 'waiting' },
      } as store.NewEffect,
      NOW,
    );
    g.ask({ what: 'failed', effect, ...(how && { how }) });
    await g.pass();
    expect(g.said()).toEqual([]);
  });

  it('tells of something planned that can’t be read only while that is so', async () => {
    const g = gate();
    const [{ effect }, other] = [heldAct(), heldAct()] as Extract<AssistantNotice, { what: 'held' }>[];
    getDb().exec(`DROP TRIGGER effects_frozen; UPDATE effects SET shown = '{' WHERE id = ${effect}`);
    g.ask({ what: 'failed', effect, how: 'unreadable' });
    g.ask({ what: 'failed', effect: other.effect, how: 'unreadable' });
    await g.pass();
    expect(g.said()).toEqual([`failed:${effect} silent`]);
  });

  it('tells in a pause too, so that the owner hears quail is not sure something was sent', async () => {
    const g = gate();
    g.ask(unsure());
    g.runner.whilePaused?.(g.now);
    expect(g.said()).toEqual([expect.stringMatching(/^unknown:\d+ silent$/)]);
  });
});

describe('the gate when what quail says by itself fails', () => {
  const broken = () => {
    throw new Error('the nudges table is damaged');
  };
  beforeEach(() => {
    vi.mocked(delivering.deliverDue).mockImplementation(broken);
    vi.mocked(delivering.deliver).mockImplementation(broken);
  });
  afterEach(() => {
    vi.mocked(delivering.deliverDue).mockReset();
    vi.mocked(delivering.deliver).mockReset();
  });

  for (const used of [0, NUMBERS.nudges.day])
    it(`still tells of a held act in the same pass, with ${used} of the day's interruptions used`, async () => {
      const g = gate(settings({ initiative: true }));
      toldAlready(used);
      const held = heldAct();
      g.ask(held);
      const due = g.runner.due?.(g.now) ?? [];
      expect(due).toEqual([NOTICES, DELIVER]);
      // The failing job first, as the keeper may take them: the other is a job of its own.
      for (const ref of [DELIVER, NOTICES]) {
        const job: Job = { id: 1, runner: 'nudges', ref, woke: [], cause: ref, tries: 1, before: [] };
        await g.runner.run(job, { signal: new AbortController().signal }).catch(() => undefined);
      }
      expect(g.said()).toEqual([`held:${(held as { effect: number }).effect} sound`]);
    });
});

describe('the gate in the keeper', () => {
  let keeper: Keeper | undefined;
  afterEach(async () => {
    await keeper?.stop();
    keeper = undefined;
  });

  it('is one of the features, and shows a held act in the pass that held it', async () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), '[assistant]\non = true\nquietHours = ""\n');
    store.startRunning(NOW);
    const parts = fakeParts({ start: NOW });
    parts.where = backAt(NOW);
    parts.notify = (n) => askNotice(n, parts.now());
    const config = readConfig(configPath());
    const withAll = withFeatures(config, parts);
    expect(withAll.runners.map((r) => r.name)).toEqual(['nudges', 'initiative']);
    expect(RUNNERS).toHaveLength(2);
    keeper = createKeeper(config, { ...parts, sources: [], runners: withAll.runners });
    keeper.start();
    await parts.clock.advance(0);
    const held = heldAct();
    await parts.clock.advance(16_000);
    expect(parts.shown.map((s) => [s.notice, s.way])).toEqual([[held, 'sound']]);
  });
});

describe('the gate in quail keep', () => {
  beforeEach(() => vi.mocked(showNotification).mockReset().mockReturnValue(true));

  it('asks the gate when a feature has something to say, and shows nothing by itself', () => {
    macParts().notify(mission(3));
    expect(openNotices().map((r) => [r.name, r.notice])).toEqual([['mission:3', mission(3)]]);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('shows what the gate let through, and counts none that macOS did not take', () => {
    toldAlready(1);
    const [row] = getDb().prepare('SELECT id FROM notices').all();
    vi.mocked(showNotification).mockReturnValue(false);
    macParts().show(mission(3), 'sound', Number(row.id));
    expect(showNotification).toHaveBeenCalledWith(
      'A mission is done',
      'Open the Assistant page to see what came of it.',
    );
    expect(toldSince(NOW)).toEqual([]);
  });

  it('names nothing even with assistant.noticeDetails on: nobody can say whether the screen is locked', () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), '[assistant]\non = true\nnoticeDetails = true\n');
    expect(readConfig(configPath()).assistant.noticeDetails).toBe(true);
    const held = heldAct(NOW + 10 * MINUTE) as Extract<AssistantNotice, { what: 'held' }>;
    macParts().show({ ...held, title: 'Send a mail to Ana' }, 'sound', 1);
    macParts().show({ what: 'mission', id: 4, came: 'done', title: 'Find a flat' }, 'silent', 2);
    expect(JSON.stringify(vi.mocked(showNotification).mock.calls)).not.toMatch(/Ana|flat/);
  });
});

describe('the daily clean-up', () => {
  it('forgets notices after the days the text of a mail is kept, and keeps those of the last days', () => {
    const old = NOW - (NUMBERS.keepDays + 1) * DAY;
    askNotice(mission(1), old);
    askNotice(mission(2), NOW - DAY);
    deleteOldNotices(NOW);
    expect(openNotices().map((r) => r.name)).toEqual(['mission:2']);
    expect(DAILY).toContain(deleteOldNotices);
  });

  it("empties what an old nudge that is over said, and keeps its title, times and the owner's reaction", () => {
    const old = NOW - (NUMBERS.keepDays + 1) * DAY;
    const add = (key: string, state: string, changed: number) =>
      getDb()
        .prepare(
          `INSERT INTO nudges (key, topic, about, kind, title, body, label, said, channel, state, ended_why, at, made,
             changed, reaction)
           VALUES (?, 'mail:1', '{"events":[]}', 'reply', 'Ana asks', 'Lunch on Thursday?', '{}', '{}', 'break', ?,
             ?, ?, ?, ?, 'opened')`,
        )
        .run(key, state, state === 'ended' ? 'answered' : null, changed, changed, changed);
    add('over', 'ended', old);
    add('recent', 'ended', NOW - DAY);
    add('shown', 'ready', old);
    trimOldNudges(NOW);
    const rows = getDb().prepare('SELECT key, title, body, about, reaction, trimmed FROM nudges ORDER BY id').all();
    expect(rows).toEqual([
      { key: 'over', title: 'Ana asks', body: '', about: null, reaction: 'opened', trimmed: NOW },
      {
        key: 'recent',
        title: 'Ana asks',
        body: 'Lunch on Thursday?',
        about: '{"events":[]}',
        reaction: 'opened',
        trimmed: null,
      },
      {
        key: 'shown',
        title: 'Ana asks',
        body: 'Lunch on Thursday?',
        about: '{"events":[]}',
        reaction: 'opened',
        trimmed: null,
      },
    ]);
    expect(DAILY).toContain(trimOldNudges);
  });
});
