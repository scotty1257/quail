import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { wholeCodes } from '../web/src/terminal/codes';
import { colorCode, colorSlots, themed } from '../web/src/terminal/colors';
import { drawnRows } from '../web/src/terminal/frozen';
import { piecesOf } from '../web/src/terminal/history';
import { arrowKeys, encodeKey, pastedText, wheelRows } from '../web/src/terminal/input';
import { cellText, clearSequence, joinRows, selectedText } from '../web/src/terminal/lines';
import { linkAt } from '../web/src/terminal/links';
import { type Allocator, zeroFreed } from '../web/src/terminal/memory';
import { cellAt, inOrder, spanInView, wordAround } from '../web/src/terminal/selection';
import { outgrowth, styleAfter } from '../web/src/terminal/styles';
import { terminalColors } from '../web/src/terminal/theme';
import { inPage, inTerminal } from './terminal-harness';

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

  it("are written again as the terminal's own by their numbers, and a program's own as they are", () => {
    const slots = colorSlots();
    expect([slots.fgColor, slots.palette[1], slots.palette[9], 0x010203].map((c) => colorCode(c, 'color'))).toEqual([
      '39',
      '31',
      '91',
      '38;2;1;2;3',
    ]);
    expect([slots.bgColor, slots.palette[0], slots.palette[15]].map((c) => colorCode(c, 'background'))).toEqual([
      '49',
      '40',
      '107',
    ]);
  });

  it('gives each of the colours a slot of its own, none of them 0, which the library reads as unset', () => {
    const { fgColor, bgColor, palette } = colorSlots();
    const all = [fgColor, bgColor, ...palette];
    expect(new Set(all).size).toBe(18);
    expect(all.every((c) => c > 0 && c <= 0xffffff)).toBe(true);
  });
});

describe('wholeCodes', () => {
  const link = (address: string, end: string) => `\x1b]8;id=a;${address}${end}`;
  const output = `a\x1b[1;31mb\x1b]0;title\x07${link('https://example.com/1', '\x1b\\')}one${link('', '\x07')} é${link('file:///x', '\x07')}two\x1b]8;;\x1b\\\x1b(Bc`;

  it('gives every link the same short address, and leaves all else as it came, wherever the output is cut', () => {
    const wanted =
      'a\x1b[1;31mb\x1b]0;title\x07\x1b]8;id=1;x:\x1b\\one\x1b]8;id=a;\x07 é\x1b]8;id=1;x:\x07two\x1b]8;;\x1b\\\x1b(Bc';
    for (let cut = 0; cut <= output.length; cut++) {
      const whole = wholeCodes();
      expect(whole(output.slice(0, cut)) + whole(output.slice(cut))).toBe(wanted);
    }
    const whole = wholeCodes();
    expect([...output].map((c) => whole(c)).join('')).toBe(wanted);
  });

  it('holds back the start of a code and nothing else, and no more of an endless one than it needs', () => {
    const whole = wholeCodes();
    expect(whole('text\x1b[38;5')).toBe('text');
    expect(whole(';9mred')).toBe('\x1b[38;5;9mred');
    expect(whole('\x1b]0;a title')).toBe('\x1b]0;a title');
    expect(whole('\x07\x1b]8;;https://example.com/')).toBe('\x07');
    for (let i = 0; i < 50; i++) expect(whole('x'.repeat(10_000))).toBe('');
    expect(whole('\x07text')).toBe('\x1b]8;id=1;x:\x07text');
  });
});

