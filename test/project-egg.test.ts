import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EGG_H, EGG_W, eggPixels, eggSeed, projectEgg } from '../src/art/egg';
import { PROJECT_SHELLS } from '../src/art/palette';
import { ProjectEgg } from '../web/src/pixel/Egg';
import { contrast, THEMES, token } from './css';

/* Each project's own egg on the Projects page: its shell and its speckles come from the folder's path. */

const PATHS = [
  '/Users/me/source/quail',
  '/Users/me/Documents/Garden plan',
  '/Users/me/source/birdfeeder',
  '/Users/me/source/site',
  '/Users/me/Documents/Taxes 2026',
  '/Users/me/source/old-experiments/parser',
  '/Users/me/notes',
  '/Users/me/src/one',
];

type Pixels = ReturnType<typeof projectEgg>;
const filled = (pixels: Pixels) => pixels.map((row) => row.map(Boolean));

/** The pixels on the egg's rim: those with an empty one beside, over or under them. */
const rim = (pixels: Pixels) =>
  pixels.flatMap((row, y) =>
    row.flatMap((colour, x) => {
      const around = [row[x - 1], row[x + 1], pixels[y - 1]?.[x], pixels[y + 1]?.[x]];
      return colour && around.some((c) => !c) ? [colour] : [];
    }),
  );

describe("a project's own egg", () => {
  it('is the same every time for one folder, and another for each of eight', () => {
    for (const path of PATHS) expect(projectEgg(eggSeed(path))).toEqual(projectEgg(eggSeed(path)));
    expect(new Set(PATHS.map((path) => JSON.stringify(projectEgg(eggSeed(path))))).size).toBe(PATHS.length);
  });

  it('is told by the whole path, so two folders with one name differ', () => {
    expect(eggSeed('/a/site')).not.toBe(eggSeed('/b/site'));
    for (const key of ['', 'site', 'été', 'x'.repeat(4096)]) {
      const seed = eggSeed(key);
      expect(Number.isInteger(seed) && seed >= 0 && seed < 2 ** 32, key.slice(0, 8)).toBe(true);
    }
  });

  it("has quail's own egg's outline, in one of five shells, and speckles", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < 40; seed++) {
      const pixels = projectEgg(seed);
      expect(filled(pixels)).toEqual(filled(eggPixels(0)));
      seen.add(PROJECT_SHELLS[seed % PROJECT_SHELLS.length].shell);
      // More than the shading of one plain shell: at least four pixels are far darker than the one before them.
      const jumps = pixels.flatMap((row) =>
        row.filter((c, x) => c && row[x - 1] && contrast(c, `${row[x - 1]}`) > 1.35),
      );
      expect(jumps.length, `seed ${seed}`).toBeGreaterThanOrEqual(4);
    }
    expect(seen.size).toBe(5);
  });

  it('reads on the card in both themes, whatever its shell', () => {
    for (let shell = 0; shell < PROJECT_SHELLS.length; shell++) {
      // The same shell under many scatters of speckles.
      for (let nth = 0; nth < 12; nth++) {
        const edge = rim(projectEgg(shell + nth * PROJECT_SHELLS.length * 7919));
        for (const theme of THEMES) {
          const card = token('color-background-surface')[theme];
          const at = (least: number) => edge.filter((c) => contrast(c, card) >= least).length / edge.length;
          expect(at(3), `${PROJECT_SHELLS[shell].shell} on ${theme}`).toBeGreaterThan(0.35);
          expect(at(1.4), `${PROJECT_SHELLS[shell].shell} on ${theme}`).toBeGreaterThan(0.75);
        }
      }
    }
  });

  it('is a still canvas of its own pixels that a screen reader skips', () => {
    expect(renderToStaticMarkup(createElement(ProjectEgg, { of: '/a/site' }))).toBe(
      `<canvas class="pixel-egg project-egg" width="${EGG_W}" height="${EGG_H}" aria-hidden="true"></canvas>`,
    );
  });
});
