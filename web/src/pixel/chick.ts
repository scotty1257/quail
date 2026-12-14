import { EGG_W } from '../../../src/art/egg';
import { FEATHERS_DARK, FEATHERS_LIGHT } from '../../../src/art/sprite';

/**
 * The chick that hatches, 8 by 7 art pixels: `w` is down, `b` its beak, `e` its eye, `.` clear. It looks right,
 * towards the text beside it.
 */
export const CHICK: string[] = ['..www...', '.wwwww..', '.wwewwbb', '.wwwwwb.', 'wwwwwww.', '.wwwww..', '..w.w...'];
export const CHICK_W = 8;

/** Which FEATHERS letter paints each chick letter. Down is the crown's tawny brown, which reads on both pages. */
const FEATHER_OF: Record<string, string> = { w: 'h', b: 'b', e: 'e' };

/** The chick's RGBA bytes in a theme's feathers: alpha 255 where it has a pixel, 0 elsewhere. */
export function chickRgba(light: boolean): Uint8ClampedArray {
  const feathers = light ? FEATHERS_LIGHT : FEATHERS_DARK;
  const bytes = new Uint8ClampedArray(CHICK_W * CHICK.length * 4);
  CHICK.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const letter = FEATHER_OF[row[x]];
      if (!letter) continue;
      const hex = feathers[letter];
      const o = (y * CHICK_W + x) * 4;
      bytes[o] = parseInt(hex.slice(1, 3), 16);
      bytes[o + 1] = parseInt(hex.slice(3, 5), 16);
      bytes[o + 2] = parseInt(hex.slice(5, 7), 16);
      bytes[o + 3] = 255;
    }
  });
  return bytes;
}

/** The art rows of the egg that lift away as its cap. */
export const CAP_ROWS = 5;

/** Rows `from` up to `to` of an egg's RGBA bytes, as a canvas of their own. */
export function eggRows(egg: Uint8ClampedArray, from: number, to: number): Uint8ClampedArray {
  return egg.slice(from * EGG_W * 4, to * EGG_W * 4);
}
