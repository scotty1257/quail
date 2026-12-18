import { MAX_PICTURE_HEIGHT, MODEL_PICTURE_SIDE } from './limits';

/**
 * The size of a mockup's picture, shared by the frame shell that draws it and the engine that checks it. Imports no
 * Node built-ins: the shell is bundled from it.
 */

/** How much smaller the shell draws a picture once more when the first PNG is over its character cap. */
export const SMALLER_PICTURE = 0.75;

/** A picture's sizes: the page's part that is drawn, in CSS px, and the PNG made of it, in pixels. */
export interface PictureSize {
  drawnWidth: number;
  drawnHeight: number;
  width: number;
  height: number;
  scale: number;
  /** The page is taller than MAX_PICTURE_HEIGHT, so only its top is drawn. */
  cut: boolean;
}

/**
 * The drawn content is width × min(contentHeight, MAX_PICTURE_HEIGHT); the PNG is that scaled to fit
 * MODEL_PICTURE_SIDE (never up), then by `shrink` (SMALLER_PICTURE for the second try). The owner's pane is never
 * scaled; only the model's copy is, to keep prefill down.
 */
export function pictureSize(width: number, contentHeight: number, shrink = 1): PictureSize {
  const drawnWidth = Math.max(1, Math.round(width));
  const drawnHeight = Math.max(1, Math.min(Math.ceil(contentHeight) || 1, MAX_PICTURE_HEIGHT));
  const scale = Math.min(1, MODEL_PICTURE_SIDE / Math.max(drawnWidth, drawnHeight)) * shrink;
  return {
    drawnWidth,
    drawnHeight,
    width: Math.max(1, Math.round(drawnWidth * scale)),
    height: Math.max(1, Math.round(drawnHeight * scale)),
    scale,
    cut: contentHeight > MAX_PICTURE_HEIGHT,
  };
}

/**
 * The sizes of a picture of a page `width` CSS px wide and `contentHeight` tall (as the pane measured it), when its PNG
 * is `pngWidth`×`pngHeight`: exactly what the shell draws for that page, at full size or at SMALLER_PICTURE.
 * Undefined for any other size, so a PNG that isn't a picture of this version (unscaled, cropped, another width or
 * height) is refused.
 */
export function matchingPictureSize(
  width: number,
  contentHeight: number,
  pngWidth: number,
  pngHeight: number,
): PictureSize | undefined {
  for (const shrink of [1, SMALLER_PICTURE]) {
    const size = pictureSize(width, contentHeight, shrink);
    if (size.width === pngWidth && size.height === pngHeight) return size;
  }
  return undefined;
}
