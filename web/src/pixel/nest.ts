/**
 * A quail's nest: a shallow bowl of woven twigs with a dark hollow, a lit lip, ends poking out of the rim, and one of
 * the bird's feathers tucked in. It is drawn in two layers on one 48 by 20 grid so an egg can sit in it: NEST_BACK is
 * the far rim and the hollow, NEST_FRONT the near wall, which is painted over the egg's lower end. Drawn together
 * they are the empty nest.
 *
 * A row is a string of palette characters; '.' is see-through. a to e are the twigs from lit straw to the dark gap
 * between two of them, o and m the hollow and its lining, v the feather.
 */
export const NEST_BACK = [
  '....................ddd.............c...........',
  '..........ccccccccecccbbcecccccebccc............',
  '........becbeddeooooooooooooooooddebccbe........',
  'cc...ccdeoooooooooooooooooooooooooooooobebc....c',
  '..ceddoooooooooooooooooooooooooooooooooooodeecc.',
  'ddddeooooooooooooooooooooooooooooooooooooooebd..',
  '......mmoommmmoommmmoooommoooommmmoooooooo...ddd',
  '.........ooommmmoooooooooommoooooommmmm.........',
  '..............mmmmmmmmmmoommoooomm..............',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '................................................',
];

/** The near wall of the nest: what hides the lower end of an egg sitting in it. */
export const NEST_FRONT = [
  '................................................',
  '................................................',
  '................................................',
  '................................................',
  '........................................v.......',
  '.......................................v........',
  '..cccc................................v...cecc..',
  '..decbaaa..............................abbbecd..',
  '..bdddcaeaaaba....................aaaaeaacdddb..',
  '..cbbbddedababeabbaaebaaaaeaaeaaeaaaabddddbbec..',
  'ccccccaabbedddddddbababaaaeaaaadddddeebbbbccec..',
  '...cccccaacbbbebbbbbbebbbeaaabbebbbbbeeecccccc..',
  '....ddecccaaccccccccceccceccccaaaccccccceedd....',
  '..dddbdddddeececceccbbbccccccceccaaacdddddb.....',
  '......bbbebddeeddbbbddedddddddddddedabbebbddd...',
  '.......ddedccccecceccecccccecccccecccdded....d..',
  '.........ddddddeddeddeeeeeeeddddddddded.........',
  '...........ddedddddeddeddedddddddeddd...........',
  '.........ddd...deeddddeeeeddddeee....dd.........',
  '.......................................d........',
];

/** The nest's grid: 48 art pixels wide. */
export const NEST_W = NEST_BACK[0].length;
/** The nest's grid: 20 art pixels tall. */
export const NEST_H = NEST_BACK.length;

/** The whole nest on one grid, the near wall over the far rim: the empty nest, for a place with nothing in it yet. */
export const NEST = NEST_BACK.map((row, y) =>
  Array.from(row, (ch, x) => (NEST_FRONT[y][x] === '.' ? ch : NEST_FRONT[y][x])).join(''),
);

/**
 * Where an egg (src/art/egg.ts, 14 by 16) sits in the nest, in art pixels from the nest's top left corner: centred
 * over the hollow, and standing `up` rows above the grid, so the near wall covers its lowest rows. The stylesheet
 * places the egg with these numbers, and test/web-nest.test.ts holds the two together.
 */
export const NEST_EGG = { x: 17, up: 5 };

/** The nest on a dark page: warm straw, so it sits beside the bird's peach bill and legs, with a dusk-purple hollow. */
export const NEST_DARK: Record<string, string> = {
  a: '#f6d7a0', // lit straw on the lip
  b: '#e0b071',
  c: '#bd8a50',
  d: '#946638',
  e: '#6b4627', // the gap where one twig ends
  o: '#3a2a35', // the hollow
  m: '#57404a', // lining on the hollow's floor
  v: '#c4b5fd', // a feather: the bird's crown
};
/** The nest on a light page: the same straw a step deeper, so it holds against white. */
export const NEST_LIGHT: Record<string, string> = {
  a: '#f3cf97',
  b: '#dca561',
  c: '#b97f40',
  d: '#93602a',
  e: '#70451c',
  o: '#5a3d33',
  m: '#7a5644',
  v: '#a78bfa',
};
