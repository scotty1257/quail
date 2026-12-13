import { describe, expect, it } from 'vitest';
import { CHIRPS, chirp } from '../web/src/chirp';
import { dayPart, GREETING_KEY, GREETINGS, greeting, readLastGreeting, writeLastGreeting } from '../web/src/greeting';
import { pickOther } from '../web/src/pick';

/** A local time on one day, so the hour is the same in any time zone. */
const at = (hour: number, minute = 0, ms = 0) => new Date(2026, 11, 13, hour, minute, 0, ms);

/** What quail's voice rules out in a line: shouting, emoji and Title Case. */
function voiceFaults(text: string): string[] {
  const faults: string[] = [];
  if (text.includes('!')) faults.push('exclamation mark');
  if (/[^\x20-\x7e]/.test(text)) faults.push('not plain ASCII (emoji or a curly quote)');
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
  it('has at least twenty short lines in a plain voice: no exclamation marks, no emoji, sentence case', () => {
    expect(GREETINGS.length).toBeGreaterThanOrEqual(20);
    expect(new Set(GREETINGS.map((g) => g.text)).size).toBe(GREETINGS.length);
    for (const { text } of GREETINGS) {
      expect(voiceFaults(text), text).toEqual([]);
      // One line of the display serif on a wide window, two on a phone.
      expect(text.length, text).toBeLessThanOrEqual(46);
    }
  });

  it('keys some lines to each part of the day and leaves others for any hour', () => {
    for (const part of ['morning', 'afternoon', 'evening', 'late'] as const) {
      expect(GREETINGS.filter((g) => g.when === part).length, part).toBeGreaterThanOrEqual(3);
    }
    expect(GREETINGS.filter((g) => g.when === undefined).length).toBeGreaterThanOrEqual(8);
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
    expect(greeting(at(9)).text).not.toMatch(/afternoon|evening|late/i);
    expect(GREETINGS.filter((g) => g.when === 'morning').map((g) => g.text)).toContain(
      'Good morning. What are we working on?',
    );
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
    expect(new Set(run).size).toBeGreaterThanOrEqual(10);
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
