import { describe, expect, it } from 'vitest';
import { CHIRPS, chirp } from '../web/src/chirp';
import {
  dayPart,
  fitsHour,
  GREETING_KEY,
  GREETING_NAME_KEY,
  GREETINGS,
  greeting,
  greetingLine,
  readGreetingName,
  readLastGreeting,
  refreshedGreeting,
  writeGreetingName,
  writeLastGreeting,
} from '../web/src/greeting';
import { pickOther } from '../web/src/pick';

/** A local time on one day, so the hour is the same in any time zone. */
const at = (hour: number, minute = 0, ms = 0) => new Date(2026, 11, 13, hour, minute, 0, ms);

/** What quail's voice rules out in a line: shouting, emoji, a typewriter's apostrophe and Title Case. */
function voiceFaults(text: string): string[] {
  const faults: string[] = [];
  if (text.includes('!')) faults.push('exclamation mark');
  if (/\p{Extended_Pictographic}/u.test(text)) faults.push('emoji');
  // The serif has a real apostrophe, so the lines use it.
  if (/['"]/.test(text)) faults.push('a straight quote where a typographic one belongs');
  if (!/^[A-Z]/.test(text)) faults.push('does not start with a capital');
  if (!/[.?]$/.test(text)) faults.push('does not end with a full stop or question mark');
  // Sentence case: a capital only starts a sentence, or is the word "I".
  for (const sentence of text.split(/(?<=[.?]) /)) {
    if (/ (?!I\b)[A-Z]/.test(sentence)) faults.push(`a capital inside "${sentence}"`);
  }
  return faults;
}

describe('pickOther', () => {
  it('returns one of the candidates, chosen by the seed, and never the last one', () => {
    const candidates = [3, 5, 8, 13];
    for (let seed = 0; seed < 500; seed++) {
      for (const last of [undefined, 3, 5, 8, 13, 99]) {
        const picked = pickOther(candidates, seed, last);
        expect(candidates).toContain(picked);
        expect(picked).not.toBe(last);
        expect(pickOther(candidates, seed, last)).toBe(picked);
      }
    }
  });

  it('spreads neighbouring seeds over every candidate, so a visit a millisecond later is not the same pick', () => {
    const seen = new Set<number>();
    const start = at(9).getTime();
    for (let i = 0; i < 200; i++) seen.add(pickOther([0, 1, 2, 3, 4, 5, 6, 7], start + i));
    expect(seen.size).toBe(8);
  });

  it('gives the only candidate when there is no other, rather than nothing', () => {
    expect(pickOther([4], 123, 4)).toBe(4);
  });
});

describe('the home greeting', () => {
  it('is only a greeting: no question, no second sentence, no punctuation before the name', () => {
    expect(new Set(GREETINGS.map((g) => g.text)).size).toBe(GREETINGS.length);
    for (const { text } of GREETINGS) expect(text).toMatch(/^[A-Z][a-z]*( [a-z]+)*$/);
  });

  it("is followed by the owner's name, and stands alone when there is none", () => {
    expect(greetingLine('Good morning', 'Scotty')).toBe('Good morning, Scotty');
    expect(greetingLine('Good morning', ' Scotty ')).toBe('Good morning, Scotty');
    for (const none of [undefined, '', '  ']) expect(greetingLine('Good morning', none)).toBe('Good morning');
  });

  it('remembers the name in this browser, forgets one that was unset, and survives blocked storage', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    expect(readGreetingName(storage)).toBeUndefined();
    writeGreetingName('Scotty', storage);
    expect(store.get(GREETING_NAME_KEY)).toBe('Scotty');
    expect(readGreetingName(storage)).toBe('Scotty');
    writeGreetingName(undefined, storage);
    expect(readGreetingName(storage)).toBeUndefined();
    const blocked = () => {
      throw new Error('blocked');
    };
    expect(readGreetingName({ getItem: blocked })).toBeUndefined();
    expect(() => writeGreetingName('Scotty', { setItem: blocked })).not.toThrow();
  });

  it('keys some greetings to the morning, afternoon and evening and leaves others for any hour', () => {
    for (const part of ['morning', 'afternoon', 'evening'] as const) {
      expect(GREETINGS.filter((g) => g.when === part).length, part).toBeGreaterThanOrEqual(2);
    }
    expect(GREETINGS.filter((g) => g.when === undefined).length).toBeGreaterThanOrEqual(3);
  });

  it('calls 5 to 11 the morning, 12 to 16 the afternoon, 17 to 21 the evening and the rest a late night', () => {
    expect(Array.from({ length: 24 }, (_, hour) => dayPart(hour))).toEqual([
      ...Array(5).fill('late'),
      ...Array(7).fill('morning'),
      ...Array(5).fill('afternoon'),
      ...Array(5).fill('evening'),
      ...Array(2).fill('late'),
    ]);
  });

  it('only says a line that fits the hour, and says every line that does', () => {
    for (let hour = 0; hour < 24; hour++) {
      const fits = GREETINGS.map((g, i) => ({ ...g, i })).filter((g) => !g.when || g.when === dayPart(hour));
      const said = new Set<number>();
      for (let ms = 0; ms < 600; ms++) {
        const line = greeting(at(hour, ms % 60, ms));
        expect(GREETINGS[line.index].text).toBe(line.text);
        expect(
          fits.map((g) => g.i),
          `${hour}h: ${line.text}`,
        ).toContain(line.index);
        said.add(line.index);
      }
      expect(said.size, `${hour}h`).toBe(fits.length);
    }
    expect(greeting(at(9)).text).not.toMatch(/afternoon|evening/i);
    expect(GREETINGS.filter((g) => g.when === 'morning').map((g) => g.text)).toContain('Good morning');
  });

  it('never repeats the line shown last time, whatever the moment', () => {
    for (let hour = 0; hour < 24; hour++) {
      for (let last = 0; last < GREETINGS.length; last++) {
        for (let ms = 0; ms < 40; ms++) expect(greeting(at(hour, 0, ms), last).index).not.toBe(last);
      }
    }
    // A run of visits, each remembering the one before: no two in a row match, and the pool gets used.
    let last: number | undefined;
    const run: number[] = [];
    for (let visit = 0; visit < 300; visit++) {
      const line = greeting(new Date(at(14).getTime() + visit * 7919), last);
      expect(line.index).not.toBe(last);
      run.push(line.index);
      last = line.index;
    }
    expect(new Set(run).size).toBe(GREETINGS.filter((g) => fitsHour(g, 14)).length);
  });

  it('picks again when home is come back to in another part of the day, and only then', () => {
    const indexOf = (text: string) => GREETINGS.findIndex((g) => g.text === text);
    const evening = { index: indexOf('Good evening'), text: 'Good evening' };
    expect(evening.index).toBeGreaterThan(-1);
    // Left open at 21:00 and looked at again at 08:00: an evening greeting no longer fits.
    const morning = refreshedGreeting(evening, at(8));
    expect(morning.index).not.toBe(evening.index);
    expect([undefined, 'morning']).toContain(GREETINGS[morning.index].when);
    // Still evening: the same line, and the same object, so nothing redraws.
    expect(refreshedGreeting(evening, at(21, 30))).toBe(evening);
    expect(refreshedGreeting(evening, at(17))).toBe(evening);
    // A line for any hour never changes under the reader.
    const any = { index: 1, text: GREETINGS[1].text };
    expect(GREETINGS[1].when).toBeUndefined();
    for (let hour = 0; hour < 24; hour++) expect(refreshedGreeting(any, at(hour))).toBe(any);
    // An index from an older pool is left alone rather than guessed at.
    const stale = { index: 999, text: 'gone' };
    expect(refreshedGreeting(stale, at(8))).toBe(stale);
  });

  it('is pure: the same moment and last line give the same greeting', () => {
    expect(greeting(at(8, 15, 123), 2)).toEqual(greeting(at(8, 15, 123), 2));
    expect(greeting(at(8, 15, 123))).toEqual(greeting(at(8, 15, 123), undefined));
  });

  it('remembers the last line in this browser, and treats anything unreadable as no line', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    expect(readLastGreeting(storage)).toBeUndefined();
    writeLastGreeting(7, storage);
    expect(store.get(GREETING_KEY)).toBe('7');
    expect(readLastGreeting(storage)).toBe(7);
    for (const junk of ['', 'seven', '-1', '2.5', String(GREETINGS.length), 'NaN']) {
      store.set(GREETING_KEY, junk);
      expect(readLastGreeting(storage), junk).toBeUndefined();
    }
    const refuses = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
    };
    expect(readLastGreeting(refuses)).toBeUndefined();
    expect(() => writeLastGreeting(1, refuses)).not.toThrow();
    expect(readLastGreeting(undefined)).toBeUndefined();
    expect(() => writeLastGreeting(1, undefined)).not.toThrow();
  });
});

describe("the bird's chirps", () => {
  it('has at least a dozen short lines in the same plain voice', () => {
    expect(CHIRPS.length).toBeGreaterThanOrEqual(12);
    expect(new Set(CHIRPS).size).toBe(CHIRPS.length);
    for (const text of CHIRPS) {
      expect(voiceFaults(text), text).toEqual([]);
      // A bubble beside the bird, on one line at a phone's width.
      expect(text.length, text).toBeLessThanOrEqual(24);
    }
  });

  it('never says the same line twice running, and gets through the whole pool', () => {
    let last: number | undefined;
    const said = new Set<number>();
    for (let seed = 0; seed < 400; seed++) {
      const line = chirp(seed * 31, last);
      expect(CHIRPS[line.index]).toBe(line.text);
      expect(line.index).not.toBe(last);
      said.add(line.index);
      last = line.index;
    }
    expect(said.size).toBe(CHIRPS.length);
  });

  it('is pure: the same seed and last line give the same chirp', () => {
    expect(chirp(42, 3)).toEqual(chirp(42, 3));
  });
});
