import { describe, expect, it } from 'vitest';
import { selectRows } from '../src/ui/viewport';

const rows = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}${i}`);

describe('selectRows', () => {
  it('mounts only the newest rows needed, counting the rest', () => {
    const r = selectRows(
      [
        { item: 'a', rows: rows(50, 'a') },
        { item: 'b', rows: rows(10, 'b') },
      ],
      15,
    );
    expect(r.total).toBe(60);
    expect(r.mounted).toBe(15);
    expect(r.parts).toEqual([{ kind: 'rows', text: [...rows(50, 'a').slice(45), ...rows(10, 'b')].join('\n') }]);
  });
  it('keeps unrendered items in reach as components, between runs of rows', () => {
    const r = selectRows([{ item: 'a', rows: rows(3, 'a') }, { item: 'new' }, { item: 'c', rows: rows(2, 'c') }], 10);
    expect(r.parts).toEqual([
      { kind: 'rows', text: 'a0\na1\na2' },
      { kind: 'item', item: 'new' },
      { kind: 'rows', text: 'c0\nc1' },
    ]);
    expect(r.total).toBe(5);
  });
  it('skips unrendered items above a full view', () => {
    const r = selectRows([{ item: 'old' }, { item: 'b', rows: rows(20, 'b') }], 10);
    expect(r.parts).toEqual([{ kind: 'rows', text: rows(20, 'b').slice(10).join('\n') }]);
    expect(r.mounted).toBe(10);
  });
});
