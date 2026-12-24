import { useEffect, useRef } from 'react';
import { composerAsks } from './composerask';
import { coarsePointer } from './viewport';

/*
 * Where the keyboard goes as a slash command's question comes and goes (PromptDialog). The question the owner just
 * asked for takes it, as the terminal's picker does; one that comes from another device, or while he is writing,
 * leaves it where it is. On a touch screen no focus moves: the on-screen keyboard would fold away and come back.
 */

/** Whether nothing on the page has the focus, as after the control that had it went away. */
const nothingFocused = (): boolean => !document.activeElement || document.activeElement === document.body;

/** Whether the message box has the focus and nothing in it: the command that asked has just left it. */
function emptyBoxFocused(): boolean {
  const at = document.activeElement;
  return at?.matches('.composer-text') === true && (at as HTMLTextAreaElement).value === '';
}

/**
 * Gives `card`, a question as it appears, the focus if this page asked for it (`asked`) and the owner is not busy
 * elsewhere: its search box, else the card itself. Never an answer, so an Enter pressed for something else, or still
 * held down from the command, picks none.
 */
export function focusQuestion(card: HTMLElement | null, asked: boolean): void {
  if (!card || !asked || coarsePointer() || !(nothingFocused() || emptyBoxFocused())) return;
  (card.querySelector<HTMLElement>('input') ?? card).focus({ preventScroll: true });
}

/** Gives the message box the focus back once the question `promptId` has closed, when it left the focus nowhere. */
export function useFocusAfterQuestion(promptId: string | undefined): void {
  const last = useRef(promptId);
  useEffect(() => {
    const closed = last.current !== undefined && last.current !== promptId;
    last.current = promptId;
    if (closed && nothingFocused() && !coarsePointer()) composerAsks.ask('focus');
  }, [promptId]);
}

/** Which way each arrow goes through the answers; a confirm's stand in a row, so left and right do too. */
const STEPS: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };

/**
 * The place an arrow key goes to among `count` answers from the one at `at` (-1 from outside them), round the ends as
 * the terminal's does; undefined for any other key. In a text field (`typing`) left and right belong to the caret.
 */
export function nextAnswer(key: string, o: { at: number; count: number; typing: boolean }): number | undefined {
  const step = STEPS[key];
  if (step === undefined || o.count === 0) return undefined;
  if (o.typing && (key === 'ArrowLeft' || key === 'ArrowRight')) return undefined;
  if (o.at < 0) return step > 0 ? 0 : o.count - 1;
  return (o.at + step + o.count) % o.count;
}

/** Whether a key types a character. A space does not count: on a button it presses it. */
export const typesWord = (e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean =>
  e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey;
