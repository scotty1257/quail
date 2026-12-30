import { type EggColours, PROJECT_SHELLS } from './palette';

/**
 * How a project's egg looks when its owner chose it (the Projects page's Customize egg…): names from the fixed sets
 * below, and a seed for where the markings fall. It draws nothing (lookEgg does), so the engine and the app, which
 * only keep a look, can read one without the art.
 */

/**
 * The shells, in the order they are offered. The first five are those of the automatic eggs (projectEgg), in its order.
 * As there, each has a shade darker than the light theme's card and lighter than the dark one's.
 */
export const SHELLS = [
  { id: 'cream', label: 'Cream', ...PROJECT_SHELLS[0] },
  { id: 'olive', label: 'Olive', ...PROJECT_SHELLS[1] },
  { id: 'sage', label: 'Sage', ...PROJECT_SHELLS[2] },
  { id: 'grey', label: 'Grey', ...PROJECT_SHELLS[3] },
  { id: 'tan', label: 'Tan', ...PROJECT_SHELLS[4] },
  { id: 'butter', label: 'Butter', shell: '#f0d070', shade: '#665224', shine: '#fffbe6' },
  { id: 'rose', label: 'Rose', shell: '#eeb0b4', shade: '#6b454b', shine: '#fff4f4' },
  { id: 'clay', label: 'Clay', shell: '#dc8d6c', shade: '#6b3e2e', shine: '#ffeadf' },
  { id: 'sky', label: 'Sky', shell: '#9cc6ec', shade: '#3b526c', shine: '#f3faff' },
  { id: 'lilac', label: 'Lilac', shell: '#c6aee6', shade: '#54466e', shine: '#faf5ff' },
] as const;

/** The colours of the markings. All are dark, since every shell is light. */
export const MARKS = [
  { id: 'umber', label: 'Umber', colour: '#4a3226' },
  { id: 'charcoal', label: 'Charcoal', colour: '#2f3036' },
  { id: 'rust', label: 'Rust', colour: '#8c2f17' },
  { id: 'moss', label: 'Moss', colour: '#3c5a1e' },
  { id: 'navy', label: 'Navy', colour: '#22407a' },
  { id: 'plum', label: 'Plum', colour: '#6b2260' },
] as const;

export const PATTERNS = [
  { id: 'speckles', label: 'Speckles' },
  { id: 'blotches', label: 'Blotches' },
  { id: 'bands', label: 'Bands' },
  { id: 'zigzag', label: 'Zigzag' },
  { id: 'plain', label: 'Plain' },
] as const;

export type ShellId = (typeof SHELLS)[number]['id'];
export type MarksId = (typeof MARKS)[number]['id'];
export type PatternId = (typeof PATTERNS)[number]['id'];

/** An egg somebody chose. `seed` arranges the markings; a plain egg has none and keeps its seed for another pattern. */
export interface EggLook {
  shell: ShellId;
  marks: MarksId;
  pattern: PatternId;
  seed: number;
}

/** One more than the largest seed: seeds are what eggSeed gives, whole and unsigned in 32 bits. */
export const SEEDS = 2 ** 32;

const holds = (set: readonly { id: string }[], id: unknown) => set.some((one) => one.id === id);

/**
 * The look `value` holds, or undefined when it is none: it comes from a file, a database or a page, and may be damaged
 * or name a colour only a newer quail has. Only a look's own fields are kept.
 */
export function asEggLook(value: unknown): EggLook | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { shell, marks, pattern, seed } = value as Record<string, unknown>;
  if (!holds(SHELLS, shell) || !holds(MARKS, marks) || !holds(PATTERNS, pattern)) return undefined;
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed >= SEEDS) return undefined;
  return { shell, marks, pattern, seed } as EggLook;
}

/** A look drawn by lot, in another shell than `not` has, so that it is always seen to change. */
export function randomLook(not: EggLook, random: () => number = Math.random): EggLook {
  const oneOf = <T>(set: readonly T[]): T => set[Math.floor(random() * set.length)];
  return {
    shell: oneOf(SHELLS.filter((s) => s.id !== not.shell)).id,
    marks: oneOf(MARKS).id,
    pattern: oneOf(PATTERNS).id,
    seed: Math.floor(random() * SEEDS),
  };
}

/** The markings nearest to those of each automatic shell. */
const NEAREST_MARKS: readonly MarksId[] = ['umber', 'moss', 'charcoal', 'charcoal', 'rust'];

/** The choices nearest to the automatic egg of this seed (projectEgg), from which its owner goes on. */
export function automaticLook(seed: number): EggLook {
  const nth = seed % PROJECT_SHELLS.length;
  return { shell: SHELLS[nth].id, marks: NEAREST_MARKS[nth], pattern: 'speckles', seed };
}

/** The colours to paint a look in. */
export function lookColours({ shell, marks }: EggLook): EggColours {
  const { shell: base, shade, shine } = SHELLS.find((s) => s.id === shell) ?? SHELLS[0];
  return { shell: base, shade, shine, spot: (MARKS.find((m) => m.id === marks) ?? MARKS[0]).colour };
}
