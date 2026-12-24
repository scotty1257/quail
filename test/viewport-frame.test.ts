import { stripVTControlCharacters } from 'node:util';
import { Box, renderToString, Text } from 'ink';
import { createElement as h, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { ViewportFrame } from '../src/ui/scroll';
import { TurnView } from '../src/ui/turn';

/** A 10-row screen: the frame, then a one-row input pinned under it, as in fullscreen. */
function screen(content: ReactNode, scroll = 0) {
  const out = renderToString(
    h(Box, { flexDirection: 'column', height: 10 }, h(ViewportFrame, { scroll }, content), h(Text, null, 'INPUT')),
    { columns: 40 },
  );
  return stripVTControlCharacters(out)
    .split('\n')
    .map((l) => l.trimEnd());
}

const texts = (lines: string[]) => lines.map((l) => h(Text, { key: l }, l));

describe('the fullscreen transcript frame', () => {
  it('starts a short conversation at the top of the screen, banner first', () => {
    const rows = screen(texts(['BANNER', 'hello']));
    expect(rows[0]).toBe('BANNER');
    expect(rows[1]).toBe('hello');
    expect(rows.at(-1)).toBe('INPUT');
  });

  it('scrolls a tall conversation exactly as before: bottom-anchored, lifted by scroll', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    // renderToString draws overflow past the frame, so the rows are compared against the old frame's output.
    expect(screen(texts(lines))[0]).toBe('line 20');
    expect(screen(texts(lines), 5)[0]).toBe('line 15');
  });

  it('shows the same rows of a streaming reply when only those near the view are drawn', () => {
    const reply = (scroll: number, rows: number) =>
      h(TurnView, {
        liveText: Array.from({ length: 60 }, (_, i) => `- item ${i}`).join('\n'),
        liveThinking: '',
        runningTool: { name: 'grep', label: 'x', risk: 'safe', since: Date.now() },
        phase: 'streaming',
        frame: 0,
        width: 38,
        expanded: false,
        first: true,
        view: { rows, scroll },
      });
    for (let scroll = 0; scroll <= 52; scroll++) {
      const shown = screen(reply(scroll, 10), scroll).slice(0, 9);
      expect(shown, `scrolled up ${scroll}`).toEqual(screen(reply(scroll, 1_000), scroll).slice(0, 9));
      expect(shown.join('\n')).toContain('item');
    }
  });
});
