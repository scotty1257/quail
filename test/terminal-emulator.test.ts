import { describe, expect, it } from 'vitest';
import { clearSequence, joinRows, selectedText } from '../web/src/terminal/lines';
import { inTerminal } from './terminal-harness';

describe('joinRows', () => {
  it('glues soft-wrapped rows into one line, keeps real line breaks and drops trailing spaces', () => {
    const rows = [
      { text: 'https://example.com/aaaa', continues: true },
      { text: 'bbbb/end   ', continues: false },
      { text: 'next   ', continues: false },
      { text: '', continues: false },
    ];
    expect(joinRows(rows)).toEqual([
      { text: 'https://example.com/aaaabbbb/end', start: 0 },
      { text: 'next', start: 2 },
      { text: '', start: 3 },
    ]);
  });

  it('keeps a space that falls at the wrap', () => {
    const rows = [
      { text: 'one two ', continues: true },
      { text: 'three', continues: false },
    ];
    expect(joinRows(rows).map((l) => l.text)).toEqual(['one two three']);
  });
});

describe('selectedText', () => {
  const grid = ['abcdef', 'ghijkl', 'mnop  ', 'qrstuv'];
  const wrapped = new Set([0, 2]); // rows that run on into the next
  const rows = {
    cells: (y: number, from = 0, to = 6) => grid[y].slice(from, to),
    continues: (y: number) => wrapped.has(y),
  };

  it('is one line across a soft wrap and several across real line breaks', () => {
    expect(selectedText({ col: 3, row: 0 }, { col: 2, row: 3 }, rows)).toBe('defghijkl\nmnop  qrs');
  });

  it('does not join past the end of the selection', () => {
    expect(selectedText({ col: 0, row: 2 }, { col: 3, row: 2 }, rows)).toBe('mnop');
  });
});

describe('clearSequence', () => {
  it('scrolls the rows above the line off, erases the scrollback and what is below, and puts the cursor back', () => {
    const seq = clearSequence({ rows: 24, lineStart: 10, lineEnd: 11, cursor: { row: 11, col: 7 } });
    expect(seq).toBe('\x1b[10S\x1b[3J\x1b[3;1H\x1b[J\x1b[2;8H');
  });

  it('does not scroll when the line is already at the top', () => {
    expect(clearSequence({ rows: 24, lineStart: 0, lineEnd: 0, cursor: { row: 0, col: 2 } })).toBe(
      '\x1b[3J\x1b[2;1H\x1b[J\x1b[1;3H',
    );
  });
});

/* These run the real emulator and the real ghostty WASM in a hidden Electron window (test/terminal-harness.ts). */
describe.runIf(process.platform === 'darwin')('the built-in terminal emulator', () => {
  it('⌘K clears the scrollback and leaves the line being typed at the top', async () => {
    const after = await inTerminal(`
      for (let i = 0; i < 100; i++) emu.write('secret ' + i + '\\r\\n');
      emu.write('$ half-typed');
      await wait();
      emu.clear();
      await wait();
      emu.write(' more');
      await wait();
      return emu.text();
    `);
    expect(after.scrollback).toEqual([]);
    expect(after.screen.filter(Boolean)).toEqual(['$ half-typed more']);
    expect(after.screen[0]).toBe('$ half-typed more');
  }, 60_000);

  it('⌘K leaves a full-screen program alone', async () => {
    const after = await inTerminal(`
      emu.write('shell line\\r\\n\\x1b[?1049h\\x1b[Hvim screen');
      await wait();
      emu.clear();
      await wait();
      return emu.text();
    `);
    expect(after.screen[0]).toBe('vim screen');
  }, 60_000);

  it('gives a line wider than the pane back whole, on the screen and in the scrollback', async () => {
    const got = await inTerminal(`
      const line = 'https://example.com/' + 'a'.repeat(size.cols + 20) + '/end';
      emu.write(line + '\\r\\n');
      await wait();
      const onScreen = emu.text().screen.filter(Boolean);
      for (let i = 0; i < 100; i++) emu.write('filler ' + i + '\\r\\n');
      await wait();
      return { line, onScreen, scrolled: emu.text().scrollback.filter((l) => l.startsWith('https')) };
    `);
    expect(got.onScreen).toEqual([got.line]);
    expect(got.scrolled).toEqual([got.line]);
  }, 60_000);

  it('keeps a space at the wrap and a line that fills the width exactly apart from the next', async () => {
    const got = await inTerminal(`
      const words = 'x'.repeat(size.cols - 1) + ' tail';
      emu.write(words + '\\r\\n' + 'y'.repeat(size.cols) + '\\r\\nnext\\r\\n');
      await wait();
      return { words, lines: emu.text().screen.filter(Boolean), cols: size.cols };
    `);
    expect(got.lines).toEqual([got.words, 'y'.repeat(got.cols), 'next']);
  }, 60_000);
});
