import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectDraft } from '../src/autonomy/effect';
import { OWNER_SAID } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { readConfig } from '../src/config';
import { CARD_TOO_OLD, CARDS_WAITING } from '../src/initiative/deliver';
import { nudgesRunner } from '../src/initiative/nudges';
import type { Said } from '../src/initiative/weigh';
import type { Job, Presence } from '../src/keeper/types';
import { configPath } from '../src/paths';
import * as store from '../src/store/assistant';
import { closeDb, getDb } from '../src/store/db';
import { addNudge, chooseChannel, showNudge } from '../src/store/nudges';
import { realTempDir } from './helpers';

/**
 * The cards quail's own looks leave for the owner (spec-initiative 9.2, OLD_CARDS): a draft nobody answers doesn't lie
 * there for ever, and never more than five of them wait, so a mission or a chat still has room to ask.
 */

const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ANA = 'ana@example.com';

beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(realTempDir('cards'), 'quail.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', realTempDir('cards-config'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('cards-data'));
  vi.stubEnv('QUAIL_STATE_DIR', join(realTempDir('cards-state'), 'quail'));
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), '[assistant]\non = true\ninitiative = true\nquietHours = "22:00-7:30"\n');
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

const DRAFT: EffectDraft = {
  kind: 'mail.send',
  scope: `to:${ANA}`,
  recipients: [ANA],
  shown: { title: `Send a mail to ${ANA}`, rows: [], body: '' },
};

const WORTH = { silent: 0, digest: 0.5, break: 1, now: 0.8 };
const NO_HURRY: Said = { by: 'model', welcome: 'likely', loss: 'small', fades: 'days' };

/** A look's line about a mail of Ana's, and the answer it drafted. */
function draft(day: number, now: number): number {
  const cause = `mail:t${day}#1`;
  addNudge(
    {
      ...{ key: cause, cause, topic: `mail:t${day}`, kind: 'reply', title: `Ana asks ${day}`, label: OWNER_SAID },
      ...{ woke: [], at: now, said: NO_HURRY },
    },
    now,
  );
  return card(`Answer ${day}`, { cause, origin: 'initiative' }, now);
}

function card(body: string, o: { cause: string; origin: 'initiative' | 'mission' }, now: number): number {
  return store.proposeRow(
    { ...DRAFT, shown: { ...DRAFT.shown, body } },
    {
      ...{ tool: 'mail', args: { body }, key: `card ${body}`, cause: o.cause },
      ...{ control: OWNER_SAID, content: OWNER_SAID, model: 'ornith', origin: o.origin, state: 'waiting' },
    } as store.NewEffect,
    now,
  ).id;
}

const waiting = (origin: string): number[] =>
  getDb()
    .prepare("SELECT id FROM effects WHERE state = 'waiting' AND origin = ? ORDER BY id")
    .all(origin)
    .map(({ id }) => Number(id));

/** The runner, and one pass of the keeper: every job that is due. */
function keeper(where: () => Presence | undefined) {
  const k = { now: at(1, 10) };
  const runner = nudgesRunner(readConfig(configPath()), { now: () => k.now, presence: where, show: () => {} });
  const job = (ref: string): Job => ({ id: 1, runner: 'nudges', ref, woke: [], cause: ref, tries: 1, before: [] });
  const pass = async () => {
    for (const ref of runner.due?.(k.now) ?? []) await runner.run(job(ref), { signal: new AbortController().signal });
  };
  return Object.assign(k, { pass });
}

describe('the cards of quail’s own looks', () => {
  it('never leaves more than five of 15 drafts nobody answers over 15 days, and a mission can still ask', async () => {
    // Away all the time, so no line is shown and only the number holds them back.
    const k = keeper(() => ({ state: 'locked', since: 0 }));
    const drafts: number[] = [];
    for (let day = 1; day <= 15; day++) {
      k.now = at(day, 10);
      drafts.push(draft(day, k.now));
      for (let hour = 10; hour < 34; hour += 3) {
        k.now = at(day, hour);
        await k.pass();
        expect(waiting('initiative').length).toBeLessThanOrEqual(CARDS_WAITING);
      }
    }
    expect(CARDS_WAITING).toBe(5);
    expect(waiting('initiative')).toEqual(drafts.slice(-5));
    const gone = getDb().prepare('SELECT DISTINCT state, why FROM effects WHERE id = ?');
    expect(gone.get(drafts[0])).toEqual({ state: 'expired', why: CARD_TOO_OLD });

    // A mission's card isn't one of them, and there is room for it among all the cards that may wait.
    expect(waiting('initiative').length).toBeLessThan(NUMBERS.cards.all);
    const asked = card('A mission asks', { cause: 'mission:1', origin: 'mission' }, k.now);
    for (let hour = 0; hour < 48; hour += 6) {
      k.now += 6 * HOUR;
      await k.pass();
    }
    expect(waiting('mission')).toEqual([asked]);
  });

  it('takes back the card of a line the owner was told of two days ago and never answered', async () => {
    const k = keeper(() => undefined);
    const id = draft(1, k.now);
    const [nudge] = getDb().prepare('SELECT id FROM nudges').all();
    const weighed = { glad: 0.5, most: 'now', least: 'silent', because: 'worth', worth: WORTH } as const;
    chooseChannel(Number(nudge.id), 'break', weighed, k.now);
    showNudge(Number(nudge.id), { now: k.now, way: 'silent', counts: true });
    await k.pass();
    expect(waiting('initiative')).toEqual([id]);
    k.now += 2 * DAY - HOUR;
    await k.pass();
    expect(waiting('initiative')).toEqual([id]);
    k.now += HOUR;
    await k.pass();
    expect(waiting('initiative')).toEqual([]);
  });
});
