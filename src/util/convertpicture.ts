import { photoTurn, withMetadataOf } from './exif';
import { hasMacScripts, runMacScript, runMacScriptSync } from './macscript';

/** The longest edge a converted picture keeps: more than any phone photo has, or any model reads. */
const MAX_EDGE = 4096;

/**
 * The most points a picture may have. A small file can claim any number, and macOS takes four bytes for each to
 * convert it; phones and the largest cameras make 200 million.
 */
const MAX_POINTS = 250_000_000;

/** How long a picture may take. One of 12 megapixels takes 0.2 s. */
const TIMEOUT_MS = 15_000;

/**
 * ImageIO, called from osascript: every Mac has both, and it asks for no permission. `sips` would do but for a phone's
 * photo, whose pixels it leaves lying on their side with a tag that says so; model servers don't read it (exif.ts). A
 * "thumbnail" is ImageIO's one call that turns the picture upright, here at its full size. It answers with the first
 * picture of the file in base64, or with nothing when that can't be read.
 *
 * Where a picture can be seen through, macOS writes black, and model servers don't look at how far it can. So such a
 * picture is put on a page: a white one, or a grey one when most of what is on it is light, dark enough for white ink
 * and light enough for black. `lightShare` tells by a copy of 64 × 64 points, whose colours are already multiplied by
 * how far they cover; it is undefined for a picture that covers all of its page.
 */
const CONVERT = `
ObjC.import('Foundation');
ObjC.import('ImageIO');
ObjC.import('CoreGraphics');
const COVERS = 1; // kCGImageAlphaPremultipliedLast: red, green, blue, and how far the point covers
const OPAQUE = [0, 5, 6]; // the kinds of point that don't say how far they cover
const drawnOn = (data, width, height, picture, page) => {
  const space = $.CGColorSpaceCreateWithName($.kCGColorSpaceSRGB);
  const context = $.CGBitmapContextCreate(data, width, height, 8, width * 4, space, COVERS);
  const all = $.CGRectMake(0, 0, width, height);
  if (page !== undefined) {
    $.CGContextSetRGBFillColor(context, page, page, page, 1);
    $.CGContextFillRect(context, all);
  }
  $.CGContextDrawImage(context, all, picture);
  return context;
};
const bytesOf = (data) => {
  const base64 = ObjC.unwrap(data.base64EncodedStringWithOptions(0));
  const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = [];
  for (let i = 0; i < base64.length; i += 4) {
    const [a, b, c, d] = [0, 1, 2, 3].map((n) => digits.indexOf(base64[i + n]));
    bytes.push((a << 2) | (b >> 4), ((b & 15) << 4) | (c >> 2), ((c & 3) << 6) | d);
  }
  return bytes;
};
const lightShare = (picture) => {
  const data = $.NSMutableData.dataWithLength(64 * 64 * 4);
  $.CGContextFlush(drawnOn(data.mutableBytes, 64, 64, picture));
  const bytes = bytesOf(data);
  let [covered, light] = [0, 0];
  for (let i = 0; i < 64 * 64 * 4; i += 4) {
    const [red, green, blue, covers] = bytes.slice(i, i + 4);
    covered += covers;
    if (0.3 * red + 0.6 * green + 0.1 * blue > 0.6 * covers) light += covers;
  }
  return covered === 64 * 64 * 255 ? undefined : light / Math.max(covered, 1);
};
const onPage = (picture) => {
  const share = OPAQUE.includes(Number($.CGImageGetAlphaInfo(picture))) ? undefined : lightShare(picture);
  if (share === undefined) return picture;
  const [width, height] = [Number($.CGImageGetWidth(picture)), Number($.CGImageGetHeight(picture))];
  return $.CGBitmapContextCreateImage(drawnOn($(), width, height, picture, share > 0.5 ? 1 / 3 : 1));
};
function run([type, edge, most]) {
  const file = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const source = $.CGImageSourceCreateWithData(file, $());
  const about = ObjC.deepUnwrap(ObjC.castRefToObject($.CGImageSourceCopyPropertiesAtIndex(source, 0, $()))) || {};
  if (!(about.PixelWidth * about.PixelHeight <= Number(most))) return '';
  const picture = $.CGImageSourceCreateThumbnailAtIndex(source, 0, $({
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: Number(edge),
  }));
  const made = $.NSMutableData.data;
  const destination = $.CGImageDestinationCreateWithData(made, $(type), 1, $());
  $.CGImageDestinationAddImage(destination, onPage(picture), $());
  if (!$.CGImageDestinationFinalize(destination)) return '';
  return ObjC.unwrap(made.base64EncodedStringWithOptions(0));
}`;

/** Whether a WebP is stored as a photo is: with some loss, and with nothing to see through (0x10 in its flags). */
const isWebpPhoto = (bytes: Buffer): boolean =>
  bytes.toString('latin1', 8, 12) === 'WEBP' && !bytes.includes('VP8L') && (bytes[15] !== 0x58 || !(bytes[20] & 0x10));

/** What a picture is converted to: a JPEG for a photo, and a PNG for what would lose by that, such as a drawing. */
function typeFor(bytes: Buffer): 'public.png' | 'public.jpeg' {
  const isDrawn = /^(?:BM|GIF8|\x89PNG|RIFF)/.test(bytes.toString('latin1', 0, 4));
  return isDrawn && !isWebpPhoto(bytes) ? 'public.png' : 'public.jpeg';
}

const conversion = (bytes: Buffer) => ({
  script: CONVERT,
  args: [typeFor(bytes), String(MAX_EDGE), String(MAX_POINTS)],
  input: bytes,
  timeoutMs: TIMEOUT_MS,
});
const madePicture = (answer: string): Buffer | undefined =>
  answer.trim() ? Buffer.from(answer.trim(), 'base64') : undefined;

/**
 * A picture of a type models don't read (a HEIC photo, a BMP) as one they do: a PNG or a JPEG, upright and without the
 * original's metadata. Undefined when it isn't a picture macOS can read, and on any other system. Nothing else runs
 * meanwhile, as when quail reads any attached file.
 */
export function convertPicture(bytes: Buffer): Buffer | undefined {
  if (!hasMacScripts()) return undefined;
  try {
    return madePicture(runMacScriptSync(conversion(bytes)));
  } catch {
    return undefined;
  }
}

/** The same while quail goes on with other things. It ends with `signal`. */
export async function convertPictureAsync(bytes: Buffer, signal: AbortSignal): Promise<Buffer | undefined> {
  if (!hasMacScripts()) return undefined;
  try {
    return madePicture(await runMacScript(conversion(bytes), signal));
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

/**
 * A photo as a model server has to get it: one whose EXIF tag says to turn it is turned, with the rest of its metadata
 * kept (exif.ts), and any other picture is the same bytes. So is one there is nothing to turn it with: on another
 * system than macOS, or a file macOS can't read.
 */
export function uprightPhoto(bytes: Buffer): Buffer {
  const turned = photoTurn(bytes) === 1 ? undefined : convertPicture(bytes);
  return turned ? Buffer.from(withMetadataOf(bytes, turned)) : bytes;
}
