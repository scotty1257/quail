import { describe, expect, it } from 'vitest';
import { pastedText } from '../web/src/terminal/input';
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
      const canvas = box.querySelector('canvas');
      const bar = box.querySelector('.terminal-scrollbar');
      const thumbTop = () => bar.firstElementChild.getBoundingClientRect().top;
      const atEnd = thumbTop();
      const grid = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent('mousedown', { clientX: grid.right - 6, clientY: grid.top + 20, bubbles: true, cancelable: true }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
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
});
