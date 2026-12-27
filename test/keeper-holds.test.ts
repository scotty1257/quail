import { describe, expect, it } from 'vitest';
import { holdNow } from '../src/keeper/holds';
import { isOld, type Presence } from '../src/keeper/types';

const NOW = Date.UTC(2026, 11, 27, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const at = (state: Presence['state'], back?: number): Presence => ({ state, since: 0, back });

/** What happens to a hold that ran out `late` ms ago. Less than 0: it has not run out yet. */
const ranOut = (late: number, o: { phone?: boolean; presence?: Presence } = {}) =>
  holdNow(NOW - late, NOW, o.phone ?? false, o.presence);

describe('holdNow: a hold counts only while the owner could be told', () => {
  it('waits until its time has come, whoever is there', () => {
    expect(ranOut(-1, { phone: true, presence: at('typing') })).toBe('wait');
    expect(ranOut(0, { phone: true, presence: at('typing') })).toBe('go');
  });

  it('goes when the owner is at the Mac', () => {
    expect(ranOut(0, { presence: at('typing') })).toBe('go');
    expect(ranOut(2 * MINUTE, { presence: at('pause') })).toBe('go');
  });

  it.each(['away', 'locked'] as const)('waits, however late, while the Mac is %s and no phone is reached', (state) => {
    expect(ranOut(0, { presence: at(state) })).toBe('wait');
    expect(ranOut(HOUR, { presence: at(state) })).toBe('wait');
  });

  it.each(['away', 'locked'] as const)('goes on time while the Mac is %s when a phone is reached', (state) => {
    expect(ranOut(0, { phone: true, presence: at(state) })).toBe('go');
  });

  it('starts again more than 2 minutes late: nobody was here to stop it', () => {
    expect(ranOut(2 * MINUTE + 1, { presence: at('typing') })).toBe('again');
    expect(ranOut(HOUR, { phone: true, presence: at('locked') })).toBe('again');
  });

  it('starts again when the owner came back just before or after it ran out', () => {
    expect(ranOut(MINUTE, { presence: at('typing', NOW - 1000) })).toBe('again');
    expect(ranOut(0, { presence: at('typing', NOW - MINUTE) })).toBe('again');
  });

  it('goes when the owner has been back for 2 minutes, so a hold that started again ends', () => {
    expect(ranOut(0, { presence: at('typing', NOW - 2 * MINUTE) })).toBe('go');
    expect(ranOut(0, { presence: at('typing', NOW - 2 * MINUTE + 1) })).toBe('again');
  });

  it('doesn’t mind that the owner just came back when their phone was reached all along', () => {
    expect(ranOut(0, { phone: true, presence: at('typing', NOW) })).toBe('go');
  });

  it('never goes on a time that is no number', () => {
    const none = undefined as unknown as number;
    for (const n of [Number.NaN, none]) {
      expect(holdNow(n, NOW, true, at('typing')), 'when it runs out').toBe('wait');
      expect(holdNow(NOW, n, true, at('typing')), 'the time now').toBe('wait');
    }
    expect(ranOut(0, { presence: at('typing', Number.NaN) }), 'when the owner came back').toBe('again');
  });

  it('goes where nobody can say who is there (quail keep), unless it is late', () => {
    expect(ranOut(0)).toBe('go');
    expect(ranOut(HOUR)).toBe('again');
  });
});

describe('isOld', () => {
  it('takes what came a day after it happened for no news', () => {
    expect(isOld({ at: 0, got: 24 * HOUR })).toBe(true);
    expect(isOld({ at: 0, got: 24 * HOUR - 1 })).toBe(false);
  });
});
