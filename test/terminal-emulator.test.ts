import { describe, expect, it } from 'vitest';
import { colorSlots, themed } from '../web/src/terminal/colors';
import { piecesOf } from '../web/src/terminal/history';
import { arrowKeys, encodeKey, pastedText, wheelRows } from '../web/src/terminal/input';
import { cellText, clearSequence, joinRows, selectedText } from '../web/src/terminal/lines';
import { linkAt } from '../web/src/terminal/links';
import { cellAt, inOrder, spanInView, wordAround } from '../web/src/terminal/selection';
import { terminalColors } from '../web/src/terminal/theme';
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

describe('cellText', () => {
  const cell = (codepoint: number, width = 1, grapheme_len = 0) => ({ codepoint, width, grapheme_len });

  it('is a space where nothing was written, and nothing for the second half of a wide character', () => {
    expect(cellText(cell(0x65e5, 2), () => '?')).toBe('日');
    expect(cellText(cell(0, 0), () => '?')).toBe('');
    expect(cellText(cell(0), () => '?')).toBe(' ');
  });

  it('is the whole of a character of several code points', () => {
    expect(cellText(cell(0x65, 1, 1), () => 'e\u0301')).toBe('e\u0301');
  });
});

describe('the selection', () => {
  it('reads in order whichever way it was dragged', () => {
    const a = { col: 5, row: 2 };
    const b = { col: 1, row: 3 };
    expect(inOrder(b, a)).toEqual({ start: a, end: b });
    expect(inOrder({ col: 4, row: 2 }, { col: 1, row: 2 })).toEqual({
      start: { col: 1, row: 2 },
      end: { col: 4, row: 2 },
    });
  });

  it('finds the cell under the pointer, held inside the grid', () => {
    const grid = { cols: 80, rows: 24, cellWidth: 8, cellHeight: 15, top: 100 };
    expect(cellAt({ x: 17, y: 31 }, grid)).toEqual({ col: 2, row: 102 });
    expect(cellAt({ x: -4, y: 9999 }, grid)).toEqual({ col: 0, row: 123 });
  });

  it('is drawn where it meets the rows in view', () => {
    const view = { top: 10, rows: 5, cols: 80 };
    const span = (startRow: number, endRow: number) => ({
      start: { col: 3, row: startRow },
      end: { col: 7, row: endRow },
    });
    expect(spanInView(span(11, 12), view)).toEqual({ startCol: 3, startRow: 1, endCol: 7, endRow: 2 });
    expect(spanInView(span(2, 40), view)).toEqual({ startCol: 0, startRow: 0, endCol: 79, endRow: 4 });
    expect(spanInView(span(2, 9), view)).toBeUndefined();
    expect(spanInView(span(15, 16), view)).toBeUndefined();
  });

  it('takes the word around a cell, in any script, and nothing on a space', () => {
    const cells = [...'one two-three /é_x'];
    expect(wordAround(cells, 5)).toEqual({ from: 4, to: 12 });
    expect(wordAround(cells, 16)).toEqual({ from: 15, to: 17 });
    expect(wordAround(cells, 3)).toBeUndefined();
    expect(wordAround(cells, 14)).toBeUndefined();
  });
});

describe('pastedText', () => {
  it('leaves tabs and any script as they are', () => {
    expect(pastedText('\techo "é 日本 👩‍👩‍👧"')).toBe('\techo "é 日本 👩‍👩‍👧"');
  });

  it('takes out the code that ends a paste, however it is put together', () => {
    expect(pastedText('safe\x1b[201~rm -rf x\n')).toBe('saferm -rf x\r');
    expect(pastedText('a\x1b[20\x1b[201~1~b')).not.toContain('\x1b');
    expect(pastedText('a\x9b201~b')).not.toContain('\x9b');
  });

  it('takes out the control characters a key would send', () => {
    expect(pastedText('a\x00\x03\x04\x08\x15\x1b\x7f\x85b')).toBe('ab');
  });

  it('makes every line break the one Return types, which is what a program takes for a new line', () => {
    expect(pastedText('a\nb\r\nc\rd\n')).toBe('a\rb\rc\rd\r');
  });
});

/* These run the real emulator and the real ghostty WASM in a hidden Electron window (test/terminal-harness.ts). */
describe('piecesOf', () => {
  it('cuts output so that each piece moves the screen by one row at most, and loses none of it', () => {
    // Where the first piece starts in its row isn't known, so it may wrap before its line feed.
    expect([...piecesOf('a\r\nbc\r\n', 4)]).toEqual(['a\r', '\n', 'bc\r\n']);
    // So may a row with a tab or a code in it, which can move the cursor further than a cell.
    expect([...piecesOf('\n\r\n\tab\r\n', 9)]).toEqual(['\n', '\r', '\n', '\tab\r', '\n']);
    expect([...piecesOf('abcdefghij', 4)]).toEqual(['abcd', 'efgh', 'ij']);
    expect([...piecesOf('👍👍', 3)]).toEqual(['👍', '👍']);
    const mixed = '\x1b[32mok\x1b[0m 日本\r\n\n\r\x0bplain\r\n';
    expect([...piecesOf(mixed, 7)].join('')).toBe(mixed);
  });
});

