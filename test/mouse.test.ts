import { describe, expect, it } from 'vitest';
import { mouseFilter, takeMouse } from '../src/ui/mouse';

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

describe('mouseFilter', () => {
  it('finishes a report split across reads', () => {
    const f = mouseFilter();
    expect(f('ab\x1b[<64;1')).toEqual({ rest: 'ab', delta: 0 });
    expect(f('0;')).toEqual({ rest: '', delta: 0 }); // still incomplete: keep holding
    expect(f('5Mcd')).toEqual({ rest: 'cd', delta: 3 });
  });
  it('never holds a lone esc', () => {
    expect(mouseFilter()('\x1b')).toEqual({ rest: '\x1b', delta: 0 });
  });

  // What is taken out of the middle of a pasted text would join what stands before it to what comes after.
  it('leaves a paste as it is, wherever a read ends, and takes the reports round it', () => {
    const tick = '\x1b[<64;1;1M';
    const paste = `\x1b[200~one\x1b[20${tick}1~\rtwo\x1b[<6\x1b[201~`;
    for (let size = 1; size <= paste.length; size++) {
      const filter = mouseFilter();
      let rest = '';
      for (let at = 0; at < paste.length; at += size) rest += filter(paste.slice(at, at + size)).rest;
      expect(rest, `${size} at a time`).toBe(paste);
      expect(filter(`a${tick}b`)).toEqual({ rest: 'ab', delta: 3 });
    }
    const around = mouseFilter()(`a${tick}${paste}${tick}${paste}b${tick}`);
    expect(around).toEqual({ rest: `a${paste}${paste}b`, delta: 9 });
  });
});
