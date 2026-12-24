import { ScreenError } from './errors';

/**
 * Key combinations for the helper's `key` command, checked here before the helper runs so a bad combo fails with a
 * plain message and never reaches the desktop. These lists mirror `keyCodes` and `modifierFlags` in helper.swift;
 * test/screen.test.ts reads the Swift source and fails if they drift apart.
 */

/** Modifier names, with their aliases. */
export const MODIFIER_NAMES = ['cmd', 'command', 'shift', 'alt', 'option', 'opt', 'ctrl', 'control', 'fn'] as const;

const LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('');
const DIGITS = '0123456789'.split('');
const PUNCTUATION = ['=', '-', ']', '[', "'", ';', '\\', ',', '/', '.', '`'];
const NAMED = [
  'return',
  'enter',
  'tab',
  'space',
  'delete',
  'backspace',
  'esc',
  'escape',
  'forwarddelete',
  'home',
  'end',
  'pageup',
  'pagedown',
  'left',
  'right',
  'down',
  'up',
];
const FUNCTION_KEYS = Array.from({ length: 12 }, (_, i) => `f${i + 1}`);

/** Every key name the helper can press. */
export const KEY_NAMES: readonly string[] = [...LETTERS, ...DIGITS, ...PUNCTUATION, ...NAMED, ...FUNCTION_KEYS];

/** A combo split into its modifiers and the one key, all lower case. */
export interface KeyCombo {
  modifiers: string[];
  key: string;
}

/** Parses `cmd+shift+t`, `return` or `f5`; throws a ScreenError (code `usage`) saying what is wrong. */
export function parseKeyCombo(combo: string): KeyCombo {
  const parts = combo.trim().toLowerCase().split('+');
  if (!combo.trim() || parts.some((p) => p === ''))
    throw new ScreenError(`${combo || 'an empty combo'} has an empty part; write keys like cmd+shift+t`, 'usage');
  const key = parts.pop() as string;
  for (const m of parts) {
    if (!(MODIFIER_NAMES as readonly string[]).includes(m))
      throw new ScreenError(`${m} in ${combo} isn't a modifier; use cmd, shift, alt, ctrl or fn`, 'usage');
  }
  if (!KEY_NAMES.includes(key))
    throw new ScreenError(
      `unknown key ${key} in ${combo}; use a letter, a digit or a name like return, tab, esc, space, delete, left or f5`,
      'usage',
    );
  return { modifiers: parts, key };
}

/** Option moves by a word, fn makes the arrow Home or End. Not Command: in a browser that goes a page back or forward. */
const SIDEWAYS = ['alt', 'option', 'opt', 'fn'];

/** The keys that only move the cursor, the focus or the page, each with the modifiers it still only moves with. */
const MOVING_KEYS = new Map<string, readonly string[]>([
  ['tab', ['shift']],
  ['left', SIDEWAYS],
  ['right', SIDEWAYS],
  ['up', ['fn']], // Page Up and Page Down. With Option some editors move the line, and in Finder Command+Down opens a file.
  ['down', ['fn']],
  ['pageup', []],
  ['pagedown', []],
  ['home', []],
  ['end', []],
]);

/**
 * Whether a combo only moves (Tab, an arrow, Page Down), so that one press too many does no harm. Any other key may
 * send, delete or paste. Throws as parseKeyCombo does.
 */
export function onlyMoves(combo: string): boolean {
  const { modifiers, key } = parseKeyCombo(combo);
  const allowed = MOVING_KEYS.get(key);
  return !!allowed && modifiers.length <= 1 && modifiers.every((m) => allowed.includes(m));
}
