import { describe, expect, it } from 'vitest';
import { AWAY_AFTER, atBreak, type Between, leaveAt, PAUSE_AFTER, presenceStep } from '../src/initiative/moment';
import type { Presence } from '../src/keeper/types';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const NOW = Date.UTC(2026, 11, 28, 9);

describe('presenceStep', () => {
  it.each<[idle: number, locked: boolean, state: Presence['state']]>([
    [0, false, 'typing'],
    [PAUSE_AFTER - 1, false, 'typing'],
    [PAUSE_AFTER, false, 'pause'],
    [AWAY_AFTER - 1, false, 'pause'],
    [AWAY_AFTER, false, 'away'],
    [0, true, 'locked'],
    [AWAY_AFTER, true, 'locked'],
  ])('reads %i ms without a touch, locked: %s, as "%s"', (idle, locked, state) => {
    expect(presenceStep(undefined, idle, locked, NOW)).toEqual({ state, since: NOW });
  });

  it('gives the same object while nothing changes, so the app sends only changes', () => {
    const typing = presenceStep(undefined, 0, false, NOW);
    expect(presenceStep(typing, SECOND, false, NOW + SECOND)).toBe(typing);
  });

  it.each([
    ['away', AWAY_AFTER, false],
    ['locked', 0, true],
  ] as const)('notes when they came back from "%s", and keeps it through the next pause', (_, idle, locked) => {
    const gone = presenceStep(presenceStep(undefined, 0, false, 1), idle, locked, 2);
    expect(gone).not.toHaveProperty('back');
    const here = presenceStep(gone, 0, false, 3);
    expect(here).toEqual({ state: 'typing', since: 3, back: 3 });
    expect(presenceStep(here, PAUSE_AFTER, false, 4)).toEqual({ state: 'pause', since: 4, back: 3 });
  });

  it('does not take a lock after a walk away for coming back', () => {
    const away = presenceStep(undefined, AWAY_AFTER, false, 1);
    expect(presenceStep(away, AWAY_AFTER, true, 2)).toEqual({ state: 'locked', since: 2 });
  });
});

describe('atBreak', () => {
  const at = (state: Presence['state'], back?: number): Presence => ({ state, since: NOW - MINUTE, back });
  const isBreak = (o: Partial<Between>) => atBreak({ now: NOW, inMeeting: false, since: NOW - MINUTE, ...o });

  it.each<[says: string, o: Partial<Between>, isBreak: boolean]>([
    ['no app says where they are', {}, true],
    ['a meeting is on, though no app says where they are', { inMeeting: true }, false],
    ['they came back during a meeting', { inMeeting: true, presence: at('typing', NOW) }, false],
    ['they type', { presence: at('typing') }, false],
    ['they stopped for a moment', { presence: at('pause') }, false],
    ['they are away', { presence: at('away', NOW) }, false],
    ['the Mac is locked', { presence: at('locked', NOW), since: NOW - 91 * MINUTE }, false],
    ['they came back 2 minutes ago', { presence: at('typing', NOW - 2 * MINUTE) }, true],
    ['they came back longer ago', { presence: at('typing', NOW - 2 * MINUTE - 1) }, false],
    ['a meeting ended 10 minutes ago', { presence: at('pause'), meetingOver: NOW - 10 * MINUTE }, true],
    ['a meeting ended longer ago', { presence: at('pause'), meetingOver: NOW - 10 * MINUTE - 1 }, false],
    ['a meeting ended and they already type', { presence: at('typing'), meetingOver: NOW - MINUTE }, false],
    ['it has waited 45 minutes and they stop', { presence: at('pause'), since: NOW - 45 * MINUTE }, true],
    ['it has waited 45 minutes and they type', { presence: at('typing'), since: NOW - 45 * MINUTE }, false],
    ['it has waited 90 minutes', { presence: at('typing'), since: NOW - 90 * MINUTE }, true],
    ['it has waited nearly that long', { presence: at('typing'), since: NOW - 90 * MINUTE + 1 }, false],
  ])('%s', (_, o, expected) => {
    expect(isBreak(o)).toBe(expected);
  });
});

describe('leaveAt', () => {
  const start = Date.UTC(2026, 11, 28, 14);
  const minutesBefore = (wayMs: number) => {
    const { leave, tell } = leaveAt(start, wayMs);
    return [(start - leave) / MINUTE, (leave - tell) / MINUTE];
  };

  it('adds a quarter and ten minutes to the way, and says so ten minutes before', () => {
    expect(minutesBefore(24 * MINUTE)).toEqual([40, 10]);
  });

  it('rounds to five minutes, always to the earlier', () => {
    expect(minutesBefore(24 * MINUTE + SECOND)).toEqual([45, 10]);
    expect(minutesBefore(0)).toEqual([10, 10]);
  });
});
