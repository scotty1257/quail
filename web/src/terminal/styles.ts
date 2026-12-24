import { LINK_START } from './codes';

/**
 * Whether a terminal's output may outgrow a page. ghostty keeps rows in pages of some hundreds, each with room for 103
 * styles (a style is a cell's colours and its bold, underline and so on), for some hundreds of accents and the like
 * (clusters.ts) and for a few linked cells. A page that needs more is moved to a bigger block of memory, and that is
 * where the library goes wrong (memory.ts, rewrap.ts). Output that stays below never gets there.
 */

/** How many styles, or accents, a terminal may have had and still be sure that no page had to hold more than its room. */
const FEW = 80;

const LINKED = LINK_START.slice(0, 5);
const STYLE_CODE = /\x1b\[([\d;:]*)m/g;

/** The parts of a style, by the codes that set each; the part of a colour is set by a code with more numbers too. */
const PARTS: Record<string, readonly number[]> = {
  color: [...range(30, 37), ...range(90, 97), 38],
  background: [...range(40, 47), ...range(100, 107), 48],
  lineColor: [58],
  bold: [1],
  faint: [2],
  italic: [3],
  underline: [4, 21],
  blink: [5, 6],
  inverse: [7],
  invisible: [8],
  strikethrough: [9],
  overline: [53],
};
const PART_OF = new Map(Object.entries(PARTS).flatMap(([part, codes]) => codes.map((code) => [code, part] as const)));
/** The codes that take parts of a style back. */
const ENDS = new Map<number, readonly string[]>([
  [22, ['bold', 'faint']],
  [23, ['italic']],
  [24, ['underline']],
  [25, ['blink']],
  [27, ['inverse']],
  [28, ['invisible']],
  [29, ['strikethrough']],
  [39, ['color']],
  [49, ['background']],
  [55, ['overline']],
  [59, ['lineColor']],
]);

type Style = Readonly<Record<string, string>>;

/**
 * Follows one terminal's output, which must come with its codes whole (wholeCodes): the function returned says after
 * each piece whether a page may have outgrown its room. `leftOver` is how many accents and the like ghostty has got so
 * far (ClusterWriter). Once a page may have, it always may: the rows stay.
 */
export function outgrowth(): (output: string, leftOver: number) => boolean {
  let may = false;
  let style: Style = {};
  let name = '';
  const seen = new Map<string, Style>([[name, style]]);
  /** What a code made of a style before, since programs use the same few again and again. */
  const known = new Map<string, string>();

  const follow = (code: string) => {
    const step = `${name} ${code}`;
    let next = known.get(step);
    if (next === undefined) {
      style = styleAfter(style, code);
      next = Object.keys(style)
        .sort()
        .map((part) => `${part}=${style[part]}`)
        .join();
      seen.set(next, style);
      known.set(step, next);
    }
    name = next;
    style = seen.get(name) ?? {};
  };

  return (output, leftOver) => {
    if (leftOver > FEW) may = true;
    if (may || !output.includes('\x1b')) return may;
    if (output.includes(LINKED)) may = true;
    for (const [, code] of output.matchAll(STYLE_CODE)) {
      follow(code);
      if (seen.size > FEW) may = true;
      if (may) break;
    }
    if (may) {
      seen.clear();
      known.clear();
    }
    return may;
  };
}

/** The style that `ESC [ code m` makes of another. */
export function styleAfter(style: Style, code: string): Style {
  const next: Record<string, string> = { ...style };
  const numbers = code.split(';');
  for (let i = 0; i < numbers.length; i++) {
    // `4:3` and `38:2::1:2:3` say all of it in one.
    const n = Number.parseInt(numbers[i], 10) || 0;
    if (n === 0) for (const part of Object.keys(next)) delete next[part];
    for (const part of ENDS.get(n) ?? []) delete next[part];
    const part = PART_OF.get(n);
    if (!part) continue;
    // After 38, 48 or 58 come `5;n` or `2;r;g;b`.
    const more = numbers[i] !== String(n) || ![38, 48, 58].includes(n) ? 0 : numbers[i + 1] === '5' ? 2 : 4;
    next[part] = numbers.slice(i, i + 1 + more).join(';');
    i += more;
  }
  return next;
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}
