import { imageMime } from '../tools/toolimages';
import { convertPicture, convertPictureAsync, uprightPhoto } from '../util/convertpicture';
import { hasMacScripts } from '../util/macscript';
import { isWholePicture } from '../util/wholepicture';

/** The largest picture quail loads from disk for a model. */
export const MAX_PICTURE_BYTES = 20_000_000;

/**
 * A picture the user attached, as a model gets it: a type models don't read (a HEIC photo, a BMP) is converted where
 * quail can, and a photo that lies on its side is turned upright. Undefined when it can't be converted.
 */
export const pictureForModel = (bytes: Buffer): Buffer | undefined =>
  imageMime(bytes) ? uprightPhoto(bytes) : convertPicture(bytes);

const isPngOrJpeg = (bytes: Buffer) => /^image\/(?:png|jpeg)$/.test(imageMime(bytes) ?? '');

/**
 * A picture the model opened itself, which may be any file of a project. A server that can't read one refuses the
 * whole request, and with it the turn, so on a Mac every picture is drawn anew as a PNG or JPEG that macOS wrote. On
 * another system only a PNG or JPEG can go, as it is. Undefined for a picture that is damaged or can't be converted.
 */
export async function openedPicture(bytes: Buffer, signal: AbortSignal): Promise<Buffer | undefined> {
  if (!isWholePicture(bytes)) return undefined;
  if (hasMacScripts()) return convertPictureAsync(bytes, signal);
  return isPngOrJpeg(bytes) ? bytes : undefined;
}
