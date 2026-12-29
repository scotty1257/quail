import { useLayoutEffect, useRef } from 'react';
import {
  EGG_H,
  EGG_W,
  eggAngle,
  eggPixels,
  eggSeed,
  lookEgg,
  projectEgg,
  SPOT_COUNT,
  speckleCount,
} from '../../../src/art/egg';
import type { EggLook } from '../../../src/art/egglook';
import { SPECKLE_TICK_MS } from '../../../src/art/motion';
import { useTheme } from '../theme';
import { useFrame, useReducedMotion } from './frame';

/**
 * The egg's RGBA bytes at the start angle with `spots` speckles on: alpha 255 where the shell is, 0 where the page
 * shows through. Every egg on the page holds this one angle; only the busy egg changes how many speckles it has.
 */
export function eggRgba(light: boolean, spots = SPOT_COUNT): Uint8ClampedArray {
  return rgbaOf(eggPixels(eggAngle(0), light, spots));
}

/** An egg's pixels as RGBA bytes. */
function rgbaOf(pixels: (string | undefined)[][]): Uint8ClampedArray {
  const bytes = new Uint8ClampedArray(EGG_W * EGG_H * 4);
  for (let y = 0; y < EGG_H; y++) {
    for (let x = 0; x < EGG_W; x++) {
      const hex = pixels[y][x];
      if (!hex) continue;
      const o = (y * EGG_W + x) * 4;
      bytes[o] = parseInt(hex.slice(1, 3), 16);
      bytes[o + 1] = parseInt(hex.slice(3, 5), 16);
      bytes[o + 2] = parseInt(hex.slice(5, 7), 16);
      bytes[o + 3] = 255;
    }
  }
  return bytes;
}

/** The egg for each speckle count (0 to SPOT_COUNT) of each theme, built the first time it is shown. */
const cache: Record<'dark' | 'light', ImageData[]> = { dark: [], light: [] };

const imageOf = (rgba: Uint8ClampedArray) => new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, EGG_W, EGG_H);

function imageFor(spots: number, theme: 'dark' | 'light'): ImageData {
  cache[theme][spots] ??= imageOf(eggRgba(theme === 'light', spots));
  return cache[theme][spots];
}

/** `still` is the egg as it sits, speckled; `busy` is the same egg speckling in while quail works. */
export type EggMode = 'still' | 'busy';

/**
 * How many speckles an egg shows. A still egg, and any egg under reduced motion, shows them all; a busy egg counts
 * its cycle (speckleCount) from `start`, the frame it mounted on, so every turn's egg begins bare and the speckles
 * and the CSS wobble (also counted from mount) keep step.
 */
export function speckleFor(busy: boolean, reduced: boolean, frame: number, start: number): number {
  if (!busy || reduced) return SPOT_COUNT;
  return speckleCount(Math.max(0, frame - start));
}

/**
 * The speckled quail egg on a canvas of its own 14 by 16 pixels; `className` picks the size the stylesheet draws it
 * at (see BirdAndEgg). It is still everywhere but the busy line, where it starts bare when it appears, gains a
 * speckle every SPECKLE_TICK_MS and clears after SPECKLE_STEPS of them, the spec's 2.8 s cycle; under reduced motion
 * that egg shows every speckle, as a still one does. It is decoration, so it is hidden from screen readers.
 */
export function Egg({ className, mode = 'still' }: { className: string; mode?: EggMode }) {
  const theme = useTheme();
  const busy = mode === 'busy';
  const frame = useFrame(SPECKLE_TICK_MS, busy);
  const reduced = useReducedMotion();
  // The page's clock started long before this egg did; count from the frame it mounted on.
  const start = useRef(frame).current;
  const spots = speckleFor(busy, reduced, frame, start);
  const canvas = useRef<HTMLCanvasElement>(null);
  // Drawn before paint, so a newly shown egg never flashes as an empty box for a frame.
  useLayoutEffect(() => {
    canvas.current?.getContext('2d')?.putImageData(imageFor(spots, theme), 0, 0);
  }, [spots, theme]);
  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: a canvas with no fallback content takes no focus.
  return <canvas ref={canvas} className={`pixel-egg ${className}`} width={EGG_W} height={EGG_H} aria-hidden="true" />;
}

/**
 * A project's own egg: the one its owner chose (`look`), else the automatic one (projectEgg), told by its folder's path
 * or its name. It is still, and the same in both themes. It is decoration too, so a screen reader hears the project's
 * name alone. `className` picks its size.
 */
export function ProjectEgg({
  of,
  look,
  className = 'project-egg',
}: {
  of: string;
  look?: EggLook;
  className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a look is told by its fields; its object is new each time the list is read.
  useLayoutEffect(() => {
    const pixels = look ? lookEgg(look) : projectEgg(eggSeed(of));
    canvas.current?.getContext('2d')?.putImageData(imageOf(rgbaOf(pixels)), 0, 0);
  }, [of, look?.shell, look?.marks, look?.pattern, look?.seed]);
  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: a canvas with no fallback content takes no focus.
  return <canvas ref={canvas} className={`pixel-egg ${className}`} width={EGG_W} height={EGG_H} aria-hidden="true" />;
}
