/**
 * Input rules shared by every composer: the terminal prompt and the native Mac app must route a line, and show a
 * big paste, the same way. Pure functions only, with no Ink or React, so the Mac side can follow them exactly.
 */

/** Where a submitted line goes: nowhere (blank), the shell (`!cmd`), a slash command, or the model. */
export type InputRoute = { kind: 'empty' } | { kind: 'shell'; cmd: string } | { kind: 'slash' } | { kind: 'message' };

/**
 * Route a submitted line. `!` runs a shell command; `/word` is a command unless it is `//…` or looks like a path
 * (`/usr/bin/x`, a second slash in the first word), which goes to the model as text.
 */
export function routeInput(value: string): InputRoute {
  const v = value.trim();
  if (!v) return { kind: 'empty' };
  if (v.startsWith('!')) return { kind: 'shell', cmd: v.slice(1).trim() };
  if (v.startsWith('/') && !v.startsWith('//') && !/^\/[^\s]*\//.test(v.split(/\s/)[0])) return { kind: 'slash' };
  return { kind: 'message' };
}

/**
 * Whether a line runs /image. Its words are for the image model alone, so where a line might be sent to the chat model
 * as it is, this one must not be.
 */
export const runsImage = (line: string): boolean => /^\/image(?=\s|$)/.test(line.trim());

/**
 * Why the text in /edit's box can't replace a message, or undefined when it can. The box sends a message to the
 * model; a line the prompt would run as a command or a shell command is refused there, never sent as text and never
 * run in place of the message.
 */
export function editRefusal(text: string): string | undefined {
  if (routeInput(text).kind === 'message') return undefined;
  return 'An edited message is sent to the model as text, so it can’t start with / or !. Change it, or press esc to leave the message as it was.';
}

/** A paste this many lines or more shows as a chip in the input; the full text is sent. */
export const PASTE_LINES = 8;
/** A paste this many characters or more shows as a chip in the input. */
export const PASTE_CHARS = 800;
/** The text a big paste shows in the input, with the id `expandPastes` uses to find it again. */
export const PASTE_CHIP = /\[pasted #(\d+) · \d+ lines?\]/g;

/**
 * The chip a paste shows as, or `undefined` when it stays inline. `text` must already have its line endings
 * normalised to `\n`, so the line count matches what the user sees.
 */
export function pasteChip(text: string, id: number): string | undefined {
  const lines = text.split('\n').length;
  if (lines < PASTE_LINES && text.length < PASTE_CHARS) return undefined;
  return `[pasted #${id} · ${lines} line${lines === 1 ? '' : 's'}]`;
}

/** Put pasted text back where its chips are. */
export function expandPastes(text: string, pastes: Map<number, string>): string {
  return text.replace(PASTE_CHIP, (m, id: string) => pastes.get(Number(id)) ?? m);
}
