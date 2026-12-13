import { useLayoutEffect, useRef } from 'react';
import { EGG_FRAMES, EGG_H, EGG_W, eggAngle, eggPixels } from '../../../src/art/egg';
import { EGG_TICK_MS } from '../../../src/art/motion';
import { useTheme } from '../theme';
import { useFrame } from './frame';

/** The egg's RGBA bytes at an animation frame: alpha 255 where the shell is, 0 where the page shows through. */
export function eggRgba(frame: number, light: boolean): Uint8ClampedArray {
  const bytes = new Uint8ClampedArray(EGG_W * EGG_H * 4);
  const pixels = eggPixels(eggAngle(frame % EGG_FRAMES), light);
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

/** The 64 frames of each theme, built the first time they are shown. */
const cache: Record<'dark' | 'light', ImageData[]> = { dark: [], light: [] };

function imageFor(frame: number, theme: 'dark' | 'light'): ImageData {
  const i = frame % EGG_FRAMES;
  cache[theme][i] ??= new ImageData(eggRgba(i, theme === 'light') as Uint8ClampedArray<ArrayBuffer>, EGG_W, EGG_H);
  return cache[theme][i];
}

/**
 * The spinning speckled egg from the terminal's banner, on a canvas of its own 14 by 16 pixels; `className` picks the
 * size the stylesheet draws it at (see BirdAndEgg). It turns on the page's shared clock and holds still under reduced
 * motion. It is decoration, so it is hidden from screen readers.
 */
export function Egg({ className }: { className: string }) {
  const theme = useTheme();
  const frame = useFrame(EGG_TICK_MS);
  const canvas = useRef<HTMLCanvasElement>(null);
  // Drawn before paint, so a newly shown egg never flashes as an empty box for a frame.
  useLayoutEffect(() => {
    canvas.current?.getContext('2d')?.putImageData(imageFor(frame, theme), 0, 0);
  }, [frame, theme]);
  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: a plain canvas with no fallback content takes no focus; it is decoration.
  return <canvas ref={canvas} className={`pixel-egg ${className}`} width={EGG_W} height={EGG_H} aria-hidden="true" />;
}
