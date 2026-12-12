/**
 * Text that enters the conversation history. It is normalized once, on the way in, so equal tool results are equal
 * bytes: the model server reuses its cache only for a byte-identical prefix (see src/agent/request.ts).
 */

/** Line endings and control characters a tool can emit that would otherwise make equal results differ. */
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Normalize text before it enters history: LF line endings, no terminal escapes or stray control characters. */
export function normalizeText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(ANSI, '').replace(CONTROL, '');
}

// eslint-disable-next-line no-control-regex
const C1_CSI = /\x9b[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * One line of untrusted text made safe to print: terminal escapes (including the 8-bit CSI), C0 and C1 controls
 * removed, and tabs and line breaks turned into spaces. For strings from the network, such as a model card, that
 * could otherwise move the cursor, retitle the terminal or plant a hyperlink.
 */
export function displayText(s: string): string {
  return s
    .replace(ANSI, '')
    .replace(C1_CSI, '')
    .replace(/[\t\n\r]/g, ' ')
    .replace(ANY_CONTROL, '');
}

/**
 * An OSC or device string runs to its terminator (BEL, ST) or, as VT500-style parsers such as alacritty's end it, to
 * the next ESC or the end of the text: so the terminator is optional, and an OSC cut short by another escape
 * (`ESC ] 52;c;… ESC [ 0 m`) still goes. The escape that ended it is left for the next pattern.
 */
// eslint-disable-next-line no-control-regex
const OSC = /(?:\x1b\]|\x9d)[^\x07\x9c\x1b]*(?:\x07|\x9c|\x1b\\)?/g;
// eslint-disable-next-line no-control-regex
const DEVICE_STRING = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x9c\x1b]*(?:\x9c|\x1b\\)?/g;
// eslint-disable-next-line no-control-regex
const C1_CONTROL = /[\x80-\x9f]/g;

/**
 * Untrusted text (tool output, model text, file names) made safe for the transcript, keeping its layout and colours.
 * Ink passes OSC sequences through untouched, so a command's output could write the clipboard (OSC 52), plant a
 * hyperlink (OSC 8) or retitle the terminal: every OSC goes, with device strings (DCS, APC, PM, SOS) and 8-bit C1
 * controls. SGR colour stays; Ink drops other CSI itself. quail adds its own links after this, so they survive.
 */
export function displaySafe(s: string): string {
  if (!/[\x1b\x80-\x9f]/.test(s)) return s;
  return s.replace(OSC, '').replace(DEVICE_STRING, '').replace(C1_CONTROL, '');
}
