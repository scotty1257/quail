import { ChatLayoutScrollButton } from '@astryxdesign/core/Chat';
import { type MouseEvent, type ReactNode, useRef } from 'react';
import { focusAfterJump } from '../follow';

/**
 * Jump to latest: a pill with its words, centred over the composer and anything docked on it (app.css floats it),
 * shown while the reader is up in the transcript (`behind`). A key's or a mouse's press then hands the focus to the
 * message box (focusAfterJump): the pill goes inert as the page reaches the end, which would drop the focus it took to
 * the page. A finger's leaves the focus where it was. The pill's row hears the press, and which pointer made it, before
 * the pill's own click.
 */
export function JumpToLatest({
  behind,
  onJump,
  raised = false,
}: {
  behind: boolean;
  onJump: () => void;
  /** Quail stands on the composer (PerchedQuail): the pill keeps clear over it. */
  raised?: boolean;
}): ReactNode {
  // The pointer of the last press on the pill: a click carries no pointer type in every browser, its pointerdown does.
  const pointer = useRef('');
  return (
    <ChatLayoutScrollButton
      className={raised ? 'jump-latest jump-latest-raised' : 'jump-latest'}
      label="Jump to latest"
      isVisible={behind}
      onClick={onJump}
      onPointerDownCapture={(e) => {
        pointer.current = e.pointerType;
      }}
      onClickCapture={(e) => keepKeyboardInDock(e, pointer.current)}
    />
  );
}

/** Gives the conversation's message box the focus after a press that should (focusAfterJump). */
function keepKeyboardInDock(e: MouseEvent<HTMLDivElement>, pointerType: string): void {
  if (!focusAfterJump({ detail: e.detail, pointerType })) return;
  e.currentTarget.closest('.conversation')?.querySelector<HTMLElement>('.composer-text')?.focus();
}
