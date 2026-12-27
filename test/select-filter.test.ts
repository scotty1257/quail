import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Select, type SelectItem } from '../src/ui/components';
import { wait } from './fullscreen-app';

it('ctrl+u empties a list’s filter, so all its rows are back', async () => {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(stdout, { columns: 80, rows: 30 });
  let frame = '';
  stdout.on('data', (chunk) => {
    frame = String(chunk);
  });
  const items = ['apple', 'pear'].map((label) => ({ label, value: label }));
  const list = createElement(Select<string>, { title: 'Fruit', items, onSelect: vi.fn(), onCancel: vi.fn() });
  const app = render(list, { stdin, stdout, debug: true, patchConsole: false });
  try {
    await vi.waitFor(() => expect(frame).toContain('apple'));
    stdin.push('pea');
    await vi.waitFor(() => expect(frame).not.toContain('apple'));
    stdin.push('\x15');
    await vi.waitFor(() => expect(frame).toContain('apple'));
    expect(frame).toContain('pear');
  } finally {
    app.unmount();
  }
});

describe('a list whose search gives its rows headings', () => {
  const found: SelectItem<string>[] = [
    ...Array.from({ length: 6 }, (_, i) => ({ label: `Trip ${i}`, value: `t${i}`, heading: 'Conversations' })),
    ...Array.from({ length: 9 }, (_, i) => ({ label: `Act ${i}`, value: `a${i}`, heading: 'Actions' })),
  ];
  const items = found.slice(6).map(({ heading: _, ...item }) => item);

  /** The list on a screen that has `rows` lines for it, once `tr` is typed; `lines` are its own, without the bar. */
  async function listOf(rows: number) {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    Object.assign(stdout, { columns: 40, rows: 50 });
    let frame = '';
    stdout.on('data', (chunk) => {
      frame = String(chunk);
    });
    const search = (all: SelectItem<string>[], typed: string) => (typed ? found : all);
    const list = createElement(Select<string>, {
      title: 'Find',
      items,
      search,
      width: 40,
      rows,
      onSelect: vi.fn(),
      onCancel: vi.fn(),
    });
    const app = render(list, { stdin, stdout, debug: true, patchConsole: false });
    const press = async (keys: string) => {
      stdin.push(keys);
      await wait(40);
    };
    const lines = () =>
      frame
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
        .split('\n')
        .map((l) => l.replace(/^\s*┃ ?/, '').trim());
    await vi.waitFor(() => expect(frame).toContain('Act 0'));
    expect(lines()).not.toContain('Actions');
    await press('tr');
    return { press, lines, stop: () => app.unmount() };
  }

  it('draws each over its rows, and counts none of the rows it brought in as the list’s', async () => {
    const list = await listOf(40);
    try {
      const drawn = list.lines().filter(Boolean);
      expect(drawn.slice(0, 5)).toEqual(['Find', 'filter: tr', 'Conversations', '❯ Trip 0', 'Trip 1']);
      expect(drawn[drawn.indexOf('Actions') - 1]).toBe('Trip 5');
      expect(drawn[drawn.indexOf('Actions') + 1]).toBe('Act 0');
    } finally {
      list.stop();
    }
  });

  it.each([20, 12, 10, 7, 5])(
    'keeps to the %i lines there are, with the marked row and its heading on screen',
    async (rows) => {
      const list = await listOf(rows);
      try {
        for (let i = 0; i < found.length; i++) {
          const drawn = list.lines().filter((line, at, all) => line || at < all.length - 1);
          expect(drawn.length, `row ${i}`).toBeLessThanOrEqual(rows);
          const marked = drawn.findIndex((line) => line.startsWith('❯'));
          expect(drawn[marked], `row ${i}`).toBe(`❯ ${found[i].label}`);
          const headings = drawn.filter((line) => line === 'Conversations' || line === 'Actions');
          if (rows >= 10) expect(headings, `row ${i}`).toContain(found[i].heading);
          await list.press('\x1b[B');
        }
      } finally {
        list.stop();
      }
    },
  );
});
