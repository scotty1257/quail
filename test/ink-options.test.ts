import { PassThrough } from 'node:stream';
import { createElement as h } from 'react';
import { describe, expect, it, vi } from 'vitest';

// Ink draws only the last frame when the CI variable is set (GitHub Actions sets it), and reads it on import.
vi.stubEnv('CI', 'false');
vi.stubEnv('CONTINUOUS_INTEGRATION', 'false');
const { Box, render, Text } = await import('ink');
const { inkOptions } = await import('../src/ui/inkoptions');

/** A TTY-like stream that keeps each write. */
function tty() {
  const s = new PassThrough() as unknown as NodeJS.WriteStream & { writes: string[] };
  s.writes = [];
  s.isTTY = true;
  s.columns = 80;
  s.rows = 24;
  const w = s.write.bind(s);
  s.write = ((c: string) => {
    s.writes.push(String(c));
    return w(c);
  }) as typeof s.write;
  return s;
}

const ERASE_LINE = '\x1b[2K';
const Screen = ({ tick }: { tick: number }) =>
  h(
    Box,
    { flexDirection: 'column' },
    ...Array.from({ length: 15 }, (_, i) => h(Text, { key: i }, `a line of the conversation number ${i}`)),
    h(Text, { key: 's' }, `spinner ${'|/-\\'[tick % 4]}`),
  );

describe('how quail draws frames', () => {
  it('rewrites only the rows that changed, so streaming and the spinner do not repaint the screen', async () => {
    const stdout = tty();
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    const app = render(h(Screen, { tick: 0 }), { ...inkOptions(false, false), stdout, stdin, patchConsole: false });
    await new Promise((r) => setTimeout(r, 60));
    const before = stdout.writes.length;
    app.rerender(h(Screen, { tick: 1 }));
    await new Promise((r) => setTimeout(r, 60));
    const frame = stdout.writes.slice(before).join('');
    app.unmount();
    expect(frame).toContain('/');
    expect(frame).not.toContain(ERASE_LINE);
    expect(frame).not.toContain('a line of the conversation');
  });
});
