import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appleProblem,
  daysAsked,
  dueSaid,
  lengthSaid,
  noteName,
  parseWhen,
  placeShown,
  scriptFailure,
  spanAsked,
  startSaid,
  whenProblem,
} from '../src/apple';
import { stampOf } from '../src/calendar';

beforeEach(() => {
  vi.stubEnv('TZ', 'America/New_York');
  vi.useFakeTimers({ now: new Date(2026, 11, 28, 9), toFake: ['Date'] });
});
afterEach(() => void vi.useRealTimers());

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

describe('when an event is', () => {
  const spanOf = (when?: string, minutes?: number) => spanAsked({ when, minutes });
  const stamps = (when: string, minutes?: number) => {
    const { start, end } = spanOf(when, minutes);
    return [stampOf(start), stampOf(end)];
  };

  it('is an hour long, or as long as the call says, or a whole day', () => {
    expect(stamps('2026-12-31 14:00')).toEqual(['2026-12-31 14:00:00', '2026-12-31 15:00:00']);
    expect(stamps('2026-12-31 14:00', 90)).toEqual(['2026-12-31 14:00:00', '2026-12-31 15:30:00']);
    expect(stamps('2026-12-31', 90)).toEqual(['2026-12-31 00:00:00', '2027-01-01 00:00:00']);
  });

  it('is said with its day and its length', () => {
    expect([startSaid(spanOf('2026-12-31 14:00')), lengthSaid(spanOf('2026-12-31 14:00', 90))]).toEqual([
      'Thursday 31 December 2026, 14:00',
      '1 hour 30 minutes',
    ]);
    expect([startSaid(spanOf('2026-12-31')), lengthSaid(spanOf('2026-12-31'))]).toEqual([
      'Thursday 31 December 2026',
      'all day',
    ]);
  });

  it('is asked for when the call says nothing that is a time', () => {
    for (const when of [undefined, '', ' \u200b']) expect(() => spanOf(when)).toThrow(/^when is required/);
    expect(() => spanOf('next Friday')).toThrow(/^Couldn't parse "next Friday"/);
  });
});

describe('the days of a look-up', () => {
  const daysOf = (when?: string, days?: number) => {
    const asked = daysAsked(when, days);
    return 'problem' in asked ? asked.problem : [asked.which, stampOf(asked.range.from), stampOf(asked.range.to)];
  };

  it('are whole ones, from today or the day it names', () => {
    expect(daysOf()).toEqual(['on Mon, Dec 28, 2026', '2026-12-28 00:00:00', '2026-12-29 00:00:00']);
    expect(daysOf(' ')).toEqual(daysOf());
    expect(daysOf('2026-12-31 15:00', 3)).toEqual([
      'from Thu, Dec 31, 2026 to Sat, Jan 2, 2027',
      '2026-12-31 00:00:00',
      '2027-01-03 00:00:00',
    ]);
    expect(daysOf('soon')).toMatch(/^Couldn't parse "soon"/);
  });
});

describe('what a card or a receipt says', () => {
  it('has a reminder’s day alone when it has no time of day', () => {
    expect(dueSaid('2026-12-31 00:00:00')).toBe('Thursday 31 December 2026');
    expect(dueSaid('2026-12-31 14:00:00')).toBe('Thursday 31 December 2026, 14:00');
    expect(dueSaid(null)).toBeUndefined();
  });

  it('puts the name of a list in quotation marks, on one line, unless it is quail’s own', () => {
    expect(placeShown('Quail')).toBe('Quail');
    expect(placeShown('Home')).toBe('"Home"');
    // Somebody who shares a list may have named it so that it reads as more of the question.
    expect(placeShown('Home\nWhen: never')).not.toContain('\n');
  });

  it('calls a note by its first line, cut when it is long', () => {
    expect(noteName('\n\nBoiler\nThe code is 4412')).toBe('Boiler');
    expect(noteName('x'.repeat(81))).toBe(`${'x'.repeat(80)}…`);
  });
});

describe('how a script failed', () => {
  const failed = (stderr: string, more = {}) =>
    Object.assign(new Error('Command failed: osascript -e … Call Ana'), { stderr, ...more });

  it('is read from what osascript answered, never from the command line, which has the owner’s text', () => {
    expect(scriptFailure(failed('', { killed: true })).why).toBe('late');
    expect(
      scriptFailure(failed('0:1: execution error: Reminders got an error: AppleEvent timed out. (-1712)')).why,
    ).toBe('late');
    expect(scriptFailure(failed('0:1: execution error: Not authorized to send Apple events. (-1743)')).why).toBe(
      'not allowed',
    );
    expect(scriptFailure(failed('0:1: execution error: Reminders got an error: No. (-10000)\nmore'))).toEqual({
      why: 'other',
      said: 'Reminders got an error: No. (-10000)',
    });
  });

  it('is for want of a permission by macOS’s number alone, which it gives before the app is asked anything', () => {
    // An app says this of what it won't have changed, also when the script has changed something else before.
    const refused = "Calendar got an error: Can't set start date of event 1. Access not allowed. (-10003)";
    expect(scriptFailure(failed(`0:1: execution error: ${refused}`))).toEqual({ why: 'other', said: refused });
    // Whoever sends an invitation picks its uid, which can be in what the app says.
    const forged = `Can't get event id "x (-1743)\n" of calendar 1. Invalid index. (-1719)`;
    expect(scriptFailure(failed(`0:1: execution error: ${forged}`)).why).toBe('other');
    expect(scriptFailure(new Error('Command failed: osascript -e … (-1743)')).why).toBe('other');
  });

  it('names both permissions of Calendar, and the one of the others', () => {
    const blocked = failed('execution error: Not authorized to send Apple events. (-1743)');
    expect(appleProblem('Calendar', blocked)).toMatch(/Automation, and under Calendars there too\.$/);
    expect(appleProblem('Reminders', blocked)).toMatch(/Automation\.$/);
  });
});
