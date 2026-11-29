import { stripVTControlCharacters } from 'node:util';
import { Box, renderToString, Text } from 'ink';
import { createElement as h } from 'react';
import { describe, expect, it } from 'vitest';
import { ViewportFrame } from '../src/ui/scroll';

/** A 10-row screen: the frame, then a one-row input pinned under it, as in fullscreen. */
function screen(lines: string[], scroll = 0) {
  const out = renderToString(
    h(
      Box,
      { flexDirection: 'column', height: 10 },
      h(ViewportFrame, { scroll }, ...lines.map((l) => h(Text, { key: l }, l))),
      h(Text, null, 'INPUT'),
    ),
    { columns: 40 },
  );
  return stripVTControlCharacters(out)
    .split('\n')
    .map((l) => l.trimEnd());
}

describe('the fullscreen transcript frame', () => {
  it('starts a short conversation at the top of the screen, banner first', () => {
    const rows = screen(['BANNER', 'hello']);
    expect(rows[0]).toBe('BANNER');
    expect(rows[1]).toBe('hello');
    expect(rows.at(-1)).toBe('INPUT');
  });

  it('scrolls a tall conversation exactly as before: bottom-anchored, lifted by scroll', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    // renderToString draws overflow past the frame, so the rows are compared against the old frame's output.
    expect(screen(lines)[0]).toBe('line 20');
    expect(screen(lines, 5)[0]).toBe('line 15');
  });
});