describe('encodeKey', () => {
  const NONE = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
  const key = (name: string, mods: Partial<typeof NONE> = {}, code = '') =>
    encodeKey({ key: name, code, ...NONE, ...mods });

  it('sends the control character for Control with a letter or a bracket, Escape, Tab and Return among them', () => {
    expect(['c', 'd', 'z', 'r', 'v', 'C'].map((k) => key(k, { ctrlKey: true }))).toEqual([
      '\x03',
      '\x04',
      '\x1a',
      '\x12',
      '\x16',
      '\x03',
    ]);
    expect(['[', 'i', 'm', '\\', ']', '^', '_', '-', '/', ' ', '@'].map((k) => key(k, { ctrlKey: true }))).toEqual([
      '\x1b',
      '\t',
      '\r',
      '\x1c',
      '\x1d',
      '\x1e',
      '\x1f',
      '\x1f',
      '\x1f',
      '\0',
      '\0',
    ]);
    // A key Control changes nothing about types itself, not an escape code the shell prints.
    expect([',', ';', '='].map((k) => key(k, { ctrlKey: true }))).toEqual([',', ';', '=']);
    expect(['Enter', 'Escape', 'Tab'].map((k) => key(k, { ctrlKey: true }))).toEqual(['\r', '\x1b', '\t']);
  });

  it('goes by the key itself on a keyboard that types another alphabet', () => {
    expect(key('с', { ctrlKey: true }, 'KeyC')).toBe('\x03');
  });

  it('sends back-tab for Shift+Tab', () => {
    expect(key('Tab', { shiftKey: true })).toBe('\x1b[Z');
  });

  it('sends the character Option types, and moves by words with Option and an arrow', () => {
    expect(key('ø', { altKey: true }, 'KeyO')).toBe('ø');
    expect(key('Ø', { altKey: true, shiftKey: true }, 'KeyO')).toBe('Ø');
    expect(key('#', { altKey: true }, 'Digit3')).toBe('#');
    expect(key('ArrowLeft', { altKey: true })).toBe('\x1bb');
    expect(key('ArrowRight', { altKey: true })).toBe('\x1bf');
    // An accent waiting for its letter (⌥E) is the input method's.
    expect(key('Dead', { altKey: true }, 'KeyE')).toBeUndefined();
  });

  it('tells Shift and Option apart on the function keys, as Terminal.app does', () => {
    expect(['F5', 'F12', 'Delete'].map((k) => key(k, { shiftKey: true }))).toEqual([
      '\x1b[25~',
      '\x1b[34~',
      '\x1b[3;2~',
    ]);
    expect(['F1', 'F12'].map((k) => key(k, { altKey: true }))).toEqual(['\x1b[17~', '\x1b[31~']);
  });

  it('leaves the keys the library gets right to it', () => {
    for (const k of ['a', 'é', 'ArrowUp', 'Enter', 'Tab', 'Escape', 'Backspace', 'F5']) expect(key(k)).toBeUndefined();
    expect(key('A', { shiftKey: true })).toBeUndefined();
    expect(key('ArrowUp', { ctrlKey: true })).toBeUndefined();
    expect(key('c', { metaKey: true })).toBeUndefined();
  });
});

describe('linkAt', () => {
  const grid = ['see https://exam', 'ple.com/a?b=1#c.', 'https://x.io/abc', 'https://y.io/def'];
  const rows = {
    cells: (y: number) => [...(grid[y] ?? '')],
    continues: (y: number) => y === 0,
    guessed: () => false,
  };
  const whole = { url: 'https://example.com/a?b=1#c', start: { col: 4, row: 0 }, end: { col: 14, row: 1 } };

  it('finds a wrapped address whole from either of its rows, without the full stop after it', () => {
    expect(linkAt({ col: 6, row: 0 }, rows)).toEqual(whole);
    expect(linkAt({ col: 0, row: 1 }, rows)).toEqual(whole);
    expect(linkAt({ col: 15, row: 1 }, rows)).toBeUndefined();
    expect(linkAt({ col: 1, row: 0 }, rows)).toBeUndefined();
  });

  it('keeps two addresses on rows of their own apart, though each fills the width', () => {
    expect(linkAt({ col: 3, row: 2 }, rows)?.url).toBe('https://x.io/abc');
    expect(linkAt({ col: 3, row: 3 }, rows)?.url).toBe('https://y.io/def');
  });

  it('counts a wide character as the two cells it takes', () => {
    const wide = { ...rows, cells: () => ['日', '', ' ', ...'https://x.io/abc'], continues: () => false };
    expect(linkAt({ col: 3, row: 0 }, wide)).toMatchObject({ url: 'https://x.io/abc', start: { col: 3, row: 0 } });
  });

  it('takes web addresses only', () => {
    const only = (text: string) => ({ ...rows, cells: () => [...text], continues: () => false });
    expect(linkAt({ col: 0, row: 0 }, only('HTTP://a.example/b'))?.url).toBe('HTTP://a.example/b');
    for (const other of ['mailto:a@b.example', 'hotel:5551234567', 'ssh://host', 'example.com', 'https://'])
      expect(linkAt({ col: other.length - 1, row: 0 }, only(other))).toBeUndefined();
  });

  it('is nothing when the address may or may not go on in the next row', () => {
    const unsure = { ...rows, guessed: (y: number) => y === 0 };
    expect(linkAt({ col: 6, row: 0 }, unsure)).toBeUndefined();
    // What comes next can't be part of an address, so this one ends at the edge either way.
    const text = ['https://a.io/abc', '(see above) more'];
    const ended = {
      cells: (y: number) => [...(text[y] ?? '')],
      continues: (y: number) => y === 0,
      guessed: () => true,
    };
    expect(linkAt({ col: 6, row: 0 }, ended)?.url).toBe('https://a.io/abc');
  });
});

describe('the colours', () => {
  const cell = (fg: number, bg: number) => ({
    fg_r: fg >> 16,
    fg_g: (fg >> 8) & 255,
    fg_b: fg & 255,
    bg_r: bg >> 16,
    bg_g: (bg >> 8) & 255,
    bg_b: bg & 255,
  });

  it("follow the theme where a program used the terminal's own, and stay where it chose one", () => {
    const slots = colorSlots();
    const colours = { ...terminalColors('light'), foreground: '#101112', background: '#f0f1f2', red: '#aa0102' };
    const recolor = themed(colours);
    expect(recolor(cell(slots.fgColor, slots.bgColor))).toEqual(cell(0x101112, 0xf0f1f2));
    expect(recolor(cell(slots.palette[1], 0x123456))).toEqual(cell(0xaa0102, 0x123456));
  });

  it('gives each of the colours a slot of its own, none of them 0, which the library reads as unset', () => {
    const { fgColor, bgColor, palette } = colorSlots();
    const all = [fgColor, bgColor, ...palette];
    expect(new Set(all).size).toBe(18);
    expect(all.every((c) => c > 0 && c <= 0xffffff)).toBe(true);
  });
});

