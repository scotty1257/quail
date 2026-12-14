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
