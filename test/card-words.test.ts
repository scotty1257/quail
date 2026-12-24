import { describe, expect, it } from 'vitest';
import { isPlainNumberColumn, minutesAhead } from '../src/interaction/cardwords';

describe('a column of numbers that are names', () => {
  it.each(['id', 'ID', 'user_id', 'userId', 'Year', 'No.', 'Issue number', 'Port', 'Error code', 'Zip'])(
    'writes %s without separators',
    (label) => {
      expect(isPlainNumberColumn(label, [12345])).toBe(true);
    },
  );

  it.each(['Size', 'Width', 'Idle', 'Notes', 'Downloads', 'Yearly total'])('keeps separators for %s', (label) => {
    expect(isPlainNumberColumn(label, [12345])).toBe(false);
  });

  it('takes whole numbers from 1900 to 2100 to be years, whatever the column is called', () => {
    expect(isPlainNumberColumn('Released', [1900, null, 2100])).toBe(true);
    expect(isPlainNumberColumn('Released', [1899, 2001])).toBe(false);
    expect(isPlainNumberColumn('Released', [2001, 2101])).toBe(false);
    expect(isPlainNumberColumn('Released', [2001.5])).toBe(false);
    expect(isPlainNumberColumn('Released', [2001, '2002'])).toBe(false);
  });

  it('says nothing of a column with no number in it', () => {
    expect(isPlainNumberColumn('Released', [null, null])).toBe(false);
    expect(isPlainNumberColumn('Released', [])).toBe(false);
  });
});

describe('how far ahead one place is of another', () => {
  const NY = 'America/New_York';
  const AT = Date.UTC(2026, 11, 23, 17, 14);

  it.each([0, 29, 30, 45, 59.999])('counts whole minutes, %s seconds past one', (seconds) => {
    const at = AT + seconds * 1000;
    expect(minutesAhead(at, 'Asia/Tokyo', NY)).toBe(14 * 60);
    expect(minutesAhead(at, 'America/Toronto', NY)).toBe(0);
    expect(minutesAhead(at, 'Asia/Kolkata', NY)).toBe(10 * 60 + 30);
    expect(minutesAhead(at, NY, 'Asia/Tokyo')).toBe(-14 * 60);
  });

  it('follows each place into and out of daylight saving', () => {
    // New York moved its clocks on 14 March 2027, London not until the 28th.
    expect(minutesAhead(Date.UTC(2027, 2, 14, 6, 59, 45), 'Europe/London', NY)).toBe(5 * 60);
    expect(minutesAhead(Date.UTC(2027, 2, 14, 7, 0, 45), 'Europe/London', NY)).toBe(4 * 60);
    expect(minutesAhead(Date.UTC(2027, 2, 28, 1, 0, 45), 'Europe/London', NY)).toBe(5 * 60);
  });
});
