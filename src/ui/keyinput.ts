import { type Key, useApp, useInput, usePaste } from 'ink';
import { useLayoutEffect, useRef, useState } from 'react';
import { type KeyPace, KeyPresses, type Told, tellsPresses, UNKNOWN_PACE } from '../interaction/heldkey';
import { promptText } from '../util/text';
import { stoodStill, watchStill } from './awake';
import { handOver, mayBeRepeat, openBox, takeBack, typesIn } from './keyreports';

/** The keys over every box, as one held down outlives the box it closed. */
const presses = new KeyPresses();

/** Sets how the keyboard repeats a held key, once it is known (readKeyPace). Undefined: it isn't. */
export function setKeyPace(pace: KeyPace | undefined): void {
  presses.pace = pace ?? UNKNOWN_PACE;
}

/** Whether pressesSoFar can count a second press that comes soon after the first. If not, the owner has to pause. */
export const countsQuickPresses = (): boolean => tellsPresses(presses.pace);

/** Since when the screen has been quail's: Infinity while another program has the terminal (see whileAway). */
let screenSince = Number.NEGATIVE_INFINITY;

/**
 * Runs `away`, which hands the terminal to another program and takes it back. What is typed before quail has drawn its
 * boxes again can't answer them, nor send what is in them: `fg` and a second Enter approved a call that was waiting,
 * unseen, or sent a half-written message. A box that opens meanwhile leaves that program's keyboard alone.
 */
export async function whileAway(away: () => Promise<void>): Promise<void> {
  // A held ctrl+z comes again while the terminal is still being handed over.
  if (screenSince === Number.POSITIVE_INFINITY) return;
  screenSince = Number.POSITIVE_INFINITY;
  const handingOver = handOver();
  if (handingOver) await handingOver;
  try {
    await away();
  } finally {
    screenSince = clock();
    takeBack();
  }
}

/**
 * The key a read of the terminal ends in. A busy moment joins the keys of a while into one read, and then the time says
 * nothing: only one key, again and again ("yyy"), is that key held down, and a key after others ("gam\r") was pressed.
 */
function lastKey(input: string, key: Key): { name: string; told?: Told } {
  const keys = key.escape ? ['escape'] : [...input];
  const name = keys.at(-1) ?? Object.keys(key).find((flag) => key[flag as keyof Key] === true) ?? '';
  // Where the terminal says so itself, or still may (keyreports.ts), the time doesn't matter.
  if (key.eventType === 'repeat' || mayBeRepeat(clock())) return { name, told: 'held' };
  // Two Escapes in one read come from Ink as an Escape with Option, which sends the same.
  if (key.escape) return { name, told: key.meta ? 'repeat' : undefined };
  if (keys.length < 2) return { name };
  return { name, told: keys.every((k) => k === name) ? 'repeat' : 'new' };
}

/**
 * The time by which keys and boxes are told apart: performance.now() less what quail stood still. A single repeat read
 * after a stop of 0.3 s came too late for a repeat, counted as a new press and allowed the next command.
 *
 * It never goes back. While quail stands still it is the difference of two clocks, which varies by microseconds, and a
 * key read right after its box opened looked older than the box: what was typed there was lost.
 */
function clock(): number {
  latest = Math.max(latest, performance.now() - stoodStill());
  return latest;
}
let latest = 0;

/** How many times a key has gone down. While the clock stands still, only this tells one press from the next. */
let pressCount = 0;

/** The same, with the presses that came too soon to answer anything but can't be a held key (KeyPresses.isPressed). */
let quickPressCount = 0;

/**
 * How many times a key has gone down so far. The same number at two keys is one press: a key held down, or two in one
 * read. So the Enter that sent a message is told from a second one, which does something else (Enter on an empty box).
 * Not for a box that asks: what answers one has to be a press beyond doubt (useShownFor, useHeldSinceBefore).
 */
export const pressesSoFar = (): number => quickPressCount;

