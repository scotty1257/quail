import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { composerAsks } from './composerask';
import { coarsePointer } from './viewport';

/*
 * Where the keyboard and a press go as a slash command's questions come and go (PromptDialog). The question the owner
 * just asked for takes the focus, as the terminal's picker does; one that comes from another device, or while he is
 * writing, leaves it where it is. On a touch screen no focus moves: the on-screen keyboard would fold away and come
 * back.
 */

/** When notePick was last called, on the page's clock, and whether nothing was pressed since. */
const picked = { at: Number.NEGATIVE_INFINITY, latest: false };

/**
 * Notes that the owner picks an action in the action search, or quotes an answer with its button, here and now: what was
 * pressed goes, and the message box may have the keyboard before the press is over (dropSecondPress).
 */
export function notePick(): void {
  picked.at = performance.now();
  picked.latest = true;
}

/** When the action search last took an Escape or a press for itself without a pick, on the page's clock. */
const taken = { Escape: Number.NEGATIVE_INFINITY, pointer: Number.NEGATIVE_INFINITY };

/**
 * Notes that an Escape or a press, here and now, was the action search's: it closed the search or changed what is under
 * the pointer, so the second of a double press would land on something else.
 */
export function noteTaken(by: keyof typeof taken): void {
  taken[by] = performance.now();
}

/** Whether nothing on the page has the focus, as after the control that had it went away. */
export const nothingFocused = (): boolean => !document.activeElement || document.activeElement === document.body;

/** Whether the message box has the focus and nothing in it: the command that asked has just left it. */
function emptyBoxFocused(): boolean {
  const at = document.activeElement;
  return at?.matches('.composer-text') === true && (at as HTMLTextAreaElement).value === '';
}

/**
 * Gives `card`, a question as it appears, the focus if this page asked for it (`asked`) and the owner is not busy
 * elsewhere: its search box, else the card itself. Never an answer, so an Enter pressed for something else, or still
 * held down from the command, picks none. A command picked in the action search leaves a message half written in the
 * box, which is not being busy with it: the question it asks still takes the focus, until another press.
 */
export function focusQuestion(card: HTMLElement | null, asked: boolean): void {
  if (!card || !asked || coarsePointer() || !(nothingFocused() || emptyBoxFocused() || picked.latest)) return;
  (card.querySelector<HTMLElement>('input') ?? card).focus({ preventScroll: true });
}

/**
 * Gives the message box the focus once the question `promptId` has closed, when the question had it and left it nowhere.
 * One that never had it (another device's, that came and went) moves nothing. Returns what the card calls as it, or
 * something in it, gets the focus.
 */
export function useFocusAfterQuestion(promptId: string | undefined): () => void {
  const had = useRef<string>(undefined);
  useEffect(() => {
    if (had.current === undefined || had.current === promptId) return;
    had.current = undefined;
    if (nothingFocused() && !coarsePointer()) composerAsks.ask('focus');
  }, [promptId]);
  return useCallback(() => {
    had.current = promptId;
  }, [promptId]);
}

/**
 * How long after a question was answered, or took another's place, or a form said something new, a press may be the
 * second of a double press.
 */
export const DOUBLE_PRESS_MS = 400;

/** When a question or an approval was last answered from this page, on the page's clock. */
let answeredAt = Number.NEGATIVE_INFINITY;

/** Notes that the owner answers a question or an approval, here and now. */
export function noteAnswer(): void {
  answeredAt = performance.now();
}

/**
 * Whether a key pressed `at` this time (its event's timeStamp) may be the second press of the double press that
 * answered a question or an approval. The message box has the focus by then, so an Enter there would send whatever was
 * already typed in it.
 */
export const justAnswered = (at: number): boolean => at - answeredAt < DOUBLE_PRESS_MS;

/**
 * Keeps the second press of a double press that picked an action or quoted an answer (notePick), or that the action
 * search took for itself (noteTaken), from the page, which has the keyboard and the pointer again by then: an Enter
 * would send what the message box holds or press the button that had the focus, an Escape would decline an approval or
 * stop the answer, and a click would land on whatever is there, an approval's Allow included. A press is dropped or let
 * through whole, by when it began. A click with no press behind it (`detail` 0) is the page's own, as when a command
 * saves a file. Returns the stop.
 */
export function dropSecondPress(page: Pick<Window, 'addEventListener' | 'removeEventListener'>): () => void {
  const dropped = { enter: false, escape: false, pointer: false };
  const soonAfter = (e: Event, at: number): boolean => e.timeStamp - at < DOUBLE_PRESS_MS;
  const begins = (e: Event): boolean => {
    const second = soonAfter(e, picked.at);
    if (!second) picked.latest = false;
    return second;
  };
  const drop = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter') picked.latest = false;
    else {
      if (!e.repeat) dropped.enter = begins(e);
      if (dropped.enter) drop(e);
    }
    if (e.key === 'Escape') {
      if (!e.repeat) dropped.escape = soonAfter(e, taken.Escape);
      if (dropped.escape) drop(e);
    }
  };
  const onPointer = (e: MouseEvent) => {
    if (e.type === 'pointerdown') dropped.pointer = begins(e) || soonAfter(e, taken.pointer);
    if (dropped.pointer && !(e.type === 'click' && e.detail === 0)) drop(e);
  };
  const pointer = ['pointerdown', 'pointerup', 'click'] as const;
  const capture = { capture: true };
  page.addEventListener('keydown', onKey, capture);
  for (const type of pointer) page.addEventListener(type, onPointer, capture);
  return () => {
    page.removeEventListener('keydown', onKey, capture);
    for (const type of pointer) page.removeEventListener(type, onPointer, capture);
  };
}

/**
 * Whether the question `promptId` has only just taken another's place, asked as an answer to it comes in. The second
 * press of a double press would then answer a question nobody has read. The click's own count (`detail`) tells most of
 * them, but a phone may count each tap as a first one, and a second Escape or a press outside the card has no count.
 */
export function useJustReplaced(promptId: string | undefined): () => boolean {
  const last = useRef({ promptId, replacedAt: Number.NEGATIVE_INFINITY });
  useLayoutEffect(() => {
    const before = last.current.promptId;
    if (before === promptId) return;
    const replaced = before !== undefined && promptId !== undefined;
    last.current = { promptId, replacedAt: replaced ? performance.now() : Number.NEGATIVE_INFINITY };
  }, [promptId]);
  return useCallback(() => performance.now() - last.current.replacedAt < DOUBLE_PRESS_MS, []);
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

type Modifiers = Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey'>;

/** Whether a key is pressed with ⌘, Control or Option, which makes it a shortcut's and not the arrow or letter it is. */
export const isChord = (e: Modifiers): boolean => e.ctrlKey || e.metaKey || e.altKey;

/** Whether a key types a character. A space does not count: on a button it presses it. */
export const typesWord = (e: Modifiers & { key: string }): boolean =>
  e.key.length === 1 && e.key !== ' ' && !isChord(e);
