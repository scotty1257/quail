import type { ShownImage } from '../tools/registry';

/** The picture types a tool result can show: what imageMime (src/tools/toolimages.ts) recognises. */
export const SHOWN_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const satisfies readonly ShownImage['mime'][];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readShownImage(v: unknown): ShownImage | undefined {
  if (!isRecord(v) || !Object.keys(v).every((k) => k === 'path' || k === 'mime')) return undefined;
  const { path, mime } = v;
  if (typeof path !== 'string' || !path) return undefined;
  const known = SHOWN_IMAGE_MIMES.find((m) => m === mime);
  return known ? { path, mime: known } : undefined;
}

/**
 * The pictures a frame, a saved message or a tool result carries, as a fresh copy, or undefined when none is left.
 * Written by hand because the page bundles no zod. A malformed entry is dropped and the rest kept: unlike sources,
 * the pictures are not numbered, so losing one renumbers nothing.
 */
export function readShownImages(v: unknown): ShownImage[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.flatMap((item) => readShownImage(item) ?? []);
  return out.length ? out : undefined;
}
