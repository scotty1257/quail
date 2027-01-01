import { describe, expect, it } from 'vitest';
import { NUMBERS } from '../src/autonomy/numbers';
import { type Asks, counts, type Way, wayOf } from '../src/initiative/gate';
import type { Moment } from '../src/initiative/when';
import type { AssistantNotice } from '../src/keeper/types';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 28, 9);

const moment = (o: Partial<Moment> = {}): Moment => ({
  now: NOW,
  digestAt: NOW + 8 * HOUR,
  told: [],
  perDay: NUMBERS.nudges.day,
  ...o,
});
const NIGHT: Partial<Moment> = { quietUntil: NOW + HOUR };
const MEETING: Partial<Moment> = { meetingUntil: NOW + HOUR };
const FULL: Partial<Moment> = { told: Array(NUMBERS.nudges.day).fill(NOW - HOUR) };

/** One of each thing a feature can tell the owner. A new kind of notice doesn't compile until it has its line here. */
const ONE_OF_EACH = {
  waiting: { what: 'waiting' },
  held: { what: 'held', stage: 'trial' },
  unknown: { what: 'unknown' },
  failed: { what: 'failed' },
  source: { what: 'source' },
  nudge: { what: 'nudge', channel: 'break' },
  digest: { what: 'digest' },
  mission: { what: 'mission' },
} satisfies Record<AssistantNotice['what'], Asks>;

const { waiting, source, mission, unknown, digest } = ONE_OF_EACH;
const trial: Asks = ONE_OF_EACH.held;
const trusted: Asks = { what: 'held', stage: 'trusted' };
const onScreen: Asks = { what: 'held', stage: 'trusted', screen: true };
const atOnce: Asks = { what: 'nudge', channel: 'now' };
const atBreak: Asks = ONE_OF_EACH.nudge;
const pressing: Asks = { ...atOnce, pressing: true };
const asked: Asks = { ...atBreak, asked: true };

describe('wayOf', () => {
  /** How each goes out: at a pause, while they work, at night, in a meeting (which is no pause), over the limit. */
  it.each<[says: string, a: Asks, ways: readonly [Way, Way, Way, Way, Way]]>([
    ['a card', waiting, ['silent', 'wait', 'wait', 'wait', 'summary']],
    ['a source that stopped', source, ['silent', 'wait', 'wait', 'wait', 'summary']],
    ['news of a mission', mission, ['silent', 'wait', 'wait', 'wait', 'summary']],
    ['something planned that was not sent', ONE_OF_EACH.failed, ['silent', 'wait', 'wait', 'wait', 'silent']],
    ['something it is not sure was sent', unknown, ['silent', 'wait', 'wait', 'wait', 'silent']],
    ['a nudge for a pause', atBreak, ['silent', 'wait', 'summary', 'wait', 'summary']],
    ['a nudge for now', atOnce, ['sound', 'sound', 'summary', 'sound', 'summary']],
    ['time to leave', pressing, ['sound', 'sound', 'sound', 'sound', 'sound']],
    ['what the owner pressed for', asked, ['silent', 'silent', 'silent', 'silent', 'silent']],
    ['a held effect on trial', trial, ['sound', 'sound', 'silent', 'silent', 'sound']],
    ['a held effect it does well', trusted, ['bar', 'bar', 'bar', 'bar', 'bar']],
    ['one that uses the screen', onScreen, ['sound', 'sound', 'silent', 'silent', 'sound']],
    ['a summary', digest, ['silent', 'silent', 'wait', 'silent', 'silent']],
  ])('%s', (_, a, ways) => {
    expect([
      wayOf(a, moment(), true),
      wayOf(a, moment(), false),
      wayOf(a, moment(NIGHT), true),
      wayOf(a, moment(MEETING), false),
      wayOf(a, moment(FULL), true),
    ]).toEqual(ways);
  });
});

describe('counts', () => {
  it('counts every notification but the summary and what the owner pressed for', () => {
    for (const a of [waiting, source, mission, unknown, trial, onScreen, atOnce, atBreak, pressing])
      expect([counts(a, 'sound'), counts(a, 'silent')]).toEqual([true, true]);
    for (const a of [digest, asked]) expect([counts(a, 'sound'), counts(a, 'silent')]).toEqual([false, false]);
  });

  it.each(['bar', 'summary', 'wait'] as const)('counts nothing that went no further than "%s"', (way) => {
    expect(counts(atOnce, way)).toBe(false);
  });
});

describe('the limit of a day', () => {
  /** What is asked for forty times, each time by the next feature, and how many interruptions come of it. */
  const interruptions = (from: readonly Asks[], o: Partial<Moment> = {}): number => {
    let told: readonly number[] = [];
    for (let i = 0; i < 40; i++) {
      const a = from[i % from.length];
      if (counts(a, wayOf(a, moment({ ...o, told }), true))) told = [...told, NOW];
    }
    return told.length;
  };
  const five = [atOnce, atBreak, waiting, source, mission];

  it('is one number for five features that all want to interrupt', () => {
    expect(NUMBERS.nudges.day).toBe(6);
    expect(interruptions(five)).toBe(6);
    for (const a of five) expect(interruptions([a])).toBe(6);
  });

  it.each([0, 1, 30])('holds for a limit of %i', (perDay) => {
    expect(interruptions(five, { perDay })).toBe(perDay);
  });

  it('is none at night', () => {
    expect(interruptions(five, NIGHT)).toBe(0);
  });

  it('leaves less room when something had to go past it', () => {
    const past = [pressing, trial, onScreen, unknown];
    for (const a of past) expect(counts(a, wayOf(a, moment(FULL), true))).toBe(true);
    expect(interruptions([pressing, atBreak], { perDay: 6 })).toBe(20 + 3);
  });
});
