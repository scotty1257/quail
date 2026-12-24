import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { photoTurn, withMetadataOf } from './exif';

/** The longest edge a converted picture keeps: more than any phone photo has, or any model reads. */
const MAX_EDGE = 4096;

/**
 * ImageIO, called from osascript: every Mac has both, and it asks for no permission. `sips` would do but for a phone's
 * photo, whose pixels it leaves lying on their side with a tag that says so; model servers don't read it (exif.ts). A
 * "thumbnail" is ImageIO's one call that turns the picture upright, here at its full size.
 */
const CONVERT = `
ObjC.import('Foundation');
ObjC.import('ImageIO');
function run([from, to, type, edge]) {
  const source = $.CGImageSourceCreateWithURL($.NSURL.fileURLWithPath(from), $());
  const picture = $.CGImageSourceCreateThumbnailAtIndex(source, 0, $({
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: Number(edge),
  }));
  const made = $.CGImageDestinationCreateWithURL($.NSURL.fileURLWithPath(to), $(type), 1, $());
  $.CGImageDestinationAddImage(made, picture, $());
  $.CGImageDestinationFinalize(made);
}`;

/**
 * A picture of a type models don't read (a HEIC photo, a BMP) as one they do: a BMP as a PNG, anything else as a JPEG,
 * upright and without the original's metadata. Undefined when it isn't a picture macOS can read, and on any other
 * system. About 0.2 s for a 12-megapixel photo, during which nothing else runs, as when quail reads any attached file.
 */
export function convertPicture(bytes: Buffer): Buffer | undefined {
  if (process.platform !== 'darwin') return undefined;
  const type = bytes.toString('latin1', 0, 2) === 'BM' ? 'public.png' : 'public.jpeg';
  const dir = mkdtempSync(join(tmpdir(), 'quail-picture-'));
  try {
    const [from, to] = [join(dir, 'from'), join(dir, 'to')];
    writeFileSync(from, bytes, { mode: 0o600 });
    execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CONVERT, from, to, type, String(MAX_EDGE)], {
      stdio: 'ignore',
      timeout: 15_000,
    });
    return readFileSync(to);
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
