import { describe, expect, it } from 'vitest';
import { scrollMove } from '../src/ui/viewport';

describe('scrollMove', () => {
  it('jumps to the top or bottom', () => {
    expect(scrollMove({ pageUp: true, shift: true }, 20)).toEqual({ to: 'top' });
    expect(scrollMove({ home: true, ctrl: true }, 20)).toEqual({ to: 'top' });
    expect(scrollMove({ pageDown: true, shift: true }, 20)).toEqual({ to: 'bottom' });
    expect(scrollMove({ end: true, ctrl: true }, 20)).toEqual({ to: 'bottom' });
  });
  it('moves a page with PgUp/PgDn', () => {
    expect(scrollMove({ pageUp: true }, 20)).toEqual({ by: 20 });
    expect(scrollMove({ pageDown: true }, 20)).toEqual({ by: -20 });
  });
  it('moves three rows with shift or option and an arrow', () => {
    expect(scrollMove({ shift: true, upArrow: true }, 20)).toEqual({ by: 3 });
    expect(scrollMove({ meta: true, upArrow: true }, 20)).toEqual({ by: 3 });
    expect(scrollMove({ meta: true, downArrow: true }, 20)).toEqual({ by: -3 });
  });
  it('leaves other keys to the input', () => {
    expect(scrollMove({ upArrow: true }, 20)).toBeUndefined();
    expect(scrollMove({ home: true }, 20)).toBeUndefined();
    expect(scrollMove({}, 20)).toBeUndefined();
  });
});