/** The last key heard, and the one heard before it. */
let heard = { last: '', before: '' };

/**
 * The key heard before the read that is being handled. A read of several keys ("  \r") is noted by its last one alone,
 * so nothing else says that the first of them may be the repeats of a key that was down already.
 */
export const keyHeardBefore = (): string => heard.before;

/** The key noted in this turn of the event loop. */
let noted: string | undefined;

/** Notes a key once, though each box that listens hears of it: Ink tells them all before anything else runs. */
function noteKey(name: string, told?: Told): void {
  if (name === noted) return;
  noted = name;
  queueMicrotask(() => {
    noted = undefined;
  });
  heard = { last: name, before: heard.last };
  if (presses.note(name, clock(), told)) pressCount++;
  if (presses.isPressed) quickPressCount++;
  watchStill();
}

/**
 * Notes the Enter that ran `fg`, before quail reads a key again. The shell took it, so held down it came here as its
 * repeats, the first of them like a new press: it approved the call that was waiting, or sent a half-written message.
 */
export const noteShellEnter = (): void => noteKey('\r', 'new');

/**
 * Ink's useInput for everything in quail that takes keys: a box has them from the moment its frame is on screen.
 *
 * On its own, useInput starts and stops listening in passive effects, which React runs a turn of the event loop after
 * the frame is written. A key that came in between went to the box the frame had just replaced, so Enter and the
 * arrows were lost and text was typed into the prompt behind a panel (#345). Setting state in a layout effect makes
 * React update once more before it lets go of the event loop, and it runs every waiting passive effect first: the new
 * box is listening, and the old one has stopped, before another key can be read. A box that closes with nothing else
 * starting to listen sets no such state, so it can still get a key in that turn.
 *
 * Listening is not the same as being seen: Ink may write the frame a moment later, and a slow terminal later still. A
 * box that a key typed ahead must not answer asks useShownFor.
 *
 * A paste is not keys: the line break in it is no Enter and a `y` in it no answer, so it never answers, picks or saves
 * anything. A box that takes text gets it in `onPaste`, and in any other it does nothing. Every box listens for one all
 * the same: Ink hands a paste nobody listens for to the keys, and the terminal marks pastes only while somebody does.
 */
export function useKeyInput(
  handler: (input: string, key: Key) => void,
  o: { isActive?: boolean; onPaste?: (text: string) => void } = {},
): void {
  const active = o.isActive ?? true;
  useInput(
    (input, key) => {
      if (key.eventType === 'release') return;
      const { name, told } = lastKey(input, key);
      noteKey(name, told);
      handler(input, key);
    },
    { isActive: active },
  );
  usePaste(
    (text) => {
      // Whatever key comes after it was pressed after it, so it is no repeat of the one before.
      noteKey('paste', 'new');
      o.onPaste?.(text);
    },
    { isActive: active },
  );
  const [, setListening] = useState(false);
  useLayoutEffect(() => setListening(active), [active]);
}

/**
 * For a box that asks something: how long, in ms, `what` had been on screen when the last key went down, for
 * canAnswerApproval to tell an answer from a key typed ahead. -Infinity until Ink has written the frame that shows it.
 * Counting from the render or from the commit is too early: a frame waits its turn behind the last one (Ink writes at
 * most 30 a second), and one that took longer than the grace period to write had used it all up, so an Enter typed
 * before the box could be seen approved a command. A new `what` in the same box starts again. The layout effect runs
 * before any useKeyInput of the same frame starts to listen, whichever of them the box calls first.
 *
 * It counts to when the key went down, not to its latest repeat: the Enter that approved one command, held, went on to
 * approve the next ones as they appeared, unseen, and so did one pressed just too soon to answer. A key that came too
 * soon has to be let go and pressed again.
 */
