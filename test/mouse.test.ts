import { describe, expect, it } from 'vitest';
import { takeMouse } from '../src/ui/mouse';

describe('takeMouse', () => {
  it('turns wheel reports into scroll deltas and strips them', () => {
    expect(takeMouse('\x1b[<64;10;5M\x1b[<64;10;5M')).toEqual({ rest: '', delta: 6 });
    expect(takeMouse('\x1b[<65;1;1M')).toEqual({ rest: '', delta: -3 });
  });
  it('counts modified wheel ticks and drops clicks', () => {
    expect(takeMouse('\x1b[<68;1;1M').delta).toBe(3); // shift+wheel up
    expect(takeMouse('\x1b[<0;3;4M\x1b[<0;3;4m')).toEqual({ rest: '', delta: 0 });
  });
  it('leaves typed text around it alone', () => {
    expect(takeMouse('ab\x1b[<65;2;2Mc\x1b[A')).toEqual({ rest: 'abc\x1b[A', delta: -3 });
  });
});
