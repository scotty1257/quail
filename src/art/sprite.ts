/** The header quail and the "quail" wordmark as pixel grids, shared by the terminal banner and the browser. */

/** The quail, facing right: topknot, white brow, black throat, blue breast, streaked flank, scaled belly. */
export const SPRITE = [
  '............kk......',
  '...........kkkk.....',
  '..........k.kkk.....',
  '..........k.........',
  '.........hhhhhh.....',
  '........hwwwwwwh....',
  '........hhhhhehhb...',
  '........hhhwwfffbb..',
  '......gggghwfffw....',
  '....ggggggggwwwBB...',
  '..ggzgggzggBBBBBBB..',
  'tgggggzgggzBBBBBBB..',
  '.tgzgggzggsSssSssB..',
  '..ggggggssSssSssS...',
  '....gggggsssSsss....',
  '.......l....l.......',
];
export const SPRITE_W = SPRITE[0].length;

export const FEATHERS_DARK: Record<string, string> = {
  k: '#6b584a', // topknot
  h: '#9a8572', // crown
  w: '#f4efe6', // brow and throat ring
  e: '#0f0d0c', // eye
  f: '#0f0d0c', // throat
  b: '#8a7a6c', // beak
  B: '#9aabc3', // breast
  g: '#7d90ad', // back and flank
  z: '#d5dde8', // flank streaks
  s: '#e9dcc4', // belly
  S: '#c0673f', // belly scales
  t: '#5d6d86', // tail
  l: '#8a7a6c', // legs
};
export const FEATHERS_LIGHT: Record<string, string> = {
  k: '#2e2622',
  h: '#7d6b5b',
  w: '#fbf8f2',
  e: '#1b1614',
  f: '#1b1614',
  b: '#3a302a',
  B: '#7f90a8',
  g: '#5f7290',
  z: '#c8d2df',
  s: '#efe3cc',
  S: '#9a4b2c',
  t: '#44536a',
  l: '#3a302a',
};

/** "quail" in a bold pixel font, ten pixels tall: ascenders on rows 0–2, x-height 3–7, the q's tail 8–9. */
export const GLYPHS: Record<string, string[]> = {
  q: ['.....', '.....', '.....', '.####', '##.##', '##.##', '##.##', '.####', '...##', '...##'],
  u: ['.....', '.....', '.....', '##.##', '##.##', '##.##', '##.##', '.####', '.....', '.....'],
  a: ['.....', '.....', '.....', '.###.', '...##', '.####', '##.##', '.####', '.....', '.....'],
  i: ['..', '##', '..', '##', '##', '##', '##', '##', '..', '..'],
  l: ['##.', '##.', '##.', '##.', '##.', '##.', '##.', '.##', '...', '...'],
};
export const WORDMARK = GLYPHS.q.map((_, y) => [...'quail'].map((ch) => GLYPHS[ch][y]).join('.'));
export const WORDMARK_W = WORDMARK[0].length;

/**
 * The horizontal runs of consecutive identical characters in each row, skipping '.', in row order then left to
 * right. The browser draws one SVG rect per run instead of one per pixel.
 */
export function pixelRuns(rows: string[]): { x: number; y: number; w: number; ch: string }[] {
  const runs: { x: number; y: number; w: number; ch: string }[] = [];
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const ch = row[x];
      let w = 1;
      while (x + w < row.length && row[x + w] === ch) w++;
      if (ch !== '.') runs.push({ x, y, w, ch });
      x += w;
    }
  });
  return runs;
}
