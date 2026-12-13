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

/** The shading steps the larger grid adds, by theme: each a step lighter or darker than one of the small sprite's feathers. */
const SHADES_DARK: Record<string, string> = {
  K: '#c026d3', // plume, underside
  H: '#a78bfa', // nape
  n: '#ddd3ff', // crown, lit
  i: '#f5f0ff', // glint in the eye
  a: '#f59e42', // lower bill
  C: '#b3c0fb', // breast, lit
  D: '#7385e6', // breast, where it meets the back
  j: '#a79cec', // back, lit
  G: '#6d5bd0', // under the tail
  p: '#f2a3c4', // belly, shaded
  T: '#5747b8', // tail, underside
};
const SHADES_LIGHT: Record<string, string> = {
  K: '#9c1cae',
  H: '#8a6cf0',
  n: '#c3b0fd',
  i: '#ffffff',
  a: '#d95f0a',
  C: '#8d9cf6',
  D: '#5265d8',
  j: '#9788e8',
  G: '#5b4bb8',
  p: '#f187bd',
  T: '#49399c',
};

/**
 * The quail's colours on a dark page: the small sprite's feathers and the shading steps. On a light page the belly's
 * scales are a softer pink than the small sprite's, which at this size read as spots.
 */
export const QUAIL_DARK: Record<string, string> = { ...FEATHERS_DARK, ...SHADES_DARK };
/** The quail's colours on a light page. */
export const QUAIL_LIGHT: Record<string, string> = { ...FEATHERS_LIGHT, ...SHADES_LIGHT, S: '#e5539a' };