describe('outgrowth', () => {
  const print = (codes: string[]) => {
    const outgrown = outgrowth();
    return codes.map((code) => outgrown(`${code}text\x1b[0m\r\n`, 0)).at(-1);
  };
  const every = (n: number, code: (i: number) => string) => Array.from({ length: n }, (_, i) => code(i));

  it('stays with the few styles that most programs use, however often and however they end them', () => {
    expect(print(every(5000, (i) => `\x1b[${30 + (i % 8)};${i % 5}m`))).toBe(false);
    expect(print(every(5000, (i) => `\x1b[1m\x1b[${90 + (i % 8)}ma\x1b[39m\x1b[22mb\x1b[4mc\x1b[24m`))).toBe(false);
    expect(print(every(5000, () => 'no codes at all'))).toBe(false);
  });

  it('comes with more styles than a page has room for, by their colours or by what is combined, and with a link', () => {
    expect(print(every(100, (i) => `\x1b[38;5;${i}m`))).toBe(true);
    expect(print(every(100, (i) => `\x1b[38;2;1;2;${i}m`))).toBe(true);
    expect(print(every(100, (i) => `\x1b[48:2::1:2:${i}m`))).toBe(true);
    expect(print(every(100, (i) => `\x1b[${30 + (i % 8)}m\x1b[${40 + ((i >> 3) % 8)}m\x1b[${i >> 6 ? 1 : 3}m`))).toBe(
      true,
    );
    const outgrown = outgrowth();
    expect(outgrown('text', 0)).toBe(false);
    expect(outgrown(wholeCodes()('\x1b]8;;https://example.com/\x07text\x1b]8;;\x07'), 0)).toBe(true);
    expect(outgrown('text', 0)).toBe(true);
  });

  it('comes with more accents than a page has room for, when the terminal has to join them itself', () => {
    const outgrown = outgrowth();
    expect(outgrown('text', 10)).toBe(false);
    expect(outgrown('text', 100)).toBe(true);
  });

  it('reads a style as the terminal does', () => {
    expect(styleAfter({}, '1;38;5;1;4')).toEqual({ bold: '1', color: '38;5;1', underline: '4' });
    expect(styleAfter({ bold: '1', faint: '2', color: '31' }, '22;48;2;1;2;3')).toEqual({
      color: '31',
      background: '48;2;1;2;3',
    });
    expect(styleAfter({ bold: '1' }, '')).toEqual({});
    expect(styleAfter({ bold: '1' }, '3;0;4:3;58:2::1:2:3')).toEqual({ underline: '4:3', lineColor: '58:2::1:2:3' });
  });
});

describe("the library's memory", () => {
  const load = async () => {
    const module = await WebAssembly.compile(readFileSync('node_modules/ghostty-web/ghostty-vt.wasm'));
    const instance = await WebAssembly.instantiate(module, { env: { log: () => {} } });
    return instance.exports as unknown as Allocator;
  };
  /** Takes blocks, fills them as a page would, and gives them back; returns whether the next ones are zeroed. */
  const reuse = (wasm: Allocator, bytes: number, zero: () => void): boolean => {
    const take = () => [1, 2, 3].map(() => wasm.ghostty_wasm_alloc_u8_array(bytes));
    const give = (blocks: number[]) => {
      for (const at of blocks) wasm.ghostty_wasm_free_u8_array(at, bytes);
    };
    const used = take();
    for (const at of used) new Uint8Array(wasm.memory.buffer, at, bytes).fill(0xff);
    give(used);
    zero();
    const next = take();
    const clean = next.every((at) => new Uint8Array(wasm.memory.buffer, at, bytes).every((byte) => byte === 0));
    give(next);
    return clean;
  };
  // What a page takes: 64 KB pieces, from the size of the first that outgrew its room.
  const SIZES = [9, 13, 17, 30, 33, 50].map((n) => n * 65_536);

  it('comes back as it was, which is what goes wrong', async () => {
    const wasm = await load();
    expect(SIZES.map((bytes) => reuse(wasm, bytes, () => {}))).toEqual(SIZES.map(() => false));
  });

  it('is zeroed in every size of block that a page can have', async () => {
    const wasm = await load();
    const zero = zeroFreed(wasm);
    zero();
    expect(SIZES.map((bytes) => reuse(wasm, bytes, zero))).toEqual(SIZES.map(() => true));
  });
});

