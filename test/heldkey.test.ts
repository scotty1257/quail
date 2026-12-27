import { describe, expect, it } from 'vitest';
import { KeyPresses, LET_GO_MS, tellsPresses, UNKNOWN_PACE } from '../src/interaction/heldkey';

/** A Mac whose keyboard settings were never changed: half a second, then twelve a second. */
const MAC = { first: 500, every: 83 };

/** Which reads of one key, at these times, count as new presses. */
function presses(times: number[], pace = MAC) {
  const keys = new KeyPresses();
  keys.pace = pace;
  return times.map((at) => keys.note('y', at));
}

/** The times at which a key held for `ms` from `at` is read. */
function held(at: number, ms: number, { first, every } = MAC) {
  const times = [at];
  for (let next = at + first; next <= at + ms; next += every) times.push(next);
  return times;
}

describe('KeyPresses', () => {
  it.each([
    ['as a Mac comes', MAC],
    ['at the fastest the settings go', { first: 225, every: 30 }],
    ['at the slowest', { first: 1800, every: 1800 }],
    ['with a short delay and a slow repeat', { first: 225, every: 900 }],
  ])('takes a key held down for one press, %s', (_what, pace) => {
    const times = held(0, 8000, pace);
    expect(times.length).toBeGreaterThan(4);
    expect(presses(times, pace)).toEqual(times.map((_, i) => i === 0));
  });

  it('takes the same key for a new press once it has been quiet for longer than a held one is', () => {
    expect(presses([0, 610])).toEqual([true, true]);
    expect(presses([...held(0, 2000), 2700]).at(-1)).toBe(true);
    expect(presses([0, 330], { first: 225, every: 30 })).toEqual([true, true]);
    expect(presses([0, 1000], { first: 1020, every: 30 })).toEqual([true, false]);
  });

  describe('a gap that no key held down makes', () => {
    /** Which reads of one key, at these times, are of a key that was pressed again. */
    function pressedAgain(times: number[], pace = MAC) {
      const keys = new KeyPresses();
      keys.pace = pace;
      return times.map((at) => {
        const isNew = keys.note('y', at);
        expect(!isNew || keys.isPressed, `a new press at ${at}`).toBe(true);
        return keys.isPressed;
      });
    }

    it('is of a second press, also of one too soon to answer an approval', () => {
      expect(presses([0, 300, 600, 900])).toEqual([true, false, false, false]);
      expect(pressedAgain([0, 300, 600, 900])).toEqual([true, true, true, true]);
      // After repeats, any gap that is longer than theirs.
      expect(pressedAgain([...held(0, 2000), 2450]).at(-1)).toBe(true);
    });

    it.each([
      ['as a Mac comes', MAC],
      ['at the fastest the settings go', { first: 225, every: 30 }],
      ['at the slowest', { first: 1800, every: 1800 }],
      ['with a short delay and a slow repeat', { first: 225, every: 900 }],
    ])('is never in those of a held one, read up to 90 ms late: %s', (_what, pace) => {
      const times = held(0, 8000, pace);
      for (const late of [0, 40, 90])
        for (const odd of [0, 1]) {
          const read = times.map((at, i) => (i % 2 === odd ? at + late : at));
          expect(pressedAgain(read, pace).slice(1), `${late}`).toEqual(times.slice(1).map(() => false));
        }
    });

    it('can’t be told where the first repeat may be as late, nor where the pace is not known', () => {
      expect(pressedAgain([0, 500])).toEqual([true, false]);
      expect(pressedAgain([0, 100])).toEqual([true, false]);
      expect(pressedAgain([0, 300, 600], UNKNOWN_PACE)).toEqual([true, false, false]);
    });

    it.each([
      [MAC, true],
      [{ first: 225, every: 30 }, false],
      [UNKNOWN_PACE, false],
    ])('is there to be told at the pace %o: %s', (pace, tells) => {
      expect(tellsPresses(pace)).toBe(tells);
    });
  });

  it('takes a held key for one press also when one of its times is too early, as after a change of the clock', () => {
    expect(presses([10_000, 5500, 10_584, 10_667])).toEqual([true, false, false, false]);
  });

  it('never takes a key for pressed that the terminal says is held down, and keeps when the last one went down', () => {
    const keys = new KeyPresses();
    expect(keys.note('y', 5000, 'held')).toBe(false);
    expect(keys.down).toBe(Number.NEGATIVE_INFINITY);
    expect(keys.note('y', 60_000)).toBe(true);
    // The same key without its Shift, let go meanwhile.
    expect([keys.note('y', 90_000, 'held'), keys.note('Y', 120_000, 'held')]).toEqual([false, false]);
    expect(keys.down).toBe(60_000);
    expect(keys.note('Y', 130_000)).toBe(true);
  });

  it('waits as long as it always did while the pace is not known', () => {
    const keys = new KeyPresses();
    expect([0, LET_GO_MS - 1, 2 * LET_GO_MS - 2, 3 * LET_GO_MS].map((at) => keys.note('y', at))).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(keys.down).toBe(3 * LET_GO_MS);
  });

  it('knows what a read of several keys says, whatever the time: only repeats, or another key before it', () => {
    const keys = new KeyPresses();
    keys.pace = MAC;
    keys.note('y', 0);
    // Quail stood still for five seconds, and read all the repeats at once.
    expect(keys.note('y', 5000, 'repeat')).toBe(false);
    expect(keys.note('y', 5083)).toBe(false);
    expect(keys.down).toBe(0);
    expect(keys.note('y', 5100, 'new')).toBe(true);
    expect(keys.down).toBe(5100);
  });

  it('dates a key first heard together with its repeats to when it must have gone down', () => {
    const keys = new KeyPresses();
    keys.pace = MAC;
    keys.note('x', 0);
    expect(keys.note('y', 3000, 'repeat')).toBe(true);
    expect(keys.down).toBe(2500);
    // Not before the key heard last.
    keys.note('x', 3100);
    keys.note('y', 3200, 'repeat');
    expect(keys.down).toBe(3100);
  });

  it('counts from a press of its own that came too soon to be told from a repeat, once the next one comes', () => {
    const keys = new KeyPresses();
    keys.pace = MAC;
    const down = (at: number) => {
      keys.note('y', at);
      return keys.down;
    };
    // Every half a second: as late as a first repeat, so each is known for a press only by the one after it.
    expect([0, 500, 1000, 1500].map(down)).toEqual([0, 0, 500, 1000]);
    // The last of them stays down: it is still the press at 1500, however long it is held.
    expect([2000, 2083, 2166].map(down)).toEqual([1500, 1500, 1500]);
  });
});
