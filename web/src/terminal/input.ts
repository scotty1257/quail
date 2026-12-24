/**
 * What the shell is sent for the owner's input, where ghostty-web would send something else than Terminal.app does.
 * Pure, so a test can call it without an emulator.
 */

/** The code that ends a bracketed paste. Inside the pasted text it would end the paste early, and the rest would run. */
const PASTE_END = /\x1b\[201~/g;

/**
 * The control characters but the tab and Return: each is a key to the program (^C, ^D, escape), so a page could hide
 * one in text that is copied from it. C1 controls (0x80–0x9F) are here because one of them is an escape
 * code's start in a single character.
 */
const CONTROLS = /[\x00-\x08\x0a-\x0c\x0e-\x1f\x7f-\x9f]/g;

/**
 * Pasted text as it is safe to give the shell. The end-of-paste code goes first, whole, so it leaves nothing behind;
 * with every escape gone after it, one put together from the pieces around it is only text. A line break becomes what
 * Return types, as in Terminal.app: a line feed is another key (^J), with which nano joins the lines of a paragraph.
 */
export function pastedText(text: string): string {
  return text.replace(/\r?\n/g, '\r').replace(PASTE_END, '').replace(CONTROLS, '');
}

/** The parts of a keydown that decide what it sends. */
export type KeyPress = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>;

/**
 * Control with a key that types no character. ghostty-web sends codes for these (`ESC[27;5;13~`) that only a program
 * which asked for them can read; a shell prints them.
 */
const WITH_CONTROL: Record<string, string> = { Enter: '\r', Escape: '\x1b', Tab: '\t' };

/** Shift and Option with the keys Terminal.app gives codes of their own (its keyMappings.plist). */
const WITH_SHIFT: Record<string, string> = {
  Tab: '\x1b[Z',
  Delete: '\x1b[3;2~',
  ...functionKeys(5, [25, 26, 28, 29, 31, 32, 33, 34]),
};
const WITH_OPTION: Record<string, string> = {
  ArrowLeft: '\x1bb',
  ArrowRight: '\x1bf',
  ...functionKeys(1, [17, 18, 19, 20, 21, 23, 24, 25, 26, 28, 29, 31]),
};

/** The codes of a run of function keys from F`first`, by the number each sends. */
function functionKeys(first: number, codes: number[]): Record<string, string> {
  return Object.fromEntries(codes.map((code, i) => [`F${first + i}`, `\x1b[${code}~`]));
}

/** What a keydown sends the shell when ghostty-web would send something else, or undefined to leave it to that. */
export function encodeKey(e: KeyPress): string | undefined {
  if (e.metaKey || (e.ctrlKey && e.altKey)) return undefined;
  const types = [...e.key].length === 1;
  if (e.ctrlKey) return types ? controlCharacter(e) : WITH_CONTROL[e.key];
  if (e.altKey) return types ? e.key : WITH_OPTION[e.key];
  return e.shiftKey ? WITH_SHIFT[e.key] : undefined;
}

/**
 * What Control with a key that types a character sends: a control character for the letters and `@ [ \ ] ^ _`, the
 * key's own character for the rest of the ASCII keys. A keyboard for another alphabet goes by the key's place.
 */
function controlCharacter(e: KeyPress): string | undefined {
  const key = /^[ -~]$/.test(e.key) ? e.key : /^Key([A-Z])$/.exec(e.code)?.[1];
  // The library has the digits right, and knows the other keys by their place.
  if (key === undefined || /\d/.test(key)) return undefined;
  if (key === ' ') return '\0';
  if (key === '-' || key === '/') return '\x1f';
  return key >= '@' ? String.fromCharCode(key.charCodeAt(0) & 0x1f) : key;
}

/**
 * Counts the whole rows a wheel or a trackpad has moved (down is positive). What is left of a row waits for the next
 * step, since a slow trackpad moves a few pixels at a time; a change of direction drops it.
 */
export function wheelRows(): (pixels: number, rowHeight: number) => number {
  let rest = 0;
  return (pixels, rowHeight) => {
    if (pixels * rest < 0) rest = 0;
    rest += pixels;
    const rows = Math.trunc(rest / rowHeight);
    rest -= rows * rowHeight;
    return rows;
  };
}

/**
 * As many presses of the down arrow, or of the up arrow for a negative count. A program that asked for application
 * cursor keys (less, vim and man do) knows its arrows only as `ESC O A`.
 */
export function arrowKeys(rows: number, application: boolean): string {
  return `\x1b${application ? 'O' : '['}${rows < 0 ? 'A' : 'B'}`.repeat(Math.abs(rows));
}
