import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { colourLevel, dropColours, withoutColours } from '../src/nocolor';
import { Select } from '../src/ui/components';
import { TextInput } from '../src/ui/input';
import { bannerRows } from '../src/ui/quail';

const level = chalk.level;
beforeAll(() => {
  chalk.level = 3;
});
afterAll(() => {
  chalk.level = level;
});

/** A stream standing in for the terminal, and everything written to it. */
function screen() {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(stream, { columns: 80, rows: 30 });
  let text = '';
  stream.on('data', (chunk) => {
    text += String(chunk);
  });
  return { stream, text: () => text };
}

describe('withoutColours', () => {
  it.each([
    ['named', '\x1b[31mred\x1b[39m \x1b[104mblue\x1b[49m', 'red blue'],
    ['256 colours', '\x1b[38;5;208morange\x1b[0m', 'orange\x1b[0m'],
    ['24-bit', '\x1b[38;2;1;2;3m\x1b[48;2;4;5;6mx', 'x'],
    ['with colons', '\x1b[38:2::1:2:3m\x1b[58:5:9mx\x1b[59m', 'x'],
    ['beside a style', '\x1b[1;38;2;1;31;7;7;33mx', '\x1b[1;7mx'],
  ])('takes out colours: %s', (_name, text, plain) => {
    expect(withoutColours(text)).toBe(plain);
  });

  it('keeps bold, dim, underline, inverse, resets, links and every other code', () => {
    const text =
      '\x1b[1mb\x1b[22m\x1b[2md\x1b[4mu\x1b[7mi\x1b[27m\x1b[0m\x1b[m\x1b[2K\x1b[?25l\x1b]8;;http://a\x07l\x1b]8;;\x07';
    expect(withoutColours(text)).toBe(text);
  });
});

describe('dropColours', () => {
  it('leaves the output alone without NO_COLOR, with an empty one, and when FORCE_COLOR asks for colour', () => {
    for (const env of [{}, { NO_COLOR: '' }, { NO_COLOR: '1', FORCE_COLOR: '1' }]) {
      const { stream, text } = screen();
      dropColours([stream], env);
      stream.write(chalk.red('red'));
      expect(text()).toBe('\x1b[31mred\x1b[39m');
      expect(colourLevel()).toBe(3);
    }
  });

  it('passes on what else write was given', () => {
    const { stream } = screen();
    dropColours([stream], { NO_COLOR: '1' });
    const written = vi.fn();
    stream.write(Buffer.from('raw'));
    stream.write('x', 'utf8', written);
    return vi.waitFor(() => expect(written).toHaveBeenCalled());
  });

  it('draws the prompt’s cursor and the selected row, with no colour code', async () => {
    const { stream, text } = screen();
    dropColours([stream], { NO_COLOR: '1' });
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const items = ['apple', 'pear'].map((label) => ({ label, value: label }));
    const options = { stdin, stdout: stream, debug: true, patchConsole: false };
    const prompt = render(
      createElement(TextInput, { active: true, onSubmit: vi.fn(), placeholder: 'Message' }),
      options,
    );
    await vi.waitFor(() => expect(text()).toContain('\x1b[7mM\x1b[27message'));
    prompt.unmount();
    const list = screen();
    dropColours([list.stream], { NO_COLOR: '1' });
    const select = createElement(Select<string>, { title: 'Fruit', items, onSelect: vi.fn(), onCancel: vi.fn() });
    const shown = render(select, { ...options, stdout: list.stream });
    await vi.waitFor(() => expect(stripVTControlCharacters(list.text())).toMatch(/❯ 1\S* apple/));
    shown.unmount();
    for (const drawn of [text(), list.text()]) expect(withoutColours(drawn)).toBe(drawn);
  });

  it('draws the banner as it is on a terminal without colour, with the art still whole', () => {
    dropColours([], { NO_COLOR: '1' });
    expect(colourLevel()).toBe(0);
    const card = bannerRows({ mode: 'code', model: 'm', cwd: '~/p', version: '1.0.0', width: 100 });
    const rows = card.map((row) => stripVTControlCharacters(row));
    // The egg is left out, and a cell the art fills on both halves is a block, not a gap only a background showed.
    expect(rows.join('\n')).toContain('█');
    expect(rows.every((row) => !/[▀▄█]/.test(row.slice(70)))).toBe(true);
  });
});
