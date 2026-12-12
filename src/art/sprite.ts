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
  k: '#e879f9', // topknot
  h: '#c4b5fd', // crown
  w: '#f5f0ff', // brow and throat ring
  e: '#1e1530', // eye
  f: '#1e1530', // throat
  b: '#fdba74', // beak
  B: '#93a4f8', // breast
  g: '#8b7fd8', // back and flank
  z: '#e0d7ff', // flank streaks
  s: '#f9c4d8', // belly
  S: '#f472b6', // belly scales
  t: '#6d5bd0', // tail
  l: '#fdba74', // legs
};
export const FEATHERS_LIGHT: Record<string, string> = {
  k: '#c026d3',
  h: '#a78bfa',
  w: '#ffffff',
  e: '#1e1530',
  f: '#1e1530',
  b: '#f97316',
  B: '#6b7ff0',
  g: '#7c6bd6',
  z: '#ede9fe',
  s: '#f9a8d4',
  S: '#db2777',
  t: '#5b4bb8',
  l: '#f97316',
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
