import { describe, expect, it } from 'vitest';
import { parseWhen, sortEvents, whenProblem } from '../src/apple';

describe("today's events", () => {
  it('sorts by start time, not by the locale time string', () => {
    const out = ['36000\t10:00:00 AM — Review', '50400\t2:00:00 PM — Dentist', '32400\t9:00:00 AM — Standup', ''].join(
      '\n',
    );
    expect(sortEvents(out)).toEqual(['9:00:00 AM — Standup', '10:00:00 AM — Review', '2:00:00 PM — Dentist']);
  });
});

describe('parseWhen', () => {
  it('rejects dates and times that do not exist instead of rolling them over', () => {
    expect(parseWhen('2026-02-30 10:00')).toBeUndefined();
    expect(parseWhen('2026-11-20 25:00')).toBeUndefined();
    expect(parseWhen('2026-11-20 09:75')).toBeUndefined();
    expect(parseWhen('2026-13-01')).toBeUndefined();
    expect(parseWhen('2028-02-29 08:15')?.getDate()).toBe(29);
  });

  it('refuses a time with am/pm or a zone instead of dropping it', () => {
    expect(parseWhen('2026-12-08 3pm')).toBeUndefined();
    expect(parseWhen('2026-12-08 9:30pm')).toBeUndefined();
    expect(parseWhen('2026-12-08 15:00Z')).toBeUndefined();
    expect(parseWhen('2026-12-08T15:00:00+02:00')).toBeUndefined();
    expect(parseWhen('2026-12-08T15:00:00')?.getHours()).toBe(15);
    expect(parseWhen(' 2026-12-08 15:00 ')?.getHours()).toBe(15);
    expect(whenProblem('2026-12-08 3pm')).toMatch(/24-hour/);
  });

  it('says why a date was refused', () => {
    expect(whenProblem('2026-02-30 10:00')).toMatch(/doesn't exist/);
    expect(whenProblem('tomorrow')).toMatch(/YYYY-MM-DD HH:MM/);
  });
});