export function useShownFor(what: unknown): () => number {
  const { waitUntilRenderFlush } = useApp();
  const shown = useRef({ what, at: Number.POSITIVE_INFINITY });
  useLayoutEffect(() => {
    const frame = { what, at: Number.POSITIVE_INFINITY };
    shown.current = frame;
    waitUntilRenderFlush().then(
      () => {
        frame.at = clock();
      },
      () => {}, // the app is closing on an error: nothing is asked any more
    );
  }, [what, waitUntilRenderFlush]);
  return () => presses.down - Math.max(shown.current.at, screenSince);
}

/** How long the keys rest before a letter is meant for a panel that came up by itself: typing on, nobody waits so long. */
export const KEYS_PAUSE_MS = 400;

/**
 * For a panel whose letters do things, and which comes up a moment after it was asked for, over a prompt that may be
 * typed in by then. Ask it for each key that must not be one of that text: whether the keys have paused since `what`
 * was on screen. A key that comes too soon starts the pause again, and so does each repeat of one that is held down.
 */
export function useKeysPaused(what: unknown): () => boolean {
  const shownFor = useShownFor(what);
  const typing = useRef({ what, isOver: false, heard: Number.NEGATIVE_INFINITY });
  useLayoutEffect(() => {
    typing.current = { what, isOver: false, heard: Number.NEGATIVE_INFINITY };
  }, [what]);
  return () => {
    const now = typing.current;
    now.isOver ||= Math.min(shownFor(), presses.down - now.heard) >= KEYS_PAUSE_MS;
    now.heard = clock();
    return now.isOver;
  };
}

/**
 * For a letter that starts something in a panel no text is typed in: runs `act` once `letter` has stood by itself, with
 * nothing typed for KEYS_PAUSE_MS before it, since the panel came up, or after it. Words meant for the prompt can start
 * after any rest, and with that very letter. The panel tells it of every key: the text typed, or '' for a key that types
 * none, which only takes a letter back that still waits.
 */
export function useLoneLetter(letter: string, act: () => void): (typed: string) => void {
  const shownFor = useShownFor(true);
  const latestAct = useRef(act);
  latestAct.current = act;
  const [waiting] = useState(() => ({
    timer: undefined as NodeJS.Timeout | undefined,
    typedAt: Number.NEGATIVE_INFINITY,
  }));
  useLayoutEffect(() => () => clearTimeout(waiting.timer), [waiting]);
  return (typed) => {
    const isLetter = typed !== '' && [...typed].every((c) => c === letter);
    const isAfterRest = Math.min(shownFor(), presses.down - waiting.typedAt) >= KEYS_PAUSE_MS;
    if (typed) waiting.typedAt = clock();
    // Held down or pressed twice, it is still by itself.
    if (isLetter && waiting.timer) return;
    clearTimeout(waiting.timer);
    waiting.timer = undefined;
    if (!isLetter || !isAfterRest) return;
    const until = clock() + KEYS_PAUSE_MS;
    // By this clock, not the timer's: after quail stood still the timer goes off before the keys typed meanwhile are read.
    const check = () => {
      const left = until - clock();
      waiting.timer = left > 0 ? setTimeout(check, Math.ceil(left)) : undefined;
      if (!waiting.timer) latestAct.current();
    };
    check();
  };
}

/**
 * For a box that a key can answer: has a terminal that can mark the repeats of a held key do so while the box is open.
 * `typing`: text is typed in it now.
 */
export function useAnswerKeys(typing = false): void {
  const [box] = useState(() => ({ typing }));
  useLayoutEffect(() => openBox(box), [box]);
  useLayoutEffect(() => typesIn(box, typing), [box, typing]);
}

/**
 * For a box that text is typed in, and for a list: whether the last key has been down since before the box had the keys.
 * `screen` is falsy while it hasn't got them, and another value when it shows something else to answer. The key that
 * opened the box or closed the one over it, held, must not go on in it. Enter sent what was there: a command that was
 * to be edited first ran as it was, a half-written message went out, and a list had its first row picked. An `e` or a
 * digit was typed into the command (`rm -rf build1eee`).
 *
 * With `typing` the key only adds to the text. One typed right after `fg`, before quail has drawn the box again, may do
 * that: the box shows it. An Enter may not send what nobody could see (whileAway).
 */
