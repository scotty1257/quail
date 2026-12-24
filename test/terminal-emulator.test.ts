import { describe, expect, it } from 'vitest';
import { arrowKeys, encodeKey, pastedText, wheelRows } from '../web/src/terminal/input';
import { cellText, clearSequence, joinRows, selectedText } from '../web/src/terminal/lines';
import { cellAt, inOrder, spanInView, wordAround } from '../web/src/terminal/selection';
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
  it('leaves text with several lines, tabs and any script as it is', () => {
    expect(pastedText('touch a\n\techo "é 日本 👩‍👩‍👧"\n')).toBe('touch a\n\techo "é 日本 👩‍👩‍👧"\n');
  });

  it('takes out the code that ends a paste, however it is put together', () => {
    expect(pastedText('safe\x1b[201~rm -rf x\n')).toBe('saferm -rf x\n');
    expect(pastedText('a\x1b[20\x1b[201~1~b')).not.toContain('\x1b');
    expect(pastedText('a\x9b201~b')).not.toContain('\x9b');
  });

  it('takes out the control characters a key would send', () => {
    expect(pastedText('a\x00\x03\x04\x08\x15\x1b\x7f\x85b')).toBe('ab');
  });

  it('makes a Windows or an old Mac line ending one line break', () => {
    expect(pastedText('a\r\nb\rc')).toBe('a\nb\nc');
  });
});

/* These run the real emulator and the real ghostty WASM in a hidden Electron window (test/terminal-harness.ts). */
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

  it('brackets a paste for a program that asked, once, and sends it as it is to one that did not', async () => {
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
    expect(got.plain).toEqual({ sent: ['one\ntwo\n'], prevented: true });
    expect(got.bracketed).toEqual({ sent: ['\x1b[200~one\ntwo\n\x1b[201~'], prevented: true });
    expect(got.breakout.sent).toEqual(['\x1b[200~one\ntwo\n\x1b[201~']);
    expect(got.hiddenField.sent).toEqual(['\x1b[200~one\ntwo\x1b[201~']);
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
      emu.write('\\x1b[?2004h');
      return { lines: insert('touch a\\ntouch b\\n'), carriageReturn: insert('touch a\\rtouch b'), word: insert('é') };
    `);
    expect(got).toEqual({
      lines: '\x1b[200~touch a\ntouch b\n\x1b[201~',
      carriageReturn: '\x1b[200~touch a\ntouch b\x1b[201~',
      word: 'é',
    });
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
});
