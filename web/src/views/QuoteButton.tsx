import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { isImeKeyEvent } from '@astryxdesign/core/utils';
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { holdFocus } from '../composer';
import { type KeyTarget, layerOpen, pressedElsewhere } from '../escape';
import { Quote } from '../icons';
import { isChord, notePick } from '../questionfocus';
import { offerQuotes, type Quotable, quotable, quoteInMessage, quotePlace, watchQuotable, wordBoxes } from '../quote';
import { coarsePointer } from '../viewport';

type ButtonRef = RefObject<HTMLButtonElement | null>;

/**
 * Quote, beside words selected in an answer: puts them in the message box. It is drawn only where there is a box that
 * takes them, and stands in the transcript itself, after its last row, so it moves with the words as the page scrolls.
 * It is no popover: Escape is an open popover's before it is an approval's (layerOpen), and this must take no key from
 * one. `waiting` says that an approval or a question does, and then the button takes no key at all.
 *
 * Under a finger there is none: the phone's own menu for a selection stands over the words, and nothing says where.
 */
export function QuoteButton({ waiting }: { waiting: boolean }): ReactNode {
  const button = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState<Quotable>();
  useEffect(offerQuotes, []);
  useEffect(() => {
    if (coarsePointer()) return undefined;
    return watchQuotable(setShown, (target) => target instanceof Node && button.current?.contains(target) === true);
  }, []);
  useLayoutEffect(() => (shown ? keepBeside(shown, button, () => setShown(undefined)) : undefined), [shown]);
  useEffect(
    () => (shown && !waiting ? takeKeys(shown, button, () => setShown(undefined)) : undefined),
    [shown, waiting],
  );
  if (!shown) return null;
  return (
    <Button
      ref={button}
      size="sm"
      variant="secondary"
      className="quote-button"
      label="Quote in message"
      icon={<Icon icon={Quote} />}
      // A press leaves the selection, and the focus, as they are until the words have been read.
      onMouseDown={holdFocus}
      onClick={() => {
        // The button goes and the message box has the keyboard, so a second press would land on the answer or send.
        notePick();
        quoteInMessage();
        setShown(undefined);
      }}
    >
      Quote
    </Button>
  );
}

/**
 * Places the button beside what is selected, and again whenever that may have moved: the window or a pane changed the
 * column's width, or a block of code or a table scrolled. Calls `gone` once the selection is not what it was `shown`
 * for, as when the answer was drawn again. Returns the way to stop.
 */
function keepBeside(shown: Quotable, button: ButtonRef, gone: () => void): () => void {
  const el = button.current;
  const content = el?.offsetParent;
  const scroller = content?.closest('.astryx-chat-layout');
  if (!el || !content || !scroller) return () => {};
  const place = () => {
    const now = quotable();
    if (now?.words !== shown.words) return gone();
    const { width, height } = el.getBoundingClientRect();
    const room = roomFor(el, scroller, shown.answer);
    const seenFrom = scroller.getBoundingClientRect().top;
    const at = quotePlace([...now.range.getClientRects()], {
      size: { width, height },
      room,
      seenFrom,
      backward: now.backward,
      words: () => wordBoxes(now.range, { top: seenFrom, bottom: room.bottom }),
    });
    if (!at) return gone();
    const from = content.getBoundingClientRect();
    el.style.left = `${at.left - from.left}px`;
    el.style.top = `${at.top - from.top}px`;
  };
  place();
  // An answer that streams below makes the transcript longer with every word, and moves nothing here.
  let stood = standsAt(shown.answer, content);
  const resized = new ResizeObserver(() => {
    const stands = standsAt(shown.answer, content);
    if (stands === stood) return;
    stood = stands;
    place();
  });
  resized.observe(content);
  const redrawn = new MutationObserver(place);
  redrawn.observe(shown.answer, { childList: true, characterData: true, subtree: true });
  content.addEventListener('scroll', place, true);
  return () => {
    resized.disconnect();
    redrawn.disconnect();
    content.removeEventListener('scroll', place, true);
  };
}

/** Where `answer` stands in the transcript and how large it is, as one value to compare. */
function standsAt(answer: Element, content: Element): string {
  const [at, from] = [answer.getBoundingClientRect(), content.getBoundingClientRect()];
  return [at.left - from.left, at.top - from.top, at.width, at.height].map(Math.round).join();
}

/**
 * Where the button may stand: over its answer's column, below the fade under the top bar and above the dock. The
 * stylesheet gives the height of those two as the button's scroll margins.
 */
function roomFor(button: Element, scroller: Element, answer: Element) {
  const { top, bottom } = scroller.getBoundingClientRect();
  const { left, right } = answer.getBoundingClientRect();
  const style = getComputedStyle(button);
  return {
    left,
    right,
    top: top + Number.parseFloat(style.scrollMarginTop),
    bottom: bottom - Number.parseFloat(style.scrollMarginBottom),
  };
}

/**
 * The keys of a button that shows: Escape hides it and does nothing else, and Tab goes to it from around the words it
 * is `shown` for (the page, or the block of code they are in), where selecting them leaves the focus. Anything open
 * over the page has them first, and so has what takes an Escape of its own and has the focus, as the Find bar does.
 */
function takeKeys(shown: Quotable, button: ButtonRef, hide: () => void): () => void {
  const isAround = (el: Element | null) => !el || el.contains(shown.range.commonAncestorContainer);
  const onKey = (e: KeyboardEvent) => {
    if (isImeKeyEvent(e) || isChord(e) || e.shiftKey || layerOpen(document)) return;
    if (e.key === 'Escape' && !pressedElsewhere(e.target as KeyTarget)) hide();
    else if (e.key === 'Tab' && isAround(document.activeElement)) button.current?.focus({ preventScroll: true });
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  window.addEventListener('keydown', onKey, true);
  return () => window.removeEventListener('keydown', onKey, true);
}
