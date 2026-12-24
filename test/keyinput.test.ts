import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render, Text } from 'ink';
import { createElement, useEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useKeyInput } from '../src/ui/keyinput';

/** Two boxes that take turns with the keys: `prompt` until a timer opens `panel` over it, as a slash command does. */
function Boxes({ got }: { got: string[] }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setOpen(true), 20);
    return () => clearTimeout(timer);
  }, []);
  useKeyInput((input) => got.push(`prompt ${input}`), { isActive: !open });
  return createElement(Text, null, open ? createElement(Panel, { got }) : 'prompt');
}

function Panel({ got }: { got: string[] }) {
  useKeyInput((input) => got.push(`panel ${input}`));
  return 'panel';
}

/** Renders Boxes and types the first letter of each frame in the write that shows it; returns who got which key. */
function pressAsEachShows(): { got: string[]; stop: () => void } {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  const got: string[] = [];
  const pressed = new Set<string>();
  const write = stdout.write.bind(stdout);
  stdout.write = ((chunk: string) => {
    for (const [shown, key] of [
      ['prompt', '1'],
      ['panel', '2'],
    ])
      if (String(chunk).includes(shown) && !pressed.has(shown)) {
        pressed.add(shown);
        stdin.push(key);
      }
    return write(chunk);
  }) as typeof stdout.write;
  const ink = render(createElement(Boxes, { got }), { stdin, stdout, debug: true, patchConsole: false });
  return { got, stop: () => ink.unmount() };
}

describe('useKeyInput', () => {
  it('gives a key pressed as a box shows to that box, and to no other', async () => {
    const { got, stop } = pressAsEachShows();
    try {
      await vi.waitFor(() => expect(got).toHaveLength(2), 10_000);
      expect(got).toEqual(['prompt 1', 'panel 2']);
    } finally {
      stop();
    }
  }, 15_000);

  it("is what every part of the terminal app uses, not Ink's own hook", () => {
    const ui = join(__dirname, '..', 'src', 'ui');
    const direct = readdirSync(ui, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f) && f !== 'keyinput.ts')
      .filter((f) => /import \{[^}]*\buseInput\b[^}]*\} from 'ink'/.test(readFileSync(join(ui, f), 'utf8')));
    expect(direct).toEqual([]);
  });
});
