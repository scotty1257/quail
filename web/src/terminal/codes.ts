/**
 * Escape codes on their way to ghostty: whole ones only, and links without their addresses.
 *
 * ghostty keeps each link's address (OSC 8) in the page of rows the link is in, and with a few in each row it made
 * wrong text, took hundreds of megabytes or never came back from the write, which stops the whole window. It can't
 * tell an address again either: it has no call for it, and a linked cell says only that it is one. So all links get
 * the same short address here, which a page stores once. The pane opens the addresses it finds in the text (links.ts).
 */

/** The start of every link that ghostty gets, less the code's end, which stays the program's own. */
const ANY_LINK = '\x1b]8;id=1;x:';
export const LINK_START = `${ANY_LINK}\x1b\\`;
export const LINK_END = '\x1b]8;;\x1b\\';

/** A link's start, or its end when there is no address. A line of its own ends it, and so does any escape code. */
const LINK = /\x1b\]8;[^;\x07\x18\x1a\x1b]*;([^\x07\x18\x1a\x1b]*)(?=[\x07\x18\x1a\x1b])/g;
/** What an unfinished code looks like: a colour or a cursor move, or a link. Other titles go on as they come. */
const UNFINISHED = /\x1b(?:\[[0-?]*[ -/]*|[ -/]+|\](?:8(?:;[^\x07\x18\x1a\x1b]*)?)?)?$/;
/** More than any address or colour a program sends; of a longer one the start is enough. */
const LONGEST = 8192;

/**
 * The way for one terminal's output, in the order it comes. A code that the output ends in the middle of is held back
 * until the rest is there, so what reads the codes after this never sees half of one.
 */
export function wholeCodes(): (output: string) => string {
  let held = '';
  return (output) => {
    const all = held + output;
    const lastCode = all.lastIndexOf('\x1b');
    if (lastCode < 0) return all;
    const open = UNFINISHED.exec(all.slice(lastCode))?.[0] ?? '';
    held = open.slice(0, LONGEST);
    // The escape that starts a link's end code ends its address too, so links are looked for before it is cut off.
    const short = all.replace(LINK, (link, address: string) => (address ? ANY_LINK : link));
    return short.slice(0, short.length - open.length);
  };
}
