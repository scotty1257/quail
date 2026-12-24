/**
 * What the shell is sent for the owner's input, where ghostty-web would send something else than Terminal.app does.
 * Pure, so a test can call it without an emulator.
 */

/** The code that ends a bracketed paste. Inside the pasted text it would end the paste early, and the rest would run. */
const PASTE_END = /\x1b\[201~/g;

/**
 * The control characters but the tab and the line break: each is a key to the program (^C, ^D, escape), so a page
 * could hide one in text that is copied from it. C1 controls (0x80–0x9F) are here because one of them is an escape
 * code's start in a single character.
 */
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Pasted text as it is safe to give the shell. The end-of-paste code goes first, whole, so it leaves nothing behind;
 * with every escape gone after it, one put together from the pieces around it is only text.
 */
export function pastedText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(PASTE_END, '').replace(CONTROLS, '');
}
