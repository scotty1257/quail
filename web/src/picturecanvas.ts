import { PICTURE_LIMITS } from '../../src/engine/protocol/version';
import type { Size } from './annotate';
import {
  bytesBase64,
  dataUrl,
  type Encoding,
  MAX_SENT_PIXELS,
  pickExport,
  sentSize,
  VECTOR_MIME,
  vectorSize,
} from './attachment';
import type { Shrink } from './fitpictures';

/*
 * Decoding a picture and encoding it again, on a canvas: the part of the image viewer and of attaching that needs a
 * browser. The bytes never leave the page. Decoding applies a photo's EXIF orientation, and a canvas carries no
 * metadata, so what is encoded here is upright and says nothing of where it was taken.
 */

/** A decoded picture, to draw on a canvas. `release` frees it. */
export interface DecodedPicture extends Size {
  source: CanvasImageSource;
  release: () => void;
}

/**
 * An address an <img> can decode a file from, and what lets go of it. An SVG goes in as a data: address: draw.io writes
 * its labels as HTML inside the drawing (foreignObject), and a browser won't give back the pixels of a canvas such a
 * drawing was put on from a blob: address.
 */
async function imageAddress(blob: Blob): Promise<{ url: string; release: () => void }> {
  if (blob.type === VECTOR_MIME) {
    const data = bytesBase64(new Uint8Array(await blob.arrayBuffer()));
    return { url: dataUrl({ mime: VECTOR_MIME, data }), release: () => {} };
  }
  const url = URL.createObjectURL(blob);
  return { url, release: () => URL.revokeObjectURL(url) };
}

/**
 * Decodes a picture; rejects when the browser cannot. An SVG is given the size to draw it at (vectorSize). An address
 * made for a type only an <img> can decode is let go as soon as the image has loaded.
 */
export async function decodePicture(blob: Blob): Promise<DecodedPicture> {
  try {
    const bitmap = await createImageBitmap(blob);
    return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
  } catch {
    const { url, release } = await imageAddress(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const natural = { width: img.naturalWidth, height: img.naturalHeight };
      if (!natural.width || !natural.height) throw new Error('The image has no size.');
      const size = blob.type === VECTOR_MIME ? vectorSize(natural) : natural;
      return { source: img, ...size, release: () => {} };
    } finally {
      release();
    }
  }
}

/** A canvas of `size` and what draws on it. */
export function canvasOf(size: Size): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('The browser gave no canvas to draw on.');
  ctx.imageSmoothingQuality = 'high';
  return { canvas, ctx };
}

/** The canvas as image bytes in `encoding`, drawn smaller first when that has a scale. */
export async function encodeCanvas(canvas: HTMLCanvasElement, encoding: Encoding): Promise<Uint8Array> {
  const drawn = encoding.scale === undefined ? canvas : scaledCanvas(canvas, encoding.scale);
  const blob = await new Promise<Blob>((resolve, reject) => {
    drawn.toBlob(
      (made) => (made ? resolve(made) : reject(new Error('The browser could not save the image.'))),
      encoding.mime,
      encoding.quality,
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

function scaledCanvas(canvas: HTMLCanvasElement, scale: number): HTMLCanvasElement {
  const size = {
    width: Math.max(1, Math.round(canvas.width * scale)),
    height: Math.max(1, Math.round(canvas.height * scale)),
  };
  const smaller = canvasOf(size);
  smaller.ctx.drawImage(canvas, 0, 0, size.width, size.height);
  return smaller.canvas;
}

/**
 * Makes a picture smaller, or one models read, for a message (fitpictures.ts): drawn upright at no more than MAX_SENT_PIXELS, on white,
 * then encoded as sharp as `room` allows (pickExport). White, because a JPEG has no see-through pixels, and
 * llama-server reads those of a PNG as black.
 */
export const shrinkPicture: Shrink = (file, mime, room) => drawnWithin(MAX_SENT_PIXELS, file, mime, room);

/** Makes a picture ready to be edited: the image model works on a megapixel, so more would only take longer to send. */
export const pictureToEdit = (file: File) =>
  drawnWithin(MAX_EDITED_PIXELS, file, file.type || 'image/*', PICTURE_LIMITS.imageChars);

const MAX_EDITED_PIXELS = 1024 * 1024;

async function drawnWithin(pixels: number, file: Blob, mime: string, room: number): ReturnType<Shrink> {
  const decoded = await decodePicture(file);
  const size = sentSize(decoded, pixels);
  const { canvas, ctx } = canvasOf(size);
  try {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.drawImage(decoded.source, 0, 0, size.width, size.height);
  } finally {
    decoded.release();
  }
  let saved = new Uint8Array();
  const encoding = await pickExport(mime, room, async (attempt) => {
    saved = new Uint8Array(await encodeCanvas(canvas, attempt));
    return saved.length;
  });
  return encoding && { mime: encoding.mime, data: bytesBase64(saved) };
}
