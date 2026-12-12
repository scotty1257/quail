import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { Header } from '../src/ui/header';
import { useItemRenderer } from '../src/ui/items';
import type { Item } from '../src/ui/transcript';

const session = {
  mode: 'code',
  model: 'local/ornith-35b-gguf',
  cwd: '/tmp/p',
  title: 'inset',
  settings: {},
} as unknown as Session;

/** Draws one transcript item the way the app does. */
function One({ item, columns }: { item: Item; columns: number }) {
  const render = useItemRenderer({ session, version: '0', columns, width: columns - 4, expanded: false });
  return render(item);
}

/** One transcript item at `columns` wide, as plain lines. */
const drawn = (item: Item, columns: number) =>
  stripVTControlCharacters(renderToString(createElement(One, { item, columns }), { columns })).split('\n');

describe('transcript inset', () => {
  it('starts one column in and stops two columns short, like the header text', () => {
    const lines = drawn({ kind: 'user', id: 1, text: 'hello there' }, 40).filter((l) => l.trim());
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l.startsWith(' ┃')).toBe(true);
      expect(l.length).toBeLessThanOrEqual(38);
    }
    const header = stripVTControlCharacters(
      renderToString(createElement(Header, { session, columns: 40 }), { columns: 40 }),
    );
    expect(header.startsWith('  quail')).toBe(true);
  });

  it('moves notices in by one column', () => {
    const lines = drawn({ kind: 'notice', id: 2, text: 'Saved', tone: 'ok' }, 40).filter((l) => l.trim());
    expect(lines[0].startsWith(' ✓')).toBe(true);
  });
});
