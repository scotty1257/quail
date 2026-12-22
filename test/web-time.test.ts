import { describe, expect, it, vi } from 'vitest';
import { messageTime } from '../web/src/time';

/** A local time, so the test reads the same in any time zone. */
const local = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

describe("a message's time", () => {
  const now = local(2026, 12, 13, 16, 30);

  it('is the time alone for a message said today', () => {
    expect(messageTime(local(2026, 12, 13, 14, 5), now, 'en-GB')?.text).toBe('14:05');
    expect(messageTime(local(2026, 12, 13, 0, 1), now, 'en-GB')?.text).toBe('00:01');
  });

  it('builds its formatters once per locale, not for every message drawn', () => {
    const built = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      for (let min = 0; min < 20; min++) messageTime(local(2026, 12, 13, 14, min), now, 'en-CA');
      // Those with a shape; the one without reads which zone the clock is in.
      const shaped = () => built.mock.calls.filter(([, shape]) => shape).length;
      const once = shaped();
      expect(once).toBeLessThanOrEqual(3);
      expect(messageTime(local(2025, 12, 13, 14, 5), now, 'en-CA')?.text).toContain('2025');
      expect(shaped()).toBeLessThanOrEqual(4);
    } finally {
      built.mockRestore();
    }
  });

  it('follows the clock to another zone, even one with the same time today', () => {
    const july = Date.UTC(2026, 6, 1, 12);
    const winter = Date.UTC(2026, 11, 13, 12);
    try {
      vi.stubEnv('TZ', 'America/New_York');
      expect(messageTime(july, winter, 'en-GB')?.text).toBe('1 Jul, 08:00');
      vi.stubEnv('TZ', 'America/Bogota');
      expect(messageTime(july, winter, 'en-GB')?.text).toBe('1 Jul, 07:00');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('adds the day and month for an earlier day of this year', () => {
    expect(messageTime(local(2026, 12, 12, 9, 15), now, 'en-GB')?.text).toBe('12 Dec, 09:15');
    expect(messageTime(local(2026, 1, 2, 23, 59), now, 'en-GB')?.text).toBe('2 Jan, 23:59');
  });

  it('adds the year for an earlier year', () => {
    expect(messageTime(local(2025, 12, 13, 14, 5), now, 'en-GB')?.text).toBe('13 Dec 2025, 14:05');
  });

  it("is written the way the reader's locale writes it", () => {
    // Some ICU versions part the time from AM/PM with a narrow no-break space.
    const plain = (text: string | undefined) => text?.replace(/[  ]/g, ' ');
    expect(plain(messageTime(local(2026, 12, 13, 14, 5), now, 'en-US')?.text)).toBe('2:05 PM');
    expect(plain(messageTime(local(2026, 12, 12, 9, 15), now, 'en-US')?.text)).toBe('Dec 12, 9:15 AM');
    expect(plain(messageTime(local(2025, 12, 13, 14, 5), now, 'en-US')?.text)).toBe('Dec 13, 2025, 2:05 PM');
  });

  it('goes by the calendar day, not by how long ago: a minute before midnight is yesterday', () => {
    const justAfterMidnight = local(2026, 12, 13, 0, 5);
    expect(messageTime(local(2026, 12, 12, 23, 59), justAfterMidnight, 'en-GB')?.text).toBe('12 Dec, 23:59');
  });

  it('carries the machine-readable time and the full date, for the <time> element and its tooltip', () => {
    const at = local(2026, 12, 13, 14, 5);
    const time = messageTime(at, now, 'en-GB');
    expect(time?.iso).toBe(new Date(at).toISOString());
    expect(time?.full).toContain('13 December 2026');
    expect(time?.full).toContain('14:05');
  });

  it('is nothing for a message with no time, or one that is not a time', () => {
    expect(messageTime(undefined, now, 'en-GB')).toBeUndefined();
    expect(messageTime(Number.NaN, now, 'en-GB')).toBeUndefined();
    expect(messageTime(-1, now, 'en-GB')).toBeUndefined();
    expect(messageTime(8.7e15, now, 'en-GB')).toBeUndefined();
  });
});
