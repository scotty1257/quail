import { type Edges, scrollToShow } from './slashmenu';

/** The text nodes of `node`, in order. */
function* textNodes(node: Node): Generator<Node> {
  // 3 is a text node.
  if (node.nodeType === 3) yield node;
  else for (const child of node.childNodes) yield* textNodes(child);
}

/**
 * Where the caret's line is on screen, read from the copy of the text behind the field, since a field doesn't say: the
 * place of the character after the caret, or of the last one when the caret is at the end. An empty range at the
 * caret would not do: just after a line break, Chromium gives it no place.
 */
function caretEdges(mirror: HTMLElement, caret: number): Edges | undefined {
  let before = 0;
  let last: Node | undefined;
  let at = 0;
  for (const node of textNodes(mirror)) {
    const { length } = node.textContent ?? '';
    if (length === 0) continue;
    last = node;
    at = Math.min(caret - before, length - 1);
    if (caret < before + length) break;
    before += length;
  }
  if (!last) return undefined;
  const range = mirror.ownerDocument.createRange();
  range.setStart(last, at);
  range.setEnd(last, at + 1);
  return range.getBoundingClientRect();
}

/**
 * Scrolls the message box to its caret, as the browser does for typing and its own paste but not for text the page
 * puts in: after a long paste the box would show its top with the caret far below, until the next key. A caret that
 * shows already moves nothing. Call it once the text is drawn. `mirror` is the copy of the text behind the box, there
 * while the text has a ``` fence (ComposerMirror); without it only a caret at the end of the text can be placed.
 */
export function showCaret(box: HTMLTextAreaElement, mirror: HTMLElement | null): void {
  const caret = box.selectionEnd;
  if (!mirror) {
    if (caret === box.value.length) box.scrollTop = box.scrollHeight;
    return;
  }
  const edges = caretEdges(mirror, caret);
  if (!edges) return;
  const origin = mirror.getBoundingClientRect().top - mirror.scrollTop;
  const span = { top: edges.top - origin, bottom: edges.bottom - origin };
  const pad = Number.parseFloat(window.getComputedStyle(box).paddingTop) || 0;
  box.scrollTop = scrollToShow(span, { scrollTop: box.scrollTop, height: box.clientHeight }, pad);
  mirror.scrollTop = box.scrollTop;
}
