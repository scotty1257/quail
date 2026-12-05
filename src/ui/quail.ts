import chalk from 'chalk';
import stringWidth from 'string-width';
import { EGG_W, eggAngle, eggPixels } from './egg';
import { colorAt, twilight } from './gradient';
import { displayWidth, truncateEnd as fit, truncateStart as fitStart, graphemes } from './graphemes';
import { look, theme } from './theme';

/**
 * The header: a floating card with a diagonal gradient, a pixel-art California quail and a pixel "quail" wordmark.
 *
 * Everything is drawn on a pixel canvas two pixels per character row and printed with half blocks (▀ ▄), so the
 * pixels come out roughly square. Text lines are laid over the card afterwards, a character per cell.
 */

/** The quail, facing right: topknot, white brow, black throat, blue breast, streaked flank, scaled belly. */
const SPRITE = [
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
const SPRITE_W = SPRITE[0].length;

const FEATHERS_DARK: Record<string, string> = {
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
const FEATHERS_LIGHT: Record<string, string> = {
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
const GLYPHS: Record<string, string[]> = {
  q: ['.....', '.....', '.....', '.####', '##.##', '##.##', '##.##', '.####', '...##', '...##'],
  u: ['.....', '.....', '.....', '##.##', '##.##', '##.##', '##.##', '.####', '.....', '.....'],
  a: ['.....', '.....', '.....', '.###.', '...##', '.####', '##.##', '.####', '.....', '.....'],
  i: ['..', '##', '..', '##', '##', '##', '##', '##', '..', '..'],
  l: ['##.', '##.', '##.', '##.', '##.', '##.', '##.', '.##', '...', '...'],
};
const WORDMARK = GLYPHS.q.map((_, y) => [...'quail'].map((ch) => GLYPHS[ch][y]).join('.'));
const WORDMARK_W = WORDMARK[0].length;

/** Card rows: a half-row edge, eight rows of content, a half-row edge. */
const ROWS = 10;
const PAD = 3;
const GAP = 4;

export interface BannerInfo {
  version: string;
  /** Shown as a coloured label: "code", "assistant", "ask". */
  mode: string;
  model: string;
  cwd: string;
  tip?: string;
  /** The card's width in columns (the caller leaves room for its margins). */
  width: number;
  /** The egg's animation frame (see egg.ts); 0, the default, is a still three-quarter view. */
  frame?: number;
}

interface Cell {
  ch: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
}

/** The header card as printable rows, each exactly `width` columns wide (or fewer when it doesn't fit at all). */
export function bannerRows(o: BannerInfo): string[] {
  const W = Math.max(0, Math.floor(o.width));
  if (W < 30) return plainRows(o);
  // A gradient background needs at least 256 colours; without them the card is left out and only the art drawn.
  const filled = chalk.level >= 2;
  const withSprite = W >= PAD + SPRITE_W + GAP + WORDMARK_W + 2;
  const textCol = withSprite ? PAD + SPRITE_W + GAP : PAD;
  const H = ROWS * 2;
  const version = `v${o.version}`;
  const besideMark = textCol + WORDMARK_W + 2;
  // The egg sits at the right edge, inside the same two-column margin as the text, and only when the wordmark and
  // version still fit beside it. Without colour it would be a still blob, so it is left out.
  const eggCol = W - 2 - EGG_W;
  const withEgg = chalk.level > 0 && besideMark + stringWidth(version) <= eggCol;
  // Text stops before the egg: its grid's first column is always empty, which leaves a column of gap.
  const right = withEgg ? eggCol : W - 2;

  // ── pixels ──
  const px: (string | undefined)[][] = Array.from({ length: H }, () => Array<string | undefined>(W).fill(undefined));
  const card = [theme.card1, theme.card2, theme.card3];
  // Both pixels of a character row share a colour, so the card is plain background cells (no seams between halves).
  const cardAt = (x: number, y: number) => colorAt(card, (x / (W - 1)) * 0.8 + ((y - (y % 2)) / (H - 2)) * 0.2);
  if (filled)
    for (let y = 1; y < H - 1; y++)
      for (let x = 0; x < W; x++) {
        // Round the corners off by a pixel.
        if ((y === 1 || y === H - 2) && (x === 0 || x === W - 1)) continue;
        px[y][x] = cardAt(x, y);
      }
  if (withSprite) {
    const feathers = look.light ? FEATHERS_LIGHT : FEATHERS_DARK;
    SPRITE.forEach((row, y) => {
      [...row].forEach((ch, x) => {
        if (ch !== '.') px[2 + y][PAD + x] = feathers[ch];
      });
    });
  }
  if (withEgg)
    eggPixels(eggAngle(o.frame ?? 0), look.light).forEach((row, y) => {
      row.forEach((colour, x) => {
        if (colour) px[2 + y][eggCol + x] = colour;
      });
    });
  const sky = twilight();
  WORDMARK.forEach((row, y) => {
    [...row].forEach((ch, x) => {
      if (ch === '#') px[2 + y][textCol + x] = colorAt(sky, x / (WORDMARK_W - 1));
    });
  });

  // ── pixels → half-block cells ──
  const cells: Cell[][] = Array.from({ length: ROWS }, (_, r) =>
    Array.from({ length: W }, (_, x): Cell => {
      const top = px[2 * r][x];
      const bottom = px[2 * r + 1][x];
      if (!top && !bottom) return { ch: ' ' };
      if (!top) return { ch: '▄', fg: bottom };
      if (!bottom) return { ch: '▀', fg: top };
      return top === bottom ? { ch: ' ', bg: top } : { ch: '▀', fg: top, bg: bottom };
    }),
  );

  // ── text over the card ──
  const room = right - textCol;
  const put = (r: number, col: number, text: string, fg: string, bold = false) => {
    let x = col;
    // A cell per grapheme, so a combining accent stays on its letter and an emoji with a skin tone stays whole.
    for (const ch of graphemes(text)) {
      const w = stringWidth(ch);
      if (w === 0 || x + w > W) continue;
      cells[r][x] = { ch, fg, bg: px[2 * r][x], bold };
      if (w === 2) cells[r][x + 1] = { ch: '' };
      x += w;
    }
    return x;
  };
  if (besideMark + stringWidth(version) <= right) put(4, besideMark, version, theme.faint);
  let x = put(6, textCol, fit(o.mode, room), theme.accent2, true);
  if (o.model) {
    x = put(6, x, ' · ', theme.faint);
    x = put(6, x, fit(o.model, right - x), theme.cream);
  }
  if (besideMark + stringWidth(version) > right && x + 3 + stringWidth(version) <= right)
    put(6, x, ` · ${version}`, theme.faint);
  put(7, textCol, fitStart(o.cwd, room), theme.muted);
  if (o.tip) put(8, textCol, fit(o.tip, room), theme.faint);

  return cells.map(paint);
}

/** A row of cells as ANSI text, one escape per run of same-styled cells. */
function paint(row: Cell[]): string {
  let out = '';
  let run = '';
  let style: Cell | undefined;
  const flush = () => {
    if (!run || !style) return;
    let c = chalk;
    if (style.fg) c = c.hex(style.fg);
    if (style.bg) c = c.bgHex(style.bg);
    if (style.bold) c = c.bold;
    out += style.fg || style.bg || style.bold ? c(run) : run;
    run = '';
  };
  for (const cell of row) {
    if (!cell.ch) continue; // the right half of a wide character
    if (!style || style.fg !== cell.fg || style.bg !== cell.bg || style.bold !== cell.bold) {
      flush();
      style = cell;
    }
    run += cell.ch;
  }
  flush();
  return out;
}

/** Narrow terminals: the name and details as plain lines. */
function plainRows(o: BannerInfo): string[] {
  const w = Math.max(10, o.width);
  return [
    chalk.bold.hex(theme.accent)('quail') + chalk.hex(theme.faint)(` v${o.version}`),
    chalk.hex(theme.accent2)(o.mode) +
      (o.model
        ? chalk.hex(theme.faint)(' · ') + chalk.hex(theme.cream)(fit(o.model, w - displayWidth(o.mode) - 3))
        : ''),
    chalk.hex(theme.muted)(fitStart(o.cwd, w)),
  ];
}
