import { describe, expect, it } from 'vitest';
import { eggPixels, eggSeed, lookEgg, projectEgg } from '../src/art/egg';
import { asEggLook, automaticLook, type EggLook, MARKS, PATTERNS, randomLook, SEEDS, SHELLS } from '../src/art/egglook';
import { contrast, THEMES, token } from './css';

/* The eggs an owner chooses for a project: a fixed set of shells, markings and patterns, and a seed. */

const LOOK: EggLook = { shell: 'sky', marks: 'navy', pattern: 'bands', seed: 7 };
const CARD = token('color-background-surface');
const SEED_SAMPLE = Array.from({ length: 6 }, (_, i) => eggSeed(`/w/${i}`));

type Pixels = ReturnType<typeof lookEgg>;
const filled = (pixels: Pixels) => pixels.map((row) => row.map(Boolean));
const flat = (pixels: Pixels) => pixels.flat().filter((c) => c !== undefined);
const rim = (pixels: Pixels) =>
  pixels.flatMap((row, y) =>
    row.filter((c, x) => c && [row[x - 1], row[x + 1], pixels[y - 1]?.[x], pixels[y + 1]?.[x]].some((near) => !near)),
  ) as string[];

describe('a look that was saved', () => {
  it('is read back for every choice, with nothing else that came along', () => {
    for (const { id: shell } of SHELLS)
      for (const { id: marks } of MARKS)
        for (const { id: pattern } of PATTERNS) {
          const look = { shell, marks, pattern, seed: SEEDS - 1 };
          expect(asEggLook({ ...look, more: 1 })).toEqual(look);
        }
  });

  it('is none when anything in it is not a choice', () => {
    const seeds = [-1, 1.5, Number.NaN, SEEDS, '7', undefined];
    const names = ['pink', '__proto__', 0, null, undefined];
    const damaged = [
      ...seeds.map((seed) => ({ ...LOOK, seed })),
      ...names.flatMap((name) => [
        { ...LOOK, shell: name },
        { ...LOOK, marks: name },
        { ...LOOK, pattern: name },
      ]),
    ];
    for (const value of [undefined, null, 'sky', 3, [], {}, ...damaged]) expect(asEggLook(value)).toBeUndefined();
  });
});

describe('a look drawn by lot', () => {
  it('is one that can be saved, and never the egg that was there', () => {
    for (const { id: shell } of SHELLS)
      for (const n of [0, 0.5, 0.999999]) {
        const look = randomLook({ ...LOOK, shell }, () => n);
        expect(asEggLook(look)).toEqual(look);
        expect(look.shell).not.toBe(shell);
      }
  });
});

describe("the automatic egg's nearest look", () => {
  it('has its shell and its speckles where they are', () => {
    for (const seed of SEED_SAMPLE) {
      const [own, near] = [projectEgg(seed), lookEgg(automaticLook(seed))];
      const plain = lookEgg({ ...automaticLook(seed), pattern: 'plain' });
      const marked = (pixels: Pixels) => pixels.map((row, y) => row.map((c, x) => c !== plain[y][x]));
      expect(marked(near)).toEqual(marked(own));
    }
  });
});

describe('an egg its owner chose', () => {
  it("has quail's own egg's outline and reads on the card in both themes, whatever is chosen", () => {
    const outline = filled(eggPixels(0));
    for (const { id: shell } of SHELLS)
      for (const { id: marks } of MARKS)
        for (const { id: pattern } of PATTERNS)
          for (const seed of SEED_SAMPLE) {
            const pixels = lookEgg({ shell, marks, pattern, seed });
            expect(filled(pixels)).toEqual(outline);
            const edge = rim(pixels);
            for (const theme of THEMES) {
              const card = CARD[theme];
              const share = (least: number) => edge.filter((c) => contrast(c, card) >= least).length / edge.length;
              const what = `${marks} ${pattern} ${seed} on ${shell}, ${theme}`;
              // Dark markings may take much of the rim, and then it is the shell between them that stands out.
              if (pattern === 'plain') expect(share(3), what).toBeGreaterThan(0.35);
              expect(share(1.4), what).toBeGreaterThan(0.75);
            }
          }
  }, 30_000);

  it('shows its markings, and plenty of its shell, wherever they fall', () => {
    for (const { id: shell } of SHELLS)
      for (const { id: marks } of MARKS)
        for (const { id: pattern } of PATTERNS.filter((p) => p.id !== 'plain'))
          for (const seed of SEED_SAMPLE) {
            const plain = flat(lookEgg({ shell, marks, pattern: 'plain', seed }));
            const marked = flat(lookEgg({ shell, marks, pattern, seed })).filter(
              (c, i) => contrast(c, plain[i]) > 1.35,
            ).length;
            const what = `${marks} ${pattern} ${seed} on ${shell}`;
            expect(marked, what).toBeGreaterThanOrEqual(8);
            expect(marked, what).toBeLessThan(plain.length * 0.65);
          }
  }, 30_000);

  it('differs by its pattern and by its seed, but for a plain one', () => {
    const drawn = (look: Partial<EggLook>) => JSON.stringify(lookEgg({ ...LOOK, ...look }));
    expect(new Set(PATTERNS.map(({ id }) => drawn({ pattern: id }))).size).toBe(PATTERNS.length);
    for (const { id: pattern } of PATTERNS) {
      const eggs = new Set(SEED_SAMPLE.map((seed) => drawn({ pattern, seed })));
      expect(eggs.size, pattern).toBeGreaterThanOrEqual(pattern === 'plain' ? 1 : 5);
    }
  });
});