describe('drawnRows', () => {
  it('counts the rows of a picture down to the last that is not all of one colour', () => {
    const picture = (...rows: number[][]) => drawnRows(new Uint32Array(rows.flat()), 3);
    expect(picture([7, 7, 7], [7, 1, 7], [7, 7, 7], [7, 7, 7])).toBe(2);
    expect(picture([7, 7, 7], [7, 1, 7])).toBe(2);
    expect(picture([7, 7, 7], [7, 7, 7])).toBe(0);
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
        let broken = false;
        let calls = 0;
        eachInstance((exports) => {
          const fails = (...with_) => {
            if (!broken) return exports.${failing}(...with_);
            calls++;
            throw new WebAssembly.RuntimeError('memory access out of bounds');
          };
          return { ...exports, ${failing}: fails };
        });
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

  it.each([
    ['a full screen', 60],
    ['three lines', 3],
  ])(
    'keeps the newest rows in view when it failed and its pane gets lower, with %s',
    async (_name, lines) => {
      const got = await inTerminal(`
      let broken = false;
      eachInstance((exports) => {
        const write = (...with_) => {
          if (broken) throw new WebAssembly.RuntimeError('memory access out of bounds');
          return exports.ghostty_terminal_write(...with_);
        };
        return { ...exports, ghostty_terminal_write: write };
      });
      const { emu: next, box: at } = await another(() => {});
      Object.assign(at.style, { overflow: 'hidden', paddingBottom: '4px' });
      next.write(Array.from({ length: ${lines} }, (_, i) => 'line ' + i).join('\\r\\n'));
      await wait();
      broken = true;
      next.write('x');
      at.style.height = '296px';
      const { rows } = next.fit();
      const canvas = at.querySelector('canvas').getBoundingClientRect();
      const pane = at.getBoundingClientRect();
      const rowAt = (row) => canvas.top + (canvas.height / rows) * row;
      const newest = Math.min(${lines}, rows);
      return { below: rowAt(newest) > pane.bottom, firstShown: rowAt(0) >= pane.top, taller: canvas.height > pane.height };
    `);
      expect(got).toEqual({ below: false, firstShown: lines === 3, taller: true });
    },
    60_000,
  );

  it('starts after a first try that failed, as when there was no memory for the library', async () => {
    const page = {
      entry: { entryPoints: ['web/src/terminal/emulator.ts'] },
      body: '<div id="term" style="width:640px;height:400px"></div>',
    };
    const got = await inPage({
      ...page,
      script: `
        const { Instance } = WebAssembly;
        let tries = 0;
        WebAssembly.Instance = function (...from) {
          if (++tries === 1) throw new RangeError('Out of memory');
          return new Instance(...from);
        };
        const colors = new Proxy({}, { get: () => '#777777' });
        const open = async () => {
          const at = document.getElementById('term');
          const emu = await T.createEmulator(at, { colors, fontFamily: 'Menlo', fontSize: 13, onFail() {} });
          emu.fit();
          emu.write('text');
          return emu.text().screen[0];
        };
        return [await open().catch((e) => e.message), await open()];`,
    });
    expect(got).toEqual(['Out of memory', 'text']);
  }, 60_000);

  it('lets go of the memory of a closed terminal', async () => {
    const got = await inTerminal(`
      const memories = [];
      eachInstance(({ memory }) => void memories.push(new WeakRef(memory)));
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
    // Each has two instances, one of them for its keys.
    expect(got.opened).toBe(100);
    // The last ones may still be on the stack.
    expect(got.kept).toBeLessThanOrEqual(2);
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

  /** What gets no stand-in, as page code: the writes that line `i` comes in. */
  const LEFT_OVER = {
    'accents written after their letter': "['e', '\\u0301', 'te', '\\u0301', ' a', '\\u0300', ' ' + i + '\\r\\n']",
    'thirty flags without a space': "['🇸🇪'.repeat(30) + ' ' + i + '\\r\\n']",
    'a letter with 110 marks': "['e' + '\\u0301'.repeat(110) + ' ' + i + '\\r\\n']",
  };

  it.each(Object.entries(LEFT_OVER))(
    'goes on after thousands of lines with %s, and in a pane of another width',
    async (_name, writes) => {
      const got = await inTerminal(`
        const writes = (i) => ${writes};
        const print = (from, to) => { for (let i = from; i < to; i++) for (const one of writes(i)) emu.write(one); };
        // The library gives back 16 marks of a letter at most.
        const few = (line) => line.replace(/(\\p{M}{10})\\p{M}+/gu, '$1').trimEnd();
        /** Whether there are thousands of lines, the newest of the 'to' printed, and how many of them are wrong. */
        const check = (to) => {
          const { scrollback, screen } = emu.text();
          const all = [...scrollback, ...screen].filter(Boolean);
          const wrong = all.filter((line, i) => few(line) !== few(writes(to - all.length + i).join('')));
          return [all.length >= 2000, wrong.length];
        };
        print(0, 3000);
        const got = [check(3000)];
        for (const width of [500, 700]) {
          box.style.width = width + 'px';
          emu.fit();
          got.push(check(3000));
        }
        print(3000, 3500);
        return [...got, check(3500)];
      `);
      expect(got).toEqual([0, 1, 2, 3].map(() => [true, 0]));
    },
    60_000,
  );

  /** Output that fills a page's room for colours or links many times over, as page code: a line's text and its codes. */
  const RICH = {
    'one of 256 colours a line': "(i) => '\\x1b[38;5;' + (i % 256) + 'm' + word(i) + '\\x1b[0m'",
    'a 24-bit colour a line': "(i) => '\\x1b[38;2;' + rgb(i) + 'm' + word(i) + '\\x1b[0m'",
    'a 24-bit colour a letter':
      "(i) => [...word(i)].map((l, x) => '\\x1b[38;2;' + rgb(i * 40 + x) + 'm' + l).join('') + '\\x1b[0m'",
    'a link a line': '(i) => link(i, word(i))',
    'several links and colours a line':
      "(i) => [0, 1, 2, 3, 4, 5].map((x) => '\\x1b[38;5;' + ((i * 7 + x) % 256) + 'm' + link(i + '/' + x, 'f' + ((i + x) % 10)) + '\\x1b[0m').join(' ')",
  };
  /** `print(from, to)` writes lines of `line`, `check()` counts those that read right, `toCols(n)` sizes the pane. */
  const richPage = (line: string) => `
    const word = (i) => 'word'.repeat(1 + (i * 7) % 9) + i;
    const rgb = (n) => [n & 255, (n >> 3) & 255, (n * 7) & 255].join(';');
    const link = (to, text) => '\\x1b]8;;https://example.com/a/longer/path/' + to + '\\x1b\\\\' + text + '\\x1b]8;;\\x1b\\\\';
    const line = ${line};
    const plain = (i) => line(i).replace(/\\x1b\\][^\\x1b]*\\x1b\\\\|\\x1b\\[[\\d;]*m/g, '');
    const print = (from, to) => {
      for (let i = from; i < to; i += 20)
        emu.write(Array.from({ length: Math.min(20, to - i) }, (_, k) => line(i + k) + '\\r\\n').join(''));
    };
    const check = (e = emu) => {
      const { scrollback, screen } = e.text();
      const all = [...scrollback, ...screen].filter(Boolean);
      return { lines: all.length, wrong: all.filter((text, i) => text !== plain(i)).length };
    };
    // The pane keeps some room beside the text: found on the empty terminal, by the narrowest box for its columns.
    const cell = box.querySelector('canvas').getBoundingClientRect().width / size.cols;
    let narrowest = 640;
    while (((box.style.width = narrowest - 1 + 'px'), emu.fit().cols) === size.cols) narrowest--;
    const beside = narrowest - size.cols * cell;
    const toCols = (cols) => {
      box.style.width = Math.ceil(cols * cell + beside) + 'px';
      Object.assign(size, emu.fit());
    };`;

  it.each(Object.entries(RICH))(
    'reads 6,000 lines with %s as the program wrote them, at 45, 80 and 200 columns and at a new width',
    async (_name, line) => {
      const got = await inTerminal(
        `${richPage(line)}
        const got = [];
        for (const cols of [45, 80, 200]) {
          emu.write('\\x1b[2J\\x1b[3J\\x1b[H');
          toCols(cols);
          print(0, 6000);
          got.push({ cols: size.cols, ...check() });
          for (const next of [cols - 9, cols + 30]) {
            toCols(next);
            got.push({ cols: size.cols, ...check() });
          }
          print(6000, 6100);
          got.push({ cols: size.cols, ...check() });
        }
        return got;
      `,
      );
      expect(got).toEqual(
        [45, 80, 200].flatMap((cols) => [
          { cols, lines: 6000, wrong: 0 },
          { cols: cols - 9, lines: 6000, wrong: 0 },
          { cols: cols + 30, lines: 6000, wrong: 0 },
          { cols: cols + 30, lines: 6100, wrong: 0 },
        ]),
      );
    },
    60_000,
  );

  it('keeps the colours, the cursor, the unfinished code and what a full-screen program hides at a new width', async () => {
    const got = await inTerminal(
      `${richPage(RICH['several links and colours a line'])}
      const context = box.querySelector('canvas').getContext('2d');
      let drawn = [];
      const record = (name) => {
        const real = context[name];
        context[name] = (...at) => {
          if (at[0] !== ' ') drawn.push([name, ...at, context.fillStyle, context.font, context.globalAlpha].join(' '));
          return real.apply(context, at);
        };
      };
      record('fillText');
      record('fillRect');
      const picture = () => { drawn = []; emu.setColors(c); return drawn.slice(); };
      const cursor = () => { sent.length = 0; emu.write('\\x1b[6n'); return sent.join(''); };
      toCols(80);
      print(0, 200);
      emu.write('\\x1b[1;31mbold red\\x1b[0m \\x1b[3;4;9mitalic, lines\\x1b[0m \\x1b[7;32minverse\\x1b[0m \\x1b[2mfaint\\x1b[0m\\r\\n');
      emu.write('\\x1b[44m\\x1b[K a bar to the edge\\x1b[0m\\r\\n漢字 e\\u0301 \\u2714\\ufe0f\\tafter a tab\\r\\n');
      emu.write('$ ' + 'typed '.repeat(12) + '\\x1b[7D\\x1b[32m');
      const before = { picture: picture(), cursor: cursor(), text: emu.text() };
      toCols(50);
      const narrow = { cursor: cursor(), last: emu.text().screen.at(-1) };
      emu.write('\\x1b[?1049h\\x1b[2J\\x1b[5;3Hprogram\\x1b[?1h');
      toCols(66);
      const program = { cursor: cursor(), rows: emu.text().screen.map((row, y) => row && y + row).filter(Boolean) };
      emu.write('\\x1b[?1049l');
      toCols(80);
      const after = { picture: picture(), cursor: cursor(), text: emu.text() };
      const wrong = after.picture.findIndex((one, i) => one !== before.picture[i]);
      // Half a code, then a new width, then the rest of it.
      emu.write('\\x1b[3');
      toCols(70);
      emu.write('1mX');
      drawn = [];
      emu.setColors(c);
      const red = drawn.filter((one) => one.startsWith('fillText X')).map((one) => /#cc0000|rgb\\(204, 0, 0\\)/.test(one));
      const typed = emu.text().screen.at(-1);
      return { narrow, program, before: { ...before, picture: before.picture.length }, after: { ...after, picture: after.picture.length }, wrong: wrong < 0 ? undefined : [before.picture[wrong], after.picture[wrong]], red, typed };
    `,
    );
    expect(got.after).toEqual(got.before);
    expect(got.wrong).toBeUndefined();
    const typed = `$ ${'typed '.repeat(12)}`.trimEnd();
    expect(got.narrow.last).toBe(typed);
    expect(got.program.rows).toEqual(['4  program']);
    expect(got.program.cursor).toBe('\x1b[5;10R');
    expect(got.red).toEqual([true]);
    expect(got.typed).toBe(`${typed.slice(0, 67)}X${typed.slice(68)}`);
  }, 60_000);

  it('keeps what was cleared away out of sight at a new width, and the cursor on its character', async () => {
    const got = await inTerminal(`
      ${richPage(RICH['a link a line'])}
      toCols(80);
      print(0, 100);
      emu.write('\\x1b[2J\\x1b[Hone\\r\\ntwo\\r\\n$ ' + 'typed '.repeat(12));
      const seen = [];
      for (const cols of [45, 100, 80]) {
        toCols(cols);
        sent.length = 0;
        emu.write('\\x1b[6n');
        seen.push([emu.text().screen.filter(Boolean).map((line) => line.slice(0, 7)), sent.join('')]);
      }
      return seen;
    `);
    const text = ['one', 'two', '$ typed'];
    expect(got).toEqual([
      [text, '\x1b[4;30R'],
      [text, '\x1b[3;75R'],
      [text, '\x1b[3;75R'],
    ]);
  }, 60_000);

  /**
   * What a shell sends when it hears of a new width, as page code: zsh 5.9 and bash 3.2 as they were heard to, and a
   * third way with the cursor at the line's start. It goes up by the rows its line had at the width before, `was`, and
   * writes the prompt and the command again.
   */
  const SHELLS = {
    zsh: "(line, was) => up(line, was) + '\\r\\r\\x1b[0m\\x1b[27m\\x1b[24m\\x1b[J' + line",
    'zsh, below another line of its prompt,':
      "(line, was) => up(line, was) + '\\r\\r\\x1b[A\\x1b[0m\\x1b[27m\\x1b[24m\\x1b[Jout 39\\r\\n' + line",
    'zsh, setting the cursor and the keys first,':
      "(line, was) => '\\x1b[6 q\\x1b[<u\\x1b[>5u' + up(line, was) + '\\r\\r\\x1b[J' + line",
    bash: "(line, was, cols) => '\\r\\x1b[K' + up(line, was) + line.replace(new RegExp('(?<=^(?:.{' + cols + '})+)(.)', 'g'), '$1\\r$1')",
    'a shell that first goes to the end of the line':
      "(line, was, cols) => '\\n'.repeat(rows(line, was)) + '\\r\\x1b[K' + up(line, was) + line + home(line, cols)",
  };

  it.each(Object.entries(SHELLS))(
    'shows the command once, and every row above it, when %s draws it again at a new width',
    async (name, redraw) => {
      const got = await inTerminal(`
        ${richPage(RICH['a link a line'])}
        const rows = (line, cols) => Math.floor((line.length - 1) / cols);
        const up = (line, cols) => '\\x1b[A'.repeat(rows(line, cols));
        const home = (line, cols) => up(line, cols) + '\\r\\x1b[2C';
        const redraw = ${redraw};
        const wrong = [];
        for (const rich of [false, true]) for (const tall of [1, 2, 3, 4, 5]) {
          emu.write('\\x1b[2J\\x1b[3J\\x1b[H');
          toCols(80);
          const out = Array.from({ length: 40 }, (_, i) => 'out ' + i);
          const line = '% ' + 'some command '.repeat(40).slice(0, 80 * (tall - 1) + 30).trim();
          emu.write(out.map((text) => (rich ? link('x', text) : text) + '\\r\\n').join('') + line);
          if (${name.startsWith('a shell')}) emu.write(home(line, 80));
          let was = 80;
          for (const cols of [60, 100, 47, 48, 120, 80]) {
            toCols(cols);
            emu.write(redraw(line, was, cols));
            was = cols;
            const { scrollback, screen } = emu.text();
            const shown = [...scrollback, ...screen].filter(Boolean);
            if (shown.join('|') !== [...out, line].join('|')) wrong.push({ rich, tall, cols, shown: shown.slice(37) });
          }
        }
        return { wrong: wrong.length, first: wrong[0] };
      `);
      expect(got).toEqual({ wrong: 0 });
    },
    60_000,
  );

  it('keeps a line that takes more rows at a new width when only a line break follows, and a title that comes in two halves', async () => {
    const got = await inTerminal(`
      ${richPage(RICH['a link a line'])}
      const question = 'Enter the passphrase for the key /Users/someone/.ssh/id_ed25519: ';
      const seen = [];
      for (const start of ['', link('x', 'rich') + '\\r\\n']) for (const above of [3, 60]) {
        emu.write('\\x1b[2J\\x1b[3J\\x1b[H' + start);
        toCols(80);
        emu.write('above\\r\\n'.repeat(above) + question);
        toCols(48);
        emu.write('\\r\\nthanks\\r\\n$ \\x1b]0;a ti');
        toCols(80);
        emu.write('tle\\x07ls');
        seen.push(emu.text().screen.filter(Boolean).slice(-3));
      }
      return { seen, right: [question.trim(), 'thanks', '$ ls'] };
    `);
    expect(got.seen).toEqual(Array(4).fill(got.right));
  }, 60_000);

  it('leaves the cursor on its character at a new width', async () => {
    const got = await inTerminal(`
      ${richPage(RICH['a link a line'])}
      const wrong = [];
      let tries = 0;
      const letters = (n, first = 0) => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + ((first + i) % 26))).join('');
      for (const above of [3, 60]) for (const was of [80, 47]) for (const cols of [40, 60, 70, 80, 140]) {
        for (const [length, back] of [[20, 0], [80, 0], [81, 0], [140, 0], [160, 0], [230, 0], [230, 45], [140, 60], [140, 20]]) {
          emu.write('\\x1b[0m\\x1b(B\\x1b[2J\\x1b[3J\\x1b[H');
          toCols(was);
          const up = Math.floor((length - 1) / was) - Math.floor((length - back) / was);
          emu.write('above\\r\\n'.repeat(above) + letters(length));
          if (back) emu.write('\\x1b[A'.repeat(up) + '\\x1b[' + (((length - back) % was) + 1) + 'G');
          toCols(cols);
          // What comes next is written at the cursor, with the characters for drawing lines if the program set them.
          emu.write('\\x1b(0qq\\x1b(B');
          const right = letters(length - back) + '──' + letters(Math.max(0, back - 2), length - back + 2);
          const line = emu.text().screen.filter(Boolean).at(-1);
          tries++;
          if (line !== right) wrong.push({ above, was, cols, length, back, line, right });
        }
      }
      return { tries, wrong: wrong.length, first: wrong[0] };
    `);
    expect(got).toEqual({ tries: 180, wrong: 0 });
  }, 60_000);

  it('still draws lines after a new width that the characters for it end at the edge of', async () => {
    const got = await inTerminal(`
      ${richPage(RICH['a link a line'])}
      const seen = [];
      for (const start of ['', link('x', 'rich') + '\\r\\n']) for (const [on, off] of [['\\x1b(0', '\\x1b(B'], ['\\x1b)0\\x0e', '\\x0f']]) {
        emu.write('\\x1b[2J\\x1b[3J\\x1b[H' + start);
        toCols(80);
        emu.write(on + 'q'.repeat(60));
        toCols(60);
        emu.write('qqx' + off + 'x');
        seen.push(emu.text().screen.filter(Boolean).at(-1).slice(58));
      }
      return seen;
    `);
    expect(got).toEqual(['────│x', '────│x', '────│x', '────│x']);
  }, 60_000);

  /** Page code to `print` a log of `lines` coloured lines in the terminal `next`; `memory()` is what it takes, in MB. */
  const log = (lines: number) => `
    const LINES = ${lines};
    const memories = [];
    eachInstance(({ memory }) => void memories.push(new WeakRef(memory)));
    const memory = () => Math.round(memories.at(-1).deref().buffer.byteLength / 2 ** 20);
    const { emu: next, box: at } = await another();
    const text = (i) => 'line ' + i + ' of a coloured log';
    const print = (from, to) => {
      for (let i = from; i < to; i += 100)
        next.write(Array.from({ length: 100 }, (_, k) => '\\x1b[38;5;' + ((i + k) % 256) + 'm' + text(i + k) + '\\x1b[0m\\r\\n').join(''));
    };
    const rows = () => {
      const { scrollback, screen } = next.text();
      const all = [...scrollback, ...screen].filter(Boolean);
      return { kept: all.length, wrong: all.filter((row, i) => row !== text(LINES - all.length + i)).length };
    };`;

  it('takes no more memory after a very long coloured output than after a long one, and keeps its rows at a new width', async () => {
    const got = await inTerminal(`
      ${log(300_000)}
      print(0, 40_000);
      const long = memory();
      print(40_000, LINES);
      const before = rows();
      const flooded = memory();
      await new Promise((r) => setTimeout(r, 800));
      const rested = { rows: rows(), memory: memory() };
      at.style.width = '500px';
      next.fit();
      const narrower = rows();
      await wait();
      gc();
      await wait();
      gc();
      return { long, before, flooded, rested, narrower, left: memories.filter((m) => m.deref()).length };
    `);
    expect(got.before.wrong).toBe(0);
    expect(got.before.kept).toBeGreaterThan(30_000);
    expect(got.flooded).toBeLessThan(330);
    expect(got.rested.rows).toEqual(got.before);
    expect(got.rested.memory).toBeLessThan(got.long * 1.5);
    expect(got.narrower).toEqual(got.before);
    // The one for its keys, the one with the rows, and one that may still be on the stack.
    expect(got.left).toBeLessThanOrEqual(3);
  }, 60_000);

  it('goes on in the memory it has when there is none for another terminal', async () => {
    const got = await inTerminal(`
      ${log(120_000)}
      print(0, LINES);
      const { Instance } = WebAssembly;
      let tries = 0;
      WebAssembly.Instance = function () {
        tries++;
        throw new RangeError('Out of memory');
      };
      const seen = [rows()];
      await new Promise((r) => setTimeout(r, 800));
      seen.push(rows());
      for (const width of ['400px', '640px']) {
        at.style.width = width;
        next.fit();
        seen.push(rows());
      }
      next.write('$ a command');
      return { tries, seen, last: next.text().screen.filter(Boolean).at(-1) };
    `);
    expect(got.tries).toBe(3);
    // It may have to let old rows go, but what it keeps is right.
    expect(got.seen.map((rows: { wrong: number }) => rows.wrong)).toEqual([0, 0, 0, 0]);
    expect(Math.min(...got.seen.map((rows: { kept: number }) => rows.kept))).toBeGreaterThan(500);
    expect(got.last).toBe('$ a command');
  }, 60_000);

  it("keeps a program's settings, the view and the selection when the rows move to other memory", async () => {
    const got = await inTerminal(`
      ${log(120_000)}
      const answers = [];
      next.onData((data) => answers.push(data));
      const cursor = () => { answers.length = 0; next.write('\\x1b[6n'); return answers.join(''); };
      print(0, LINES);
      // Part of the screen scrolls, tab stops, a saved cursor, bracketed pastes, the arrows' mode, a bold red pen.
      next.write('\\x1b[?2004h\\x1b[?1h\\x1b[3g\\x1b[5G\\x1bH\\x1b[11G\\x1bH\\x1b[3;9r\\x1b[7;4H\\x1b7\\x1b[2;3H\\x1b[1;31m');
      const canvas = at.querySelector('canvas');
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -3000, bubbles: true, cancelable: true }));
      const grid = canvas.getBoundingClientRect();
      for (const [type, x, y] of [['mousedown', 1, 30], ['mousemove', 90, 60], ['mouseup', 90, 60]])
        at.querySelector('div[aria-hidden]').dispatchEvent(new MouseEvent(type, { clientX: grid.left + x, clientY: grid.top + y, bubbles: true, cancelable: true }));
      const picture = () => canvas.toDataURL();
      await wait();
      const before = { selected: next.getSelection(), picture: picture(), instances: memories.length };
      await new Promise((r) => setTimeout(r, 800));
      const after = { selected: next.getSelection(), picture: picture(), instances: memories.length };
      const at1 = cursor();
      next.write('\\r\\tT\\tU\\x1b8S\\x1b[9;1H\\nlast');
      const screen = next.text(0).screen;
      next.focus();
      return {
        same: [before.selected === after.selected && before.selected !== '', before.picture === after.picture],
        moved: after.instances - before.instances,
        at1,
        rows: [1, 5, 8].map((y) => screen[y]),
      };
    `);
    expect(got.same).toEqual([true, true]);
    expect(got.moved).toBe(1);
    expect(got.at1).toBe('\x1b[2;3R');
    // Row 2 is above what scrolls; the saved place was in row 7, which has gone up by one since.
    expect(got.rows[0]).toMatch(/^lineT\d{5}U/);
    expect(got.rows[1]).toMatch(/^linS/);
    expect(got.rows[2]).toBe('last');
  }, 60_000);

  it('looks the same and goes on in the same cell after the rows move to other memory', async () => {
    const got = await inTerminal(`
      ${log(120_000)}
      const { emu: still, box: stillAt } = await another();
      const { cols, rows: height } = still.fit();
      const full = '$ ' + 'x'.repeat(cols - 2);
      const screens = {
        'a full row, with the cursor waiting at its end': full,
        'a full row, with the cursor in the empty one it goes on in': full + ' \\r\\x1b[K',
        'a wide character that did not fit, erased': 'x'.repeat(cols - 1) + '漢\\r\\x1b[K',
        'the rest of a line that started above, and empty rows below': 'x'.repeat(cols + 9) + '\\r\\nrow'.repeat(height - 1) + '\\x1b[2A\\x1b[J',
        'the same, with wide characters that left a cell empty': 'x'.repeat(1 + (cols % 2)) + '漢'.repeat(Math.floor(cols / 2) + 4) + '\\r\\nrow'.repeat(height - 1) + '\\x1b[2A\\x1b[J',
        'rows coloured to their end': '\\x1b[44mblue\\x1b[K\\x1b[0m\\r\\n\\x1b[41m\\x1b[K\\x1b[0m\\r\\nplain',
      };
      const seen = {};
      for (const [name, screen] of Object.entries(screens)) {
        print(0, LINES);
        const instances = memories.length;
        for (const emu of [next, still]) emu.write('\\x1b[2J\\x1b[H' + screen);
        await new Promise((r) => setTimeout(r, 800));
        const moved = memories.length - instances;
        for (const emu of [next, still]) emu.write('Y');
        await wait();
        const [a, b] = [next, still].map((emu) => emu.text(0).screen.join('\\n'));
        const [c, d] = [at, stillAt].map((box) => box.querySelector('canvas').toDataURL());
        seen[name] = { moved, sameText: a === b, samePicture: c === d };
      }
      return seen;
    `);
    const same = { moved: 1, sameText: true, samePicture: true };
    expect(got).toEqual({
      'a full row, with the cursor waiting at its end': same,
      'a full row, with the cursor in the empty one it goes on in': same,
      'a wide character that did not fit, erased': same,
      'the rest of a line that started above, and empty rows below': same,
      'the same, with wide characters that left a cell empty': same,
      'rows coloured to their end': same,
    });
  }, 60_000);

  it('still tells lines apart when old rows go while a colour code is half written', async () => {
    const got = await inTerminal(
      `
      const { cols } = emu.fit();
      // Three rows each, the last one full to the edge, with codes in other places every time.
      const line = (i) => ('line ' + i + ' ').padEnd(cols * 3, 'x');
      const green = '\\x1b[32m';
      const joined = [];
      for (let i = 0; i < 4000; i++) {
        emu.write(green.repeat(i % 16) + line(i).replace(/.{10}/g, '$&' + green) + '\\x1b[0m\\r\\n');
        if (i % 20 === 19) joined.push(...emu.text(60).scrollback.filter((l) => l.length !== cols * 3).map(() => i));
      }
      return joined;
    `,
      { scrollback: 1 },
    );
    expect(got).toEqual([]);
  }, 60_000);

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
