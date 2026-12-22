import { describe, expect, it } from 'vitest';
import { hoursText, parseHours } from '../web/src/hours';

/** A Monday at noon, in the reader's own time. */
const MONDAY = new Date(2026, 11, 21, 12);
const SUNDAY = new Date(2026, 11, 20, 12);
const say = (text: string, over: Partial<Parameters<typeof hoursText>[1]> = {}) =>
  hoursText(text, { now: MONDAY, today: true, locale: 'en-US', ...over });

describe('opening hours in words', () => {
  it("says today's hours, with the week behind them in runs of equal days", () => {
    expect(say('Mo-Fr 07:00-18:00; Sa 08:30-17:00')).toEqual({
      line: 'Today 7 AM – 6 PM',
      week: [
        { days: 'Mon – Fri', hours: '7 AM – 6 PM' },
        { days: 'Sat', hours: '8:30 AM – 5 PM' },
        { days: 'Sun', hours: 'Closed' },
      ],
    });
    expect(say('Mo-Fr 07:00-18:00', { now: SUNDAY }).line).toBe('Today closed');
  });

  it("names the weekday when the place's day may not be the reader's", () => {
    expect(say('Mo-Fr 07:00-18:00', { today: false }).line).toBe('Mon 7 AM – 6 PM');
  });

  it('says hours that never change in one line, with no week to open', () => {
    expect(say('Mo-Su 07:00-17:00')).toEqual({ line: 'Every day 7 AM – 5 PM' });
    expect(say('07:00-17:00', { locale: 'en-GB' })).toEqual({ line: 'Every day 07:00 – 17:00' });
    expect(say('24/7')).toEqual({ line: 'Open 24 hours' });
    expect(say('Mo-Su 00:00-24:00')).toEqual({ line: 'Open 24 hours' });
  });

  it('reads split shifts, closing after midnight, a week that wraps and lists of days', () => {
    expect(say('Mo-Fr 11:30-14:00,17:00-22:00').line).toBe('Today 11:30 AM – 2 PM, 5 PM – 10 PM');
    expect(say('Mo 18:00-02:00').line).toBe('Today 6 PM – 2 AM');
    expect(parseHours('Sa-Mo 10:00-12:00')?.map((d) => d.length)).toEqual([1, 0, 0, 0, 0, 1, 1]);
    expect(parseHours('Mo,We, Fr 10:00-12:00')?.map((d) => d.length)).toEqual([1, 0, 1, 0, 1, 0, 0]);
  });

  it('lets a later rule replace a day, and one after a comma add to it', () => {
    expect(say('Mo-Su 09:00-17:00; Mo off').line).toBe('Today closed');
    expect(say('Mo-Fr 09:00-12:00, Mo 13:00-15:00').line).toBe('Today 9 AM – 12 PM, 1 PM – 3 PM');
  });

  it('leaves public holidays out of the week', () => {
    expect(say('Mo-Su 07:00-17:00; PH off').line).toBe('Every day 7 AM – 5 PM');
    expect(say('Mo-Su,PH 07:00-17:00').line).toBe('Every day 7 AM – 5 PM');
  });

  it.each([
    'Mo-Fr sunrise-sunset',
    'Apr-Oct: Mo-Su 09:00-17:00',
    'Mo-Fr 09:00+',
    'Mo-Fr 09:00-17:00 "by appointment"',
    'Mo[1] 09:00-12:00',
    'SH 09:00-12:00',
    'PH off',
    'Mo-Fr',
    'Mo-Fr 25:00-26:00',
    'Mo-Fr 09:00-17:75',
    'call us',
    ';',
  ])('shows %j as written', (text) => {
    expect(say(text)).toEqual({ line: text });
  });
});
