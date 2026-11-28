import { describe, expect, it, vi } from 'vitest';
import { itemsToRender, selectRows, type ViewItem } from '../src/ui/viewport';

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

describe('itemsToRender', () => {
  // A resize: every item lost its rows, but each remembers its height at the old width.
  const resized = (n: number, height: number): ViewItem<number>[] =>
    Array.from({ length: n }, (_, i) => ({ item: i, estimate: height }));

  it('renders only the items within reach after a resize, not the whole transcript', () => {
    const render = vi.fn((i: number) => rows(10, `i${i}-`));
    for (const i of itemsToRender(resized(500, 10), 45)) render(i);
    expect(render).toHaveBeenCalledTimes(5);
    expect(render.mock.calls.map(([i]) => i)).toEqual([495, 496, 497, 498, 499]);
  });

  it('shows the same rows as rendering everything, once the items in reach are rendered', () => {
    const full = (i: number) => rows(3 + (i % 7), `i${i}-`);
    const everything = Array.from({ length: 300 }, (_, i) => ({ item: i, rows: full(i) }));
    const lazy: ViewItem<number>[] = resized(300, 4);
    for (const i of itemsToRender(lazy, 60)) lazy[i] = { item: i, rows: full(i) };
    const need = 40;
    expect(selectRows(lazy, need).parts).toEqual(selectRows(everything, need).parts);
    expect(selectRows(lazy, need).mounted).toBe(need);
  });

  it('mounts brand-new items (no estimate yet) while the view still has room', () => {
    const items: ViewItem<string>[] = [{ item: 'old', rows: rows(50, 'o') }, { item: 'new' }];
    expect(itemsToRender(items, 10)).toEqual(['new']);
  });
});
