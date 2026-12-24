/** Puts text in the message box through the browser's own editing, so Command+Z undoes it like typing. */

/** The text as markup that reads back as exactly it: with no < and no & of its own, it can hold no tag or entity. */
const asMarkup = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/**
 * Replaces `start`..`end` of the field with `insert` as one undoable edit; false when the browser refuses. insertText
 * makes an edit of every line, each slower the longer the field, so 4,000 lines of code froze the page for ten seconds
 * and more. insertHTML puts the lines in at once, as the browser's own paste does (measured: 60 ms). What it left in
 * the field is checked, since a browser may drop a character it reads from markup: then it is undone, and insertText
 * does it slowly.
 */
export function insertUndoable(
  box: HTMLTextAreaElement,
  { start, end, insert }: { start: number; end: number; insert: string },
): boolean {
  const page = box.ownerDocument;
  box.setSelectionRange(start, end);
  if (insert.includes('\n')) {
    const before = box.value;
    const whole = before.slice(0, start) + insert + before.slice(end);
    const done = page.execCommand('insertHTML', false, asMarkup(insert));
    if (done && box.value === whole) return true;
    // Only what it did is undone: a browser that says it did and changed nothing would undo the owner's typing.
    if (box.value !== before) page.execCommand('undo');
    box.setSelectionRange(start, end);
  }
  return page.execCommand('insertText', false, insert);
}
