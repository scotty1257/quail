import { imageMime } from '../tools/toolimages';

/** What stable-diffusion.cpp's server is asked for a picture (`POST /sdcpp/v1/img_gen`), worked out without it. */

export type Shape = 'square' | 'portrait' | 'landscape';
/** quick is 8 steps with an add-on made for so few, about a minute; best is 35 steps, about six. */
export type Quality = 'quick' | 'best';

export interface Size {
  width: number;
  height: number;
}

export interface Ask {
  /** Sent exactly as it was typed. */
  prompt: string;
  /** Only for a new picture: an edit has the proportions of its `source`. */
  shape: Shape;
  quality: Quality;
  /** The picture to edit, an upright PNG or JPEG (readySource). */
  source?: Buffer;
  seed: number;
}

/** The add-on for quick drawings, by its path in the folder of add-ons. */
export const QUICK_ADDON = 'turbo-8step.safetensors';

const SIZES: Record<Shape, Size> = {
  square: { width: 1024, height: 1024 },
  portrait: { width: 832, height: 1248 },
  landscape: { width: 1248, height: 832 },
};

/** How many points an edit has: what the model was made for. */
const EDIT_POINTS = 1024 ** 2;
/** The model works in blocks of this many points, so each side is a multiple of it. */
const BLOCK = 32;
const SHORTEST_SIDE = 256;

const toBlocks = (points: number) => Math.max(SHORTEST_SIDE, Math.round(points / BLOCK) * BLOCK);

/** The size to draw at: that of the shape, or for an edit about a megapixel in the proportions of `source`. */
export function sizeFor(shape: Shape, source?: Size): Size {
  if (!source) return SIZES[shape];
  // One side at its shortest leaves the other this many times as long; a narrower picture is drawn a little wider.
  const most = EDIT_POINTS / SHORTEST_SIDE ** 2;
  const ratio = Math.min(most, Math.max(1 / most, source.width / source.height));
  return { width: toBlocks(Math.sqrt(EDIT_POINTS * ratio)), height: toBlocks(Math.sqrt(EDIT_POINTS / ratio)) };
}

const sizeOf = (width: number, height: number): Size | undefined => (width && height ? { width, height } : undefined);

function pngSize(png: Buffer): Size | undefined {
  if (png.length < 24 || png.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  return sizeOf(png.readUInt32BE(16), png.readUInt32BE(20));
}

/** The markers of a JPEG's frame header, one for each way to store the picture: 0xC4, 0xC8 and 0xCC are none. */
const isFrameHeader = (marker: number) => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
const START_OF_SCAN = 0xda;

function jpegSize(jpeg: Buffer): Size | undefined {
  let at = 2;
  while (at + 9 <= jpeg.length && jpeg[at] === 0xff && jpeg[at + 1] !== START_OF_SCAN) {
    if (isFrameHeader(jpeg[at + 1])) return sizeOf(jpeg.readUInt16BE(at + 7), jpeg.readUInt16BE(at + 5));
    // Any number of 0xFF may stand before a marker.
    at += jpeg[at + 1] === 0xff ? 1 : 2 + jpeg.readUInt16BE(at + 2);
  }
  return undefined;
}

/** The size in the header of a PNG or JPEG, as its points are stored; undefined for anything else. */
export function pictureSize(bytes: Buffer): Size | undefined {
  const mime = imageMime(bytes);
  if (mime === 'image/png') return pngSize(bytes);
  return mime === 'image/jpeg' ? jpegSize(bytes) : undefined;
}

/**
 * What differs between the two qualities. The numbers are the model author's, tried by hand
 * (docs/superpowers/specs/2026-12-29-local-pictures-design.md); the one space is theirs too.
 */
const QUALITIES = {
  quick: { steps: 8, guidance: 1, negative: '', addons: [{ path: QUICK_ADDON, multiplier: 1 }] },
  best: { steps: 35, guidance: 5, negative: ' ', addons: [] },
};

/**
 * The body of the request. `flow_shift` is the author's setting: without it an edit comes out oversaturated and hardly
 * changed. Decoding in tiles takes 2.6 GB of memory in place of 10.4 GB. `embed_image_metadata` is off, so that a
 * picture that is passed on doesn't hold the words it was made from.
 */
export function requestBody(ask: Ask, size: Size): Record<string, unknown> {
  const { steps, guidance, negative, addons } = QUALITIES[ask.quality];
  return {
    prompt: ask.prompt,
    negative_prompt: negative,
    ...size,
    seed: ask.seed,
    batch_count: 1,
    embed_image_metadata: false,
    lora: addons,
    sample_params: {
      scheduler: 'simple',
      sample_method: 'er_sde',
      sample_steps: steps,
      guidance: { txt_cfg: guidance },
      flow_shift: 2.0,
    },
    ...(ask.source && { ref_images: [ask.source.toString('base64')] }),
    vae_tiling_params: { enabled: true, tile_size_w: 512, tile_size_h: 512, target_overlap: 0.25 },
    preview: 'proj',
    output_format: 'png',
  };
}
