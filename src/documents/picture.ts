import { imageMime } from '../tools/toolimages';
import { convertPicture, uprightPhoto } from '../util/convertpicture';

/** The largest picture quail loads from disk for a model. */
export const MAX_PICTURE_BYTES = 20_000_000;

/**
 * A picture as a model gets it: a type models don't read (a HEIC photo, a BMP) is converted where quail can, and a
 * photo that lies on its side is turned upright. Undefined when it can't be converted.
 */
export const pictureForModel = (bytes: Buffer): Buffer | undefined =>
  imageMime(bytes) ? uprightPhoto(bytes) : convertPicture(bytes);
