/**
 * Characters of several code points: an accent on its letter, ✔️, 👩‍👩‍👧, a flag, most of Hindi and Thai. ghostty stores what
 * follows the first code point apart from the cells, in a room that some hundreds of them fill. A page that outgrows it
 * is moved, and the next one gets the old page's memory with the old text still in it, which it takes for its own:
 * after 1,550 lines with a ✔️ on each, every write failed with "memory access out of bounds". Scrolled up, its
 * renderer also takes these characters from the wrong row.
 *
 * So it never gets to store one. Each is written as a stand-in, one code point as wide that no text uses, and the
 * stand-in is changed back where text is drawn or read, like the theme's colours (colors.ts).
 */

/** A cell as ghostty lays it out: its text, and the columns it takes. */
export interface LaidOut {
  text: string;
  width: number;
}

/** Where stand-ins come from, by width: code points without a meaning that ghostty gives one cell and two. */
const STAND_INS = { 1: { from: 0x100000, to: 0x10fffd }, 2: { from: 0x34000, to: 0x3fffd } } as const;
const STAND_IN = String.raw`[\u{34000}-\u{3fffd}\u{100000}-\u{10fffd}]`;
const FIRST_STAND_IN = STAND_INS[2].from;

/** What joins the character before it: marks, joiners, the later parts of a Korean syllable, skin tones and flags. */
const JOINING = String.raw`\p{M}\u200c\u200d\u1160-\u11ff\ud7b0-\ud7ff\u0e33\u0eb3\uff9e\uff9f\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}`;
const CONTROL = String.raw`\x00-\x1f\x7f-\x9f`;
/** An escape code, or as much of a title as there is. What it holds is not text, and its last letter takes no accent. */
const CODE = String.raw`\x1b(?:\[[0-?]*[ -\/]*[@-~]|[\]P^_X][^\x07\x1b]*|[ -\/]*[0-~])`;
const BASE = String.raw`[^${CONTROL}\p{M}\u200c\u200d]`;
/** All that may join a character; after a joiner that can be any other. */
const JOINED = String.raw`(?:[${JOINING}]|(?<=\u200d)[^${CONTROL}])`;

const ANY = new RegExp(`[${JOINING}]|${STAND_IN}`, 'u');
const CODES_AND_CLUSTERS = new RegExp(`${CODE}|(${BASE}${JOINED}+|${STAND_IN})`, 'gu');
const EVERY_STAND_IN = new RegExp(STAND_IN, 'gu');
const EVERY_JOINING = new RegExp(`[${JOINING}]`, 'gu');
/** Finds a character that ghostty stores apart from the cells, in what it is given to write. */
export const JOINS = new RegExp(`[${JOINING}]`, 'u');
const IS_PLAIN = new RegExp(`^(?!${STAND_IN}).$`, 'u');
/** The start of an escape code that the output ends in; of a title only its first two characters, however long it is. */
const OPEN_CODE = /^\x1b(?:\[[0-?]*[ -/]*$|[ -/]*$|[\]P^_X](?=[^\x07]*$))/;
/** A character that wants more: after a joiner, or a Korean syllable without its last consonant, which joins no stand-in. */
const GOES_ON = /[\u200d\u1160-\u11a7\ud7b0-\ud7c6]$/;
const LAST_CHARACTER = new RegExp(`${BASE}${JOINED}*$`, 'u');
/** Longer than any character that a program prints in earnest, and quick to look through after each write. */
const LONGEST = 32;

/** What puts stand-ins into one terminal's output. */
export interface ClusterWriter {
  /** The output with stand-ins for the clusters. */
  write(output: string): string;
  /** The escape code that the output so far ends in the middle of, or nothing. Of a title, how it starts. */
  unfinished(): string;
  /**
   * How many characters so far went to ghostty for it to join: an accent that came in a write after its letter, a
   * cluster too long to lay out, and any once the stand-ins are used up.
   */
  leftOver(): number;
}

/** The stand-ins of a page. Every terminal in it may use the same ones. */
export interface Clusters {
  /** The way into one terminal, for its output in the order it comes. */
  writer(): ClusterWriter;
  /** Text of the grid with every stand-in changed back. */
  restore(text: string): string;
  /** The text of a cell that ghostty joined itself, as a stand-in where it can have one. */
  standIn(cell: string): string;
}

/**
 * `layOut` is what ghostty makes of a piece of text, cell by cell, or undefined when it doesn't fit in a row. It alone
 * knows which code points it joins and how wide the result is, and it is asked once for each cluster.
 */
export function clusterTable(layOut: (text: string) => LaidOut[] | undefined): Clusters {
  const written = new Map<string, string>();
  const clusters = new Map<string, string>();
  const standIns = new Map<string, string>();
  const next: Record<number, number> = { 1: STAND_INS[1].from, 2: STAND_INS[2].from };

  const standInFor = ({ text, width }: LaidOut): string => {
    const known = standIns.get(text);
    if (known) return known;
    const { to } = STAND_INS[width === 2 ? 2 : 1];
    // A page that has shown tens of thousands of different ones leaves the rest to ghostty.
    if (next[width] > to) return text;
    const standIn = String.fromCodePoint(next[width]++);
    standIns.set(text, standIn);
    clusters.set(standIn, text);
    return standIn;
  };
  const write = (found: string): string => {
    let packed = written.get(found);
    if (packed === undefined) {
      const cells = layOut(found) ?? [];
      packed = cells.map((cell) => (IS_PLAIN.test(cell.text) ? cell.text : standInFor(cell))).join('') || found;
      written.set(found, packed);
    }
    return packed;
  };

  const restore = (text: string): string => {
    // Nearly every text is one character, and drawn on every frame.
    if ((text.codePointAt(0) ?? 0) < FIRST_STAND_IN && text.length <= 2) return text;
    return text.replace(EVERY_STAND_IN, (standIn) => clusters.get(standIn) ?? standIn);
  };

  return {
    writer() {
      /** What the output so far ends in, which the next may go on with: an open escape code, or a character. */
      let before = '';
      let leftOver = 0;
      const written = (output: string): string => {
        const whole = before + output;
        const start = before.length;
        const lastCode = whole.slice(Math.max(0, whole.lastIndexOf('\x1b')));
        before = OPEN_CODE.exec(lastCode)?.[0] ?? LAST_CHARACTER.exec(whole.slice(-LONGEST))?.[0] ?? '';
        if (!ANY.test(output)) return output;
        const packed = whole.replace(CODES_AND_CLUSTERS, (match, cluster: string | undefined, at: number) => {
          // One that was cut in two is left to ghostty, which joins the halves. There are few of them. Only an emoji cut
          // where it was whole already (👩‍👩 of a family) can't be known for half: the rest comes to stand beside it.
          const cut = at < start || (at + match.length === whole.length && GOES_ON.test(match));
          return cluster === undefined || cut ? match : write(cluster);
        });
        const added = packed.slice(start);
        leftOver += added.match(EVERY_JOINING)?.length ?? 0;
        return added;
      };
      return {
        write: written,
        unfinished: () => (before.startsWith('\x1b') ? before : ''),
        leftOver: () => leftOver,
      };
    },
    restore,
    standIn: (cell) => write(restore(cell)),
  };
}