export function useHeldSinceBefore(screen: unknown): (key?: { typing?: boolean }) => boolean {
  const opened = useRef({ at: Number.POSITIVE_INFINITY, count: 0 });
  useLayoutEffect(() => {
    opened.current = { at: screen ? clock() : Number.POSITIVE_INFINITY, count: pressCount };
  }, [screen]);
  return ({ typing = false } = {}) => {
    const { at, count } = opened.current;
    // The clock can stand still from the key that opened the box until the box is there: no other was pressed since.
    if (presses.down === at && pressCount === count) return true;
    return presses.down < (typing ? at : Math.max(at, screenSince));
  };
}

/** A paste for a field of one line: its line breaks as spaces, and none at its ends. */
export const pastedLine = (paste: string): string => promptText(paste).trim().replace(/\s+/g, ' ');

/** What a box is told about one key: the text it typed, if any, and Ink's flags. */
export interface KeyPress {
  input: string;
  key: Key;
}

/** The control characters: C0, delete and C1. */
const CONTROL = /([\x00-\x1f\x7f-\x9f])/;

/**
 * One read of the terminal as the keys it holds. Keys pressed while quail is busy arrive together, and Ink hands them
 * on as one piece of text ("quick one\r", "\x17\x17") with no flag set, so Enter was typed instead of sending and
 * ctrl+w reached the message as a character. Text between keys stays in one piece; a control character becomes the key
 * Ink makes of it when it comes alone.
 */
export function splitKeys(input: string, key: Key): KeyPress[] {
  if (input.length < 2 || !CONTROL.test(input)) return [{ input, key }];
  return input
    .split(CONTROL)
    .filter(Boolean)
    .map((part) => controlKey(part, key));
}

/** One part of a read: a control character as its key, anything else as text. `plain` is a key with no flag set. */
function controlKey(part: string, plain: Key): KeyPress {
  const code = part.charCodeAt(0);
  if (part === '\r') return { input: part, key: { ...plain, return: true } };
  if (part === '\t') return { input: '', key: { ...plain, tab: true } };
  if (part === '\b' || part === '\x7f') return { input: '', key: { ...plain, backspace: true } };
  if (part === '\x00') return { input: ' ', key: { ...plain, ctrl: true } };
  // A line feed is a typed line break (ctrl+j), as Ink has it, and the C1 characters are no key.
  if (part === '\n' || code >= 0x20) return { input: part, key: plain };
  return { input: String.fromCharCode(code + (code <= 26 ? 96 : 64)), key: { ...plain, ctrl: true } };
}

/**
 * A handler for useKeyInput that is called once for each key of a read (splitKeys). For the boxes that take text, and
 * the prompt's own keys. A box that asks before something is done (an approval, a question, the overwrite and trust
 * dialogs) goes without it: there a read of text and Enter was meant for the prompt, and must not be an answer.
 */
export const eachKey =
  (handler: (input: string, key: Key) => void) =>
  (input: string, key: Key): void => {
    for (const press of splitKeys(input, key)) handler(press.input, press.key);
  };

/**
 * State that keys change: what the last frame showed, a way to read what it is now, and the setter. All keys of one
 * read are handled before the box is drawn again, so a handler that went by the value from the last frame would act
 * on the row the cursor was on before the arrow in the same read. Handlers call `now()`.
 */
export function useKeyState<T>(initial: T | (() => T)): [shown: T, now: () => T, set: (next: T) => void] {
  const [shown, draw] = useState(initial);
  const latest = useRef(shown);
  const [access] = useState(() => ({
    now: () => latest.current,
    set: (next: T) => {
      latest.current = next;
      draw(() => next);
    },
  }));
  return [shown, access.now, access.set];
}
