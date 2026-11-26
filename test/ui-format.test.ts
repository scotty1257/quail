import { describe, expect, it } from 'vitest';
import { duration } from '../src/ui/components';

describe('duration', () => {
  it('shows seconds, minutes and hours', () => {
    expect(duration(9.44)).toBe('9.4s');
    expect(duration(75)).toBe('1m 15s');
    expect(duration(3725)).toBe('1h 02m');
  });
});
