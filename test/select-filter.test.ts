import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { Select } from '../src/ui/components';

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