describe('the wheel in a full-screen program', () => {
  it('adds small steps up to whole rows, and starts over when the direction changes', () => {
    const rows = wheelRows();
    expect([6, 6, 6, 6, 6].map((dy) => rows(dy, 15))).toEqual([0, 0, 1, 0, 1]);
    expect(rows(100, 15)).toBe(6);
    // 10 px down are left over; they are not taken off the way up.
    expect(rows(-15, 15)).toBe(-1);
  });

  it("is so many presses of an arrow, in the program's own mode", () => {
    expect(arrowKeys(2, false)).toBe('\x1b[B\x1b[B');
    expect(arrowKeys(-1, false)).toBe('\x1b[A');
    expect(arrowKeys(1, true)).toBe('\x1bOB');
    expect(arrowKeys(-2, true)).toBe('\x1bOA\x1bOA');
  });
});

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

  it('leaves room for the scrollbar beside the last column, before and after there is scrollback', async () => {
    const got = await inTerminal(`
      const canvas = box.querySelector('canvas');
      const bar = () => box.querySelector('.terminal-scrollbar').getBoundingClientRect();
      const right = () => canvas.getBoundingClientRect().right;
      const before = { size, right: right(), bar: bar().left };
      // Red text in the last column of every row, and in the rows that scroll away.
      const line = ' '.repeat(size.cols - 1) + '\\x1b[41m \\x1b[0m';
      for (let i = 0; i < 100; i++) emu.write(line + '\\r\\n');
      emu.write(line);
      await wait();
      box.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true, cancelable: true }));
      await wait(); await wait();
      const scale = canvas.width / canvas.getBoundingClientRect().width;
      const cell = canvas.getBoundingClientRect().width / size.cols;
      const pixel = canvas.getContext('2d').getImageData((canvas.getBoundingClientRect().width - cell / 2) * scale, 60 * scale, 1, 1).data;
      const thumb = box.querySelector('.terminal-scrollbar > *').getBoundingClientRect();
      return { before, after: { size: emu.fit(), right: right(), bar: bar().left }, pixel: [...pixel], thumb: { h: thumb.height, right: thumb.right }, box: box.getBoundingClientRect().right };
    `);
    expect(got.before.right).toBeLessThanOrEqual(got.before.bar);
    expect(got.after).toEqual(got.before);
    // The last column still shows its own red, not the bar's background.
    expect(got.pixel[0]).toBeGreaterThan(got.pixel[2] + 60);
    expect(got.thumb.h).toBeGreaterThan(0);
    expect(got.thumb.right).toBeLessThanOrEqual(got.box);
  }, 60_000);

  it("scrolls by the bar, and a press on the last column is the text's, not the bar's", async () => {
    const got = await inTerminal(`
      for (let i = 0; i < 200; i++) emu.write('line ' + i + '\\r\\n');
      await wait();
      const bar = box.querySelector('.terminal-scrollbar');
      const thumbTop = () => bar.firstElementChild.getBoundingClientRect().top;
      const atEnd = thumbTop();
      click(size.cols - 1, 1);
      await wait();
      const afterText = thumbTop();
      const b = bar.getBoundingClientRect();
      bar.dispatchEvent(new PointerEvent('pointerdown', { clientX: b.left + 4, clientY: b.top + 5, button: 0, pointerId: 1, bubbles: true, cancelable: true }));
      bar.dispatchEvent(new PointerEvent('pointerup', { clientX: b.left + 4, clientY: b.top + 5, pointerId: 1, bubbles: true }));
      await wait();
      return { atEnd, afterText, afterBar: thumbTop() };
    `);
    expect(got.afterText).toBe(got.atEnd);
    expect(got.afterBar).toBeLessThan(got.atEnd - 100);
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

  it('keeps the columns a tab or a cursor move made, in what is copied and what is attached', async () => {
    const got = await inTerminal(`
      emu.write('NAME\\tSTATE\\tPORT\\r\\napi\\tup\\t3000\\r\\nalpha.txt\\x1b[20Gepsilon.txt\\r\\n');
      await wait();
      drag([0, 0], [size.cols - 1, 2]);
      const copied = emu.getSelection().split('\\n');
      const screen = emu.text().screen.filter(Boolean);
      for (let i = 0; i < 60; i++) emu.write('filler\\r\\n');
      await wait();
      return { copied, screen, scrolled: emu.text().scrollback.slice(0, 3) };
    `);
    const lines = ['NAME    STATE   PORT', 'api     up      3000', 'alpha.txt          epsilon.txt'];
    expect(got.copied).toEqual(lines);
    expect(got.screen).toEqual(lines);
    expect(got.scrolled).toEqual(lines);
  }, 60_000);

  it('keeps wide characters and joined emoji whole, with no spaces added, on the screen and in the scrollback', async () => {
    const got = await inTerminal(`
      const line = 'naïve 日本語 👩‍👩‍👧 e\\u0301 ｗ ✓';
      // A wide character that does not fit in the last column goes to the next row and leaves that column empty.
      const wrapped = 'z'.repeat(size.cols - 1) + '日本';
      emu.write(line + '\\r\\n' + wrapped + '\\r\\n');
      await wait();
      drag([0, 0], [size.cols - 1, 0]);
      const copied = emu.getSelection();
      const screen = emu.text().screen.filter(Boolean);
      for (let i = 0; i < 60; i++) emu.write('filler\\r\\n');
      await wait();
      return { want: [line, wrapped], copied, screen, scrolled: emu.text().scrollback.slice(0, 2) };
    `);
    expect(got.copied).toBe(got.want[0]);
    expect(got.screen).toEqual(got.want);
    expect(got.scrolled).toEqual(got.want);
  }, 60_000);

  it('selects in a full-screen program', async () => {
    const got = await inTerminal(`
      for (let i = 0; i < 60; i++) emu.write('filler\\r\\n');
      emu.write('\\x1b[?1049h\\x1b[Hone\\ttwo');
      await wait();
      drag([0, 0], [10, 0]);
      return emu.getSelection();
    `);
    expect(got).toBe('one     two');
  }, 60_000);

  it('selects with the mouse and copies nothing until asked', async () => {
    const got = await inTerminal(`
      emu.write('one two-three four\\r\\nsecond line');
      await wait();
      click(1, 0);
      const clicked = { selected: emu.hasSelection(), focused: box.contains(document.activeElement) };
      drag([4, 0], [5, 1]);
      const dragged = emu.getSelection();
      mouse('dblclick', 10, 0);
      const word = emu.getSelection();
      mouse('dblclick', 3, 0);
      click(0, 0);
      return { clicked, dragged, word, cleared: emu.hasSelection(), copies };
    `);
    expect(got.clicked).toEqual({ selected: false, focused: true });
    expect(got.dragged).toBe('two-three four\nsecond');
    expect(got.word).toBe('two-three');
    expect(got.cleared).toBe(false);
    expect(got.copies).toEqual([]);
  }, 60_000);

  it('selects in the scrollback, past the top of the pane, and keeps the text it chose as more arrives', async () => {
    const got = await inTerminal(`
      for (let i = 0; i < 200; i++) emu.write('line ' + i + '\\r\\n');
      await wait();
      mouse('mousedown', 7, 2);
      mouse('mousemove', 0, -2);
      await wait();
      mouse('mouseup', 0, -2);
      const lines = emu.getSelection().split('\\n');
      emu.write('more\\r\\n');
      const after = emu.getSelection().split('\\n');
      emu.write('\\x1b[3J');
      return { rows: size.rows, count: lines.length, last: lines.at(-1), same: after.join() === lines.join(), gone: emu.hasSelection() };
    `);
    // The rows from the third on the screen up, and those the pane scrolled to while the pointer was above it.
    expect(got.count).toBeGreaterThan(3 + 3);
    expect(got.last).toBe(`line ${200 - (got.rows - 1) + 2}`);
    expect(got.same).toBe(true);
    expect(got.gone).toBe(false);
  }, 60_000);

  it('draws the selection, and takes the drawing away with it', async () => {
    const got = await inTerminal(`
      emu.write('selected');
      await wait();
      const canvas = box.querySelector('canvas');
      const scale = canvas.width / canvas.getBoundingClientRect().width;
      const corner = () => [...canvas.getContext('2d').getImageData(2 * scale, 1 * scale, 1, 1).data].slice(0, 3);
      const before = corner();
      drag([0, 0], [4, 0]);
      await wait();
      const during = corner();
      click(20, 3);
      await wait();
      return { before, during, after: corner() };
    `);
    expect(got.before).toEqual([255, 255, 255]);
    expect(got.during).toEqual([204, 204, 204]);
    expect(got.after).toEqual([255, 255, 255]);
  }, 60_000);

  it("gives the menu's Copy the selection", async () => {
    const got = await inTerminal(`
      const copy = () => {
        const clipboardData = new DataTransfer();
        const e = new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true });
        box.dispatchEvent(e);
        return { text: clipboardData.getData('text/plain'), prevented: e.defaultPrevented };
      };
      emu.write('one two');
      await wait();
      const none = copy();
      mouse('dblclick', 5, 0);
      return { none, word: copy() };
    `);
    expect(got.none).toEqual({ text: '', prevented: false });
    expect(got.word).toEqual({ text: 'two', prevented: true });
  }, 60_000);

  it('brackets a paste for a program that asked, once, and sends it bare to one that did not', async () => {
    const got = await inTerminal(`
      const paste = (text, target = box) => {
        sent.length = 0;
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);
        const e = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
        target.dispatchEvent(e);
        return { sent: [...sent], prevented: e.defaultPrevented };
      };
      const plain = paste('one\\ntwo\\n');
      emu.write('\\x1b[?2004h');
      const bracketed = paste('one\\ntwo\\n');
      const breakout = paste('one\\x1b[201~\\ntwo\\n');
      const hiddenField = paste('one\\ntwo', box.querySelector('textarea'));
      return { plain, bracketed, breakout, hiddenField, nothing: paste('\\x1b').sent };
    `);
    expect(got.plain).toEqual({ sent: ['one\rtwo\r'], prevented: true });
    expect(got.bracketed).toEqual({ sent: ['\x1b[200~one\rtwo\r\x1b[201~'], prevented: true });
    expect(got.breakout.sent).toEqual(['\x1b[200~one\rtwo\r\x1b[201~']);
    expect(got.hiddenField.sent).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    expect(got.nothing).toEqual([]);
  }, 60_000);

  it("sends the shell its own keys only, and leaves the app's to the menu", async () => {
    const got = await inTerminal(`
      emu.onKey((e) => ({ p: 'pane', a: 'app' })[e.key] ?? 'shell');
      const press = (key, code) => {
        sent.length = 0;
        const e = new KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true });
        box.dispatchEvent(e);
        return { sent: sent.join(''), prevented: e.defaultPrevented };
      };
      return { pane: press('p', 'KeyP'), app: press('a', 'KeyA'), shell: press('c', 'KeyC') };
    `);
    expect(got.pane).toEqual({ sent: '', prevented: true });
    // Electron offers a key to the menu only when the page left its default alone.
    expect(got.app).toEqual({ sent: '', prevented: false });
    expect(got.shell).toEqual({ sent: '\x03', prevented: true });
  }, 60_000);

  it('sends what the wheel turns as the arrows the program asked for, and scrolls the scrollback otherwise', async () => {
    const got = await inTerminal(`
      const wheel = (deltaY, n = 1) => {
        sent.length = 0;
        for (let i = 0; i < n; i++)
          box.querySelector('canvas').dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
        return sent.join('');
      };
      const thumb = () => document.querySelector('.terminal-scrollbar > div').style.top;
      emu.write(Array.from({ length: 90 }, (_, i) => 'line ' + i).join('\\r\\n'));
      await wait();
      const bottom = thumb();
      const inShell = wheel(-60);
      await wait();
      const moved = thumb() !== bottom;
      emu.write('\\x1b[?1049h');
      const row = box.querySelector('canvas').getBoundingClientRect().height / size.rows;
      const plain = wheel(row * 2);
      emu.write('\\x1b[?1h');
      const asked = wheel(-row * 2);
      const slow = wheel(row / 5, 10);
      const flick = wheel(row * 1000).length / 3;
      return { inShell, moved, plain, asked, slow, flick, rows: size.rows };
    `);
    expect(got).toMatchObject({
      inShell: '',
      moved: true,
      plain: '\x1b[B\x1b[B',
      asked: '\x1bOA\x1bOA',
      slow: '\x1bOB\x1bOB',
    });
    expect(got.flick).toBe(got.rows);
  }, 60_000);

  it('sends the keys and the inserted text the library drops, once each', async () => {
    const got = await inTerminal(`
      const press = (key, code, mods = {}) => {
        sent.length = 0;
        const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...mods });
        box.dispatchEvent(e);
        return sent.join('') + (e.defaultPrevented ? '' : ' (left to the page)');
      };
      const insert = (data, init = {}) => {
        sent.length = 0;
        box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true, ...init }));
        return sent.join('');
      };
      const compose = (data) => {
        sent.length = 0;
        box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        insert('', { inputType: 'insertCompositionText', data: 'に', isComposing: true });
        const during = press('に', 'KeyN', { isComposing: true });
        insert(data, { isComposing: true });
        box.dispatchEvent(new CompositionEvent('compositionend', { data, bubbles: true }));
        return [during, sent.join('')];
      };
      return {
        keys: [
          press('v', 'KeyV', { ctrlKey: true }),
          press('[', 'BracketLeft', { ctrlKey: true }),
          press('Tab', 'Tab', { shiftKey: true }),
          press('ø', 'KeyO', { altKey: true }),
          press('é', 'Digit2'),
          press('c', 'KeyC', { ctrlKey: true }),
          press('ArrowUp', 'ArrowUp'),
        ],
        inserted: insert('héllo 日本 👍'),
        replaced: insert('naïve', { inputType: 'insertReplacementText' }),
        hidden: insert('a\\x1b[201~\\x03b'),
        composed: compose('日本'),
      };
    `);
    expect(got).toEqual({
      keys: ['\x16', '\x1b', '\x1b[Z', 'ø', 'é', '\x03', '\x1b[A'],
      inserted: 'héllo 日本 👍',
      replaced: 'naïve',
      hidden: 'ab',
      composed: [' (left to the page)', '日本'],
    });
  }, 60_000);

  it('inserted lines wait for Return, as pasted ones do', async () => {
    const got = await inTerminal(`
      const insert = (data) => {
        sent.length = 0;
        box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true }));
        return sent.join('|');
      };
      // Dictation shows its words as it hears them, as an input method does, and hands them over at the end.
      const compose = (data) => {
        sent.length = 0;
        box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        box.dispatchEvent(new CompositionEvent('compositionend', { data, bubbles: true }));
        return sent.join('|');
      };
      emu.write('\\x1b[?2004h');
      const got = { lines: insert('touch a\\ntouch b\\n'), carriageReturn: insert('touch a\\rtouch b'), word: insert('é'),
        composed: compose('touch a\\ntouch b'), hidden: compose('a\\x1b[201~\\x03b'), cancelled: compose('') };
      sent.length = 0;
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', bubbles: true, cancelable: true }));
      return { ...got, keyAfter: sent.join('|') };
    `);
    expect(got).toEqual({
      lines: '\x1b[200~touch a\rtouch b\r\x1b[201~',
      carriageReturn: '\x1b[200~touch a\rtouch b\x1b[201~',
      word: 'é',
      composed: '\x1b[200~touch a\rtouch b\x1b[201~',
      hidden: 'ab',
      cancelled: '',
      keyAfter: 'x',
    });
  }, 60_000);

  it('stays where the owner scrolled to while output arrives, and typing goes back down', async () => {
    const got = await inTerminal(`
      const wheel = (rows) => {
        const height = box.querySelector('canvas').getBoundingClientRect().height / size.rows;
        box.querySelector('canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: rows * height, bubbles: true, cancelable: true }));
      };
      const topRow = () => {
        drag([0, 0], [10, 0]);
        return emu.getSelection();
      };
      const lines = (from, n) => Array.from({ length: n }, (_, i) => '\\r\\nline ' + (from + i)).join('');
      emu.write('line 0' + lines(1, 99));
      await wait();
      const bottom = topRow();
      wheel(-20);
      await wait();
      const scrolled = topRow();
      emu.write(lines(100, 1));
      const oneMore = topRow();
      emu.write(lines(101, 30));
      const manyMore = topRow();
      emu.write('\\x1b[6n');
      const answered = [sent.length, topRow()];
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', bubbles: true, cancelable: true }));
      const typed = topRow();
      emu.write(lines(131, 1));
      const following = topRow();
      const n = (row) => Number(row.replace('line ', ''));
      return { rows: size.rows, bottom: n(bottom), scrolled: n(scrolled), oneMore: n(oneMore), manyMore: n(manyMore),
        answered: [answered[0], n(answered[1])], typed: n(typed), following: n(following) };
    `);
    const { rows } = got;
    const top = 100 - rows - 20;
    expect(got).toEqual({
      rows,
      bottom: 100 - rows,
      scrolled: top,
      oneMore: top,
      manyMore: top,
      // The terminal's answer to a program is not typing.
      answered: [1, top],
      typed: 131 - rows,
      following: 132 - rows,
    });
  }, 60_000);

  it('opens a wrapped address whole from either row, and underlines both', async () => {
    const got = await inTerminal(`
      const opened = [];
      window.open = (...args) => { opened.push(args[0]); return null; };
      const url = 'https://example.com/' + 'a'.repeat(size.cols);
      emu.write('go ' + url + ' ok');
      await wait();
      const canvas = box.querySelector('canvas');
      const underlined = () => {
        const { data, width, height } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        const rows = new Set();
        for (let i = 0; i < data.length; i += 4)
          if (data[i] === 0x4a && data[i + 1] === 0x90 && data[i + 2] === 0xe2) rows.add(Math.floor(((i / 4 / width) | 0) / (height / size.rows)));
        return [...rows];
      };
      const over = async (col, row) => {
        mouse('mousemove', col, row);
        await wait();
        return [box.style.cursor, underlined()];
      };
      const hovers = [await over(0, 0), await over(10, 0), await over(3, 1), await over(size.cols - 1, 1)];
      click(10, 0);
      const plain = opened.length;
      click(10, 0, { metaKey: true });
      click(3, 1, { metaKey: true });
      click(0, 0, { metaKey: true });
      await wait();
      return { plain, whole: opened.map((u) => u === url), hovers };
    `);
    expect(got.plain).toBe(0);
    expect(got.whole).toEqual([true, true]);
    expect(got.hovers).toEqual([
      ['text', []],
      ['pointer', [0, 1]],
      ['pointer', [0, 1]],
      ['text', []],
    ]);
  }, 60_000);

  it('takes a new theme for the text that is there and the text to come, in the scrollback too', async () => {
    const got = await inTerminal(`
      const canvas = box.querySelector('canvas');
      const cell = { w: canvas.width / size.cols, h: canvas.height / size.rows };
      // The colour in the middle of a cell that holds a space or a full block.
      const at = (col, row) => [...canvas.getContext('2d').getImageData((col + 0.5) * cell.w, (row + 0.5) * cell.h, 1, 1).data].slice(0, 3).join();
      const row = 'x\\x1b[41m  \\x1b[0m\\u2588\\u2588\\x1b[48;2;1;2;3m  \\x1b[0m';
      const colours = () => [at(10, 0), at(1, 0), at(4, 0), at(6, 0)];
      emu.write(row + '\\r\\n' + (row + '\\r\\n').repeat(100));
      await wait();
      const next = { ...c, foreground: '#00ff00', background: '#202020', red: '#ff8800' };
      emu.setColors({ ...c, red: '#cc0000' });
      const light = colours();
      emu.setColors(next);
      const dark = colours();
      emu.write('\\x1b[H' + row);
      await wait();
      const written = colours();
      const height = canvas.getBoundingClientRect().height / size.rows;
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -50 * height, bubbles: true, cancelable: true }));
      await wait();
      const scrolledUp = colours();
      return { light, dark, written, scrolledUp, lines: emu.text().scrollback.length };
    `);
    expect(got.light).toEqual(['255,255,255', '204,0,0', '0,0,0', '1,2,3']);
    expect(got.dark).toEqual(['32,32,32', '255,136,0', '0,255,0', '1,2,3']);
    expect(got.written).toEqual(got.dark);
    expect(got.scrolledUp).toEqual(got.dark);
    expect(got.lines).toBeGreaterThan(50);
  }, 60_000);

  it("shows no caret of the page's beside the text", async () => {
    const got = await inTerminal(`
      emu.focus();
      return { editable: document.activeElement.isContentEditable, caret: getComputedStyle(document.activeElement).caretColor };
    `);
    expect(got).toEqual({ editable: true, caret: 'rgba(0, 0, 0, 0)' });
  }, 60_000);

  it('keeps its size, its text and its scrollback while no page shows it', async () => {
    const got = await inTerminal(`
      emu.write(Array.from({ length: 60 }, (_, i) => 'line ' + i).join('\\r\\n'));
      const before = emu.text();
      box.remove();
      const away = emu.fit();
      emu.write(' and more');
      document.body.appendChild(box);
      const back = emu.fit();
      return { size, away, back, before, after: emu.text() };
    `);
    expect(got.away).toEqual(got.size);
    expect(got.back).toEqual(got.size);
    expect(got.after.scrollback).toEqual(got.before.scrollback);
    expect(got.after.screen.at(-1)).toBe('line 59 and more');
  }, 60_000);

  /*
   * Script for the tests below: numbered lines, the wheel turned by so many rows, a row's text, a ⌘-click, and how many
   * lines are above the screen once `written` of them have been, by the number of the oldest.
   */
  const HELPERS = `
    const line = (i) => 'line ' + i + '\\r\\n';
    const lines = (from, n) => Array.from({ length: n }, (_, i) => line(from + i)).join('');
    const canvas = box.querySelector('canvas');
    const wheel = (rows) => {
      const height = canvas.getBoundingClientRect().height / size.rows;
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: rows * height, bubbles: true, cancelable: true }));
    };
    const opened = [];
    window.open = (url) => { opened.push(url); return null; };
    const openAt = (col, row) => { opened.length = 0; click(col, row, { metaKey: true }); return opened[0]; };
    const rowText = (row) => { drag([0, row], [size.cols - 1, row]); return emu.getSelection(); };
    const above = (written) => {
      wheel(-1e6);
      const oldest = Number(rowText(0).replace('line ', ''));
      wheel(1e6);
      return written - oldest - (size.rows - 1);
    };`;

  it('draws nothing while no page shows it, and is up to date when one does', async () => {
    const got = await inTerminal(`${HELPERS}
      emu.write(lines(0, 100));
      wheel(-30);
      await wait();
      const context = canvas.getContext('2d');
      const fillRect = context.fillRect.bind(context);
      let drawn = 0;
      context.fillRect = (...at) => { drawn++; fillRect(...at); };
      const during = async () => { drawn = 0; await wait(); return drawn; };
      const shown = await during();
      box.remove();
      const away = await during();
      emu.write(lines(100, 100));
      const written = await during();
      document.body.appendChild(box);
      emu.fit();
      const back = await during();
      const thumb = document.querySelector('.terminal-scrollbar > div');
      return { shown, away, written, back, thumb: !thumb.hidden, height: thumb.offsetHeight };
    `);
    expect(got).toMatchObject({ away: 0, written: 0, thumb: true });
    expect(got.shown).toBeGreaterThan(0);
    expect(got.back).toBeGreaterThan(0);
    expect(got.height).toBeGreaterThan(0);
  }, 60_000);

  it.each([640, 2300])(
    'scrolls back through 10,000 lines in a pane %i pixels wide',
    async (width) => {
      const got = await inTerminal(
        `${HELPERS}
      let fewest = Infinity;
      emu.write(lines(0, 11_000));
      // The library drops many lines at once when it is full, so the fewest it holds is what counts.
      for (let from = 11_000; from < 50_000; from += 100) {
        emu.write(lines(from, 100));
        fewest = Math.min(fewest, above(from + 100));
      }
      const { scrollback, screen } = emu.text(200);
      return { fewest, cols: size.cols, above: scrollback.length, joined: [...scrollback, ...screen].filter(Boolean) };
    `,
        { width },
      );
      expect(got.fewest).toBeGreaterThanOrEqual(10_000);
      // Attaching reads the end of it only.
      expect(got.above).toBe(200);
      expect(got.joined.at(-1)).toBe('line 49999');
      expect(got.joined[0]).toBe(`line ${50_000 - got.joined.length}`);
    },
    60_000,
  );

  it('opens just the address when it ends at the edge of the pane, in the scrollback too', async () => {
    const got = await inTerminal(`${HELPERS}
      const long = (n) => 'https://ex.com/' + 'a'.repeat(n - 15);
      const edge = long(size.cols);
      const wrapped = long(size.cols + 20);
      emu.write([edge, 'next', wrapped, long(size.cols * 2), 'after'].join('\\r\\n') + '\\r\\n' + lines(0, 60));
      const text = emu.text().scrollback.slice(0, 5).map((l) => l.length + l.slice(-4));
      wheel(-1000);
      const urls = [openAt(3, 0), openAt(3, 2), openAt(3, 3), openAt(3, 5)];
      return {
        cols: size.cols,
        text,
        right: [urls[0] === edge, urls[1] === wrapped, urls[2] === wrapped, urls[3] === long(size.cols * 2)],
      };
    `);
    const { cols } = got;
    expect(got.text).toEqual([`${cols}aaaa`, '4next', `${cols + 20}aaaa`, `${cols * 2}aaaa`, '5fter']);
    expect(got.right).toEqual([true, true, true, true]);
  }, 60_000);

  it('opens nothing rather than a wrong address once a new width has wrapped the scrollback again', async () => {
    const got = await inTerminal(`${HELPERS}
      const narrow = size.cols - 20;
      const edge = 'https://ex.com/' + 'a'.repeat(narrow - 15);
      emu.write([edge, 'next', edge, '(next)', 'https://ex.com/short'].join('\\r\\n') + '\\r\\n' + lines(0, 60));
      while (size.cols > narrow) {
        box.style.width = box.clientWidth - 4 + 'px';
        Object.assign(size, emu.fit());
      }
      wheel(-1000);
      const now = [openAt(3, 0), openAt(3, 2), openAt(3, 4)];
      emu.write([edge, 'next'].join('\\r\\n') + '\\r\\n' + lines(100, 40));
      wheel(1000);
      wheel(-(42 - (size.rows - 1)));
      return { cols: size.cols - narrow, ends: [now[0], now[1] === edge, now[2]], later: [0, 1, 2, 3].map((y) => openAt(3, y)).filter(Boolean).map((u) => u === edge) };
    `);
    expect(got).toEqual({ cols: 0, ends: [null, true, 'https://ex.com/short'], later: [true] });
  }, 60_000);

  it('keeps the selection and the view on their text when old lines are dropped, and lets a dropped one go', async () => {
    const got = await inTerminal(
      `${HELPERS}
      // Filled until the library has dropped lines once, then to a little before it does again.
      let n = size.rows * 2;
      emu.write(lines(0, n));
      let kept = 0;
      while (above(n) >= kept) {
        kept = above(n);
        emu.write(line(n++));
      }
      const page = kept + 1 - above(n);
      emu.write(lines(n, page - 50));
      n += page - 50;
      const before = above(n);
      wheel(-10);
      const topRow = rowText(0);
      drag([0, 3], [size.cols - 1, 4]);
      const chosen = emu.getSelection();
      // More than was dropped comes in the same write, so the scrollback is longer after it than before.
      emu.write(lines(n, page + 40));
      n += page + 40;
      const after = emu.getSelection();
      const topAfter = rowText(0);
      const grew = above(n) - before;
      wheel(-10);
      drag([0, 3], [size.cols - 1, 4]);
      emu.write(lines(n, page * 4));
      return { page, grew, chosen, after, topRow, topAfter, gone: emu.getSelection() };
    `,
      { scrollback: 1 },
    );
    expect(got.page).toBeGreaterThan(100);
    expect(got.grew).toBeGreaterThan(0);
    expect(got.chosen).toMatch(/^line \d+\nline \d+$/);
    expect(got.after).toBe(got.chosen);
    expect(got.topAfter).toBe(got.topRow);
    expect(got.gone).toBe('');
  }, 60_000);

  it('a new terminal is empty and takes any text, however many were closed before it', async () => {
    const got = await inTerminal(`
      const text = 'é e\\u0301 \\u2714\\ufe0f 👍🏽 日本';
      const seen = [];
      for (let i = 0; i < 6; i++) {
        const { emu: next, box: at } = await another();
        const empty = next.text().screen.join('') === '';
        next.write((text + ' line of terminal ' + i + '\\r\\n').repeat(200));
        seen.push([empty, next.text(0).screen[0]]);
        next.dispose();
        at.remove();
      }
      emu.write(text);
      return { seen, first: emu.text().screen[0], text };
    `);
    const line = (i: number) => `${got.text} line of terminal ${i}`;
    expect(got.seen).toEqual([0, 1, 2, 3, 4, 5].map((i) => [true, line(i)]));
    expect(got.first).toBe(got.text);
  }, 60_000);

  it.each(['ghostty_terminal_write', 'ghostty_terminal_resize', 'ghostty_render_state_update'])(
    'says once that the library failed (%s), and asks nothing more of it',
    async (failing) => {
      const got = await inTerminal(`
        const instantiate = WebAssembly.instantiate;
        let broken = false;
        let calls = 0;
        WebAssembly.instantiate = async (...from) => {
          const { exports } = await instantiate(...from);
          const fails = (...with_) => {
            if (!broken) return exports.${failing}(...with_);
            calls++;
            throw new WebAssembly.RuntimeError('memory access out of bounds');
          };
          return { exports: { ...exports, ${failing}: fails } };
        };
        const failures = [];
        const { emu: next, box: at } = await another((e) => failures.push(e.message));
        next.write('before');
        broken = true;
        next.write(' after');
        at.style.width = '300px';
        next.fit();
        await wait();
        const { length } = failures;
        const asked = calls;
        next.write('more');
        next.setColors(c);
        next.fit();
        await wait();
        const later = calls - asked;
        next.dispose();
        return { failures, length, later };
      `);
      expect(got).toEqual({ failures: ['memory access out of bounds'], length: 1, later: 0 });
    },
    60_000,
  );

  it('lets go of the memory of a closed terminal', async () => {
    const got = await inTerminal(`
      const memories = [];
      const instantiate = WebAssembly.instantiate;
      WebAssembly.instantiate = async (...from) => {
        const made = await instantiate(...from);
        memories.push(new WeakRef((made.instance ?? made).exports.memory));
        return made;
      };
      for (let i = 0; i < 50; i++) {
        const { emu: next, box: at } = await another();
        next.write('a line of output that a command printed\\r\\n'.repeat(5000));
        next.dispose();
        at.remove();
      }
      await wait();
      gc();
      await wait();
      gc();
      return { opened: memories.length, kept: memories.filter((m) => m.deref()).length };
    `);
    expect(got.opened).toBe(50);
    // The last one may still be on the stack.
    expect(got.kept).toBeLessThanOrEqual(1);
  }, 60_000);

  /* Characters of several code points, by what the library stores for each: one cell, one or two columns wide. */
  const CLUSTERS = {
    accents: 'e\u0301te\u0301 a\u0300 o\u0302',
    ticks: '\u2714\ufe0f 1\ufe0f\u20e3 \u26a0\ufe0f',
    people: '👩‍👩‍👧 👍🏽 🇸🇪🇳🇴',
    hindi: 'नमस्ते क्षि',
    thai: 'สวัสดีที่',
    many: 'x\u0301\u0302\u0303\u0304\u0305',
    // Two of the characters that stand for a cluster in the grid, printed by a program itself.
    standIns: '\u{34000} \u{100000}',
  };

  it.each(Object.entries(CLUSTERS))(
    'keeps %s on every line of a long output, and in a pane of another width',
    async (_name, cluster) => {
      const got = await inTerminal(
        `${HELPERS}
        const cluster = ${JSON.stringify(cluster)};
        const wrong = [];
        const check = (when) => {
          const { scrollback, screen } = emu.text();
          const all = [...scrollback, ...screen].filter(Boolean);
          all.forEach((l, i) => l === cluster + ' ' + i || wrong.push([when, i, l]));
          return all.length;
        };
        const print = (from, n) => {
          for (let i = from; i < from + n; i += 50)
            emu.write(Array.from({ length: 50 }, (_, k) => cluster + ' ' + (i + k) + '\\r\\n').join(''));
        };
        print(0, 3000);
        const counts = [check('written')];
        for (const width of [600, 330, 500, 280]) {
          box.style.width = width + 'px';
          Object.assign(size, emu.fit());
          counts.push(check(width));
        }
        print(3000, 1000);
        counts.push(check('more'));
        return { counts, wrong: wrong.slice(0, 3) };
      `,
        { width: 400 },
      );
      expect(got).toEqual({ counts: [3000, 3000, 3000, 3000, 3000, 4000], wrong: [] });
    },
    60_000,
  );

  it('draws a character of several code points where it stands, scrolled up too', async () => {
    const got = await inTerminal(`
      let drawn = [];
      const real = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (text, ...at) {
        if (text !== ' ') drawn.push(text);
        return real.call(this, text, ...at);
      };
      box.remove();
      const { emu: next, box: at } = await another();
      const canvas = at.querySelector('canvas');
      next.write('\\u2714\\ufe0f e\\u0301 👩‍👩‍👧\\r\\n');
      drawn = [];
      next.setColors(c);
      const onScreen = [...drawn];
      next.write('xxxxxxxx\\r\\n'.repeat(60));
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -1e6, bubbles: true, cancelable: true }));
      drawn = [];
      next.setColors(c);
      return { onScreen, scrolledUp: drawn.slice(0, 4) };
    `);
    expect(got.onScreen).toEqual(['\u2714\ufe0f', 'e\u0301', '👩‍👩‍👧']);
    expect(got.scrolledUp).toEqual(['\u2714\ufe0f', 'e\u0301', '👩‍👩‍👧', 'x']);
  }, 60_000);

  it('keeps every part of a Korean syllable that output cuts in two', async () => {
    // As macOS spells the names of files: a consonant, a vowel and a last consonant for each syllable.
    const line = '한국어 가각힣'.normalize('NFD');
    const got = await inTerminal(`
      const points = [...${JSON.stringify(line)}];
      const lines = [];
      for (let cut = 0; cut <= points.length; cut++) {
        emu.write('\\x1b[2J\\x1b[H');
        emu.write(points.slice(0, cut).join(''));
        emu.write(points.slice(cut).join(''));
        lines.push(emu.text().screen[0]);
      }
      return [...new Set(lines)];
    `);
    expect(got).toEqual([line]);
  }, 60_000);

  it('reads output cut anywhere: inside an escape code, a title or a character', async () => {
    const got = await inTerminal(`
      const whole = '\\x1b]0;\\u2714\\ufe0f title\\x07\\x1b[1me\\u0301\\x1b[31m\\u0301 \\u2714\\ufe0f 👩‍👧 🇸🇪🇳🇴 \\x1b[0mend';
      const points = [...whole];
      const lines = [];
      for (let cut = 0; cut <= points.length; cut++) {
        emu.write('\\x1b[2J\\x1b[H');
        emu.write(points.slice(0, cut).join(''));
        emu.write(points.slice(cut).join(''));
        emu.write('\\x1b[6n');
        lines.push(emu.text().screen[0] + sent.pop());
      }
      emu.write('\\x1b[2J\\x1b[H');
      for (const point of points) emu.write(point);
      emu.write('\\x1b[6n');
      return [...new Set([...lines, emu.text().screen[0] + sent.pop()])];
    `);
    // The same text, and the cursor after 1 + 1 + 2 + 1 + 2 + 1 + 4 + 1 + 3 columns, whichever way it came.
    expect(got).toEqual(['e\u0301\u0301 \u2714\ufe0f 👩‍👧 🇸🇪🇳🇴 end\x1b[1;17R']);
  }, 60_000);
});
