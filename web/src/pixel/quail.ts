import { mix } from '../../../src/art/colour';
import { FEATHERS_DARK, FEATHERS_LIGHT } from '../../../src/art/sprite';

/**
 * Home's quail: the terminal's bird (src/art/sprite.ts) drawn again for a grid twice as fine, 40 by 32, not that
 * sprite scaled up. It faces right like the small one and has the same parts in the same colours, with room for what
 * 20 by 16 could not hold: the plume curling forward over the bill, an eye with a glint, the white bib round the black
 * throat, light on the crown, back and breast, shade under the tail, and the belly's scales as a lattice.
 *
 * A row is a string of palette characters; '.' is see-through. Lower-case letters are the small sprite's own (k
 * plume, h crown, w white, e eye, f throat, b bill, g back, z flank streak, s belly, t tail, l legs, and B the
 * breast, S a belly scale); the others are a lighter or darker step of one of them (see the palettes).
 */
export const QUAIL = [
  '.............................kkkk.......',
  '...........................kkkkkkkk.....',
  '..........................kkkkkkkkkk....',
  '.........................kK..Kkkkkkk....',
  '.........................kK....KKKK.....',
  '.........................nkKnnhh........',
  '.......................hnnnnnnhhhh......',
  '......................hwwwwwwwwwwwh.....',
  '.....................Hhhhhhhhhhhhhh.....',
  '.....................Hhhhhhhhiehhhh.....',
  '....................HHhhhhhhheehhhbb....',
  '....................Hhhhhhhhhhhhhbbbb...',
  '....................Hhhhhhwwfffffaaa....',
  '....................Hhhhhwwfffffff......',
  '.............jjjjjjHHhhhwwffffffff......',
  '..........gjjjjjjjgghhhhwwwffffffw......',
  '........gjjjjjggggggghhhwwwwwwwwwwC.....',
  '......gjjjjgggggggggggDBBBBBBCCCCBBB....',
  '.....gjjggzggggggggggDBBBBBCCCCCCBBBB...',
  '....gjgggggzgggzggggDBBBBBBBCCCCBBBBB...',
  '.ttgggggggggzgggzgggDBBBBBBBBBBBBBBBB...',
  'ttttgggzgggggggggzgDDBBBBBBBBBBBBBBBD...',
  'TTtttgggzgggzgggggssSsssSsssSsssSsDD....',
  '..TTTggggzgggzgggpspspspspspspspsp......',
  '.....GGGGGGGGGzGssSsssSsssSsssSss.......',
  '......GGGGGGGGGpspspspspspspspsp........',
  '........GGGGGGGsSsssSsssSsssSss.........',
  '...........GGGGppppppppppppppp..........',
  '.................pSpppSpppSp............',
  '...................l.....l..............',
  '...................l.....l..............',
  '..................lll...lll.............',
];

/** The quail's grid: 40 art pixels wide. */
export const QUAIL_W = QUAIL[0].length;
/** The quail's grid: 32 art pixels tall. */
export const QUAIL_H = QUAIL.length;

/** The head, from the plume to the throat: these rows, from this column on. It moves by itself when quail pecks. */
const HEAD = { rows: 15, from: 19 };

const isHead = (x: number, y: number): boolean => y < HEAD.rows && x >= HEAD.from;
const only = (keep: (x: number, y: number) => boolean): string[] =>
  QUAIL.map((row, y) => [...row].map((ch, x) => (keep(x, y) ? ch : '.')).join(''));

/** The quail in two drawings on one grid, so the head can peck over a body that stands still. */
export const QUAIL_HEAD = only(isHead);
export const QUAIL_BODY = only((x, y) => !isHead(x, y));

/** The rows of the body a sleeping quail shows (its legs are under it), and how far it and its head sink. */
const ASLEEP = { body: { from: 14, to: 28, sinks: 3 }, head: { to: 15, sinks: 8 } };

/** The quail asleep: sitting on its legs on the line it stood on, the head sunk into the breast, the eye shut. */
export const QUAIL_ASLEEP: string[] = (() => {
  const grid = QUAIL.map(() => Array.from({ length: QUAIL_W }, () => '.'));
  const { body, head } = ASLEEP;
  for (let y = body.from; y <= body.to; y++)
    for (let x = 0; x < QUAIL_W; x++) if (y > head.to + 1 || x < HEAD.from) grid[y + body.sinks][x] = QUAIL[y][x];
  for (let y = 0; y <= head.to; y++)
    for (let x = HEAD.from; x < QUAIL_W; x++) if (QUAIL[y][x] !== '.') grid[y + head.sinks][x] = QUAIL[y][x];
  // The eye is two rows of two: its upper row closes over, and the lower one is the shut lid.
  const lid = QUAIL.findLastIndex((row) => row.includes('e')) + head.sinks;
  return grid.map((row, y) => row.map((ch) => ('ei'.includes(ch) ? (y === lid ? 'f' : 'h') : ch)).join(''));
})();

/**
 * The shading steps the larger grid adds, each a fifth of the way from one of the small sprite's feathers to white
 * (lit) or black (shaded), so they follow the feathers into any theme.
 */
export function shades(feathers: Record<string, string>): Record<string, string> {
  const lit = (c: string) => mix(c, '#ffffff', 0.2);
  const shaded = (c: string) => mix(c, '#000000', 0.2);
  return {
    K: shaded(feathers.k), // plume, underside
    H: shaded(feathers.h), // nape
    n: lit(feathers.h), // crown, lit
    i: feathers.w, // glint in the eye
    a: shaded(feathers.b), // lower bill
    C: lit(feathers.B), // breast, lit
    D: shaded(feathers.B), // breast, where it meets the back
    j: lit(feathers.g), // back, lit
    G: shaded(feathers.g), // under the tail
    p: shaded(feathers.s), // belly, shaded
    T: shaded(feathers.t), // tail, underside
  };
}

/** The quail's colours on a dark page: the small sprite's feathers and the shading steps. */
export const QUAIL_DARK: Record<string, string> = { ...FEATHERS_DARK, ...shades(FEATHERS_DARK) };
/** The quail's colours on a light page. */
export const QUAIL_LIGHT: Record<string, string> = { ...FEATHERS_LIGHT, ...shades(FEATHERS_LIGHT) };
