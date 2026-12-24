import { describe, expect, it } from 'vitest';
import { isPlainNumberColumn } from '../src/interaction/cardwords';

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
