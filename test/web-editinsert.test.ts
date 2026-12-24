import { describe, expect, it } from 'vitest';
import { insertUndoable } from '../web/src/editinsert';

/*
 * How the message box puts a pasted snippet in, against a field that answers the browser's editing commands as Chromium
 * does: insertText makes one edit per line, each slower the longer the field (4,000 lines took ten seconds), while
 * insertHTML puts the whole text in as one.
 */

const decode = (html: string) => html.replace(/&lt;/g, '<').replace(/&amp;/g, '&');

/** A field holding `value` with `html` as what its insertHTML makes of the text it reads; undefined refuses it. */
function field(value: string, html: (text: string) => string | undefined = (text) => text) {
  const undo: string[] = [];
  let edits = 0;
  const box = {
    value,
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(start: number, end: number) {
      box.selectionStart = start;
      box.selectionEnd = end;
    },
    ownerDocument: {
      execCommand(command: string, _ui: boolean, arg = '') {
        if (command === 'undo') {
          box.value = undo.pop() ?? box.value;
          return true;
        }
        const text = command === 'insertHTML' ? html(decode(arg)) : arg;
        if (text === undefined) return false;
        edits += command === 'insertHTML' ? 1 : text.split('\n').length;
        undo.push(box.value);
        box.value = box.value.slice(0, box.selectionStart) + text + box.value.slice(box.selectionEnd);
        return true;
      },
    },
  };
  return {
    box: box as unknown as HTMLTextAreaElement,
    edits: () => edits,
    undo: () => box.ownerDocument.execCommand('undo', false),
  };
}

const CODE = Array.from({ length: 2000 }, (_, i) => `  if (a < b && c > ${i}) x = '&lt;';`).join('\n');

describe('insertUndoable', () => {
  it('puts a long snippet in as one edit, exactly as written, and one undo takes it out', () => {
    const f = field('before old after');
    expect(insertUndoable(f.box, { start: 7, end: 10, insert: CODE })).toBe(true);
    expect(f.box.value).toBe(`before ${CODE} after`);
    expect(f.edits()).toBe(1);
    f.undo();
    expect(f.box.value).toBe('before old after');
  });

  it('takes nothing back that was typed before when the browser says it inserted the text and did not', () => {
    const f = field('');
    f.box.ownerDocument.execCommand('insertText', false, 'typed ');
    const exec = f.box.ownerDocument.execCommand;
    f.box.ownerDocument.execCommand = (command, ...rest) => command === 'insertHTML' || exec(command, ...rest);
    expect(insertUndoable(f.box, { start: 6, end: 6, insert: 'a\nb' })).toBe(true);
    expect(f.box.value).toBe('typed a\nb');
    f.undo();
    expect(f.box.value).toBe('typed ');
  });

  it.each([
    ['changes the text', (text: string) => text.replace(/ {2}/g, ' ')],
    ['refuses it', () => undefined],
  ])('inserts it line by line where the browser %s, still in one undo', (_, html) => {
    const f = field('before after', html);
    expect(insertUndoable(f.box, { start: 7, end: 7, insert: 'a\n  b\n' })).toBe(true);
    expect(f.box.value).toBe('before a\n  b\nafter');
    f.undo();
    expect(f.box.value).toBe('before after');
  });
});
