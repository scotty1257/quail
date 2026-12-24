import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Session } from '../src/agent/session';
import { answerWidth } from '../src/ui/components';
import { Header } from '../src/ui/header';
import { useItemRenderer } from '../src/ui/items';
import { renderMarkdown } from '../src/ui/markdown';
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
  const render = useItemRenderer({ session, version: '0', columns, width: answerWidth(columns), expanded: false });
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

  it('leaves no blank rows inside or below an answer, however wide its rows are', () => {
    for (const wide of [34, 35, 36, 37, 38]) {
      const rendered = Array.from({ length: 6 }, (_, i) => `${i}`.padEnd(wide, 'x')).join('\n');
      const lines = drawn({ kind: 'md', id: 3, rendered, first: true }, 40);
      expect(lines.at(-1)?.trim(), `${wide}`).toBe('');
      expect(lines.slice(0, -1).filter((l) => !l.trim()).length, `${wide}`).toBe(0);
    }
  });

  // A table's rows are as wide as the answer may be: in a width that is one too many each loses its right border.
  it('draws a table with both its borders in a narrow terminal', () => {
    const cell = 'words that go on for longer than the cell is wide';
    const table = `| Bird | Notes |\n| --- | --- |\n| quail | ${cell} |\n| wren | ${cell} |`;
    for (const columns of [36, 40, 43, 44, 45, 60]) {
      const rendered = renderMarkdown(table, answerWidth(columns));
      const rows = drawn({ kind: 'md', id: 4, rendered, first: true }, columns).filter((l) => l.trim());
      expect(rows.length, `${columns}`).toBeGreaterThan(5);
      for (const row of rows) expect(row, `${columns}`).toMatch(/^ [◆ ] [│╭├╰┌└].*[│╮┤╯┐┘]\s*$/);
    }
  });
});
