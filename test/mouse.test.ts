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

import { mouseFilter } from '../src/ui/mouse';

describe('mouseFilter', () => {
  it('finishes a report split across reads', () => {
    const f = mouseFilter();
    expect(f('ab\x1b[<64;1')).toEqual({ rest: 'ab', delta: 0, holding: true });
    expect(f('0;')).toEqual({ rest: '', delta: 0, holding: true }); // still incomplete: keep holding
    expect(f('5Mcd')).toEqual({ rest: 'cd', delta: 3, holding: false });
  });
  it('never holds a lone esc', () => {
    expect(mouseFilter()('\x1b')).toEqual({ rest: '\x1b', delta: 0, holding: false });
  });
});
