import { describe, expect, it } from 'vitest';
import { isWholePicture } from '../src/util/wholepicture';
import { PHOTO, taggedPhoto } from './fake-photo';
import { GIF, LOSSLESS_WEBP, png, WEBP } from './picture-files';

/** A BMP of 2 × 2 points in 24 bits: two rows of 8 bytes after a header of 54. */
function bmp(height = 2): Buffer {
  const bytes = Buffer.alloc(54 + 16, 0x7f);
  bytes.write('BM', 0, 'latin1');
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(2, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  bytes.writeUInt32LE(0, 30);
  return bytes;
}

describe('a picture that is all there', () => {
  const WHOLE: [string, Buffer][] = [
    ['a PNG', png(40, 30)],
    ['a JPEG', PHOTO],
    ['a photo with metadata', taggedPhoto(6)],
    ['a BMP', bmp()],
    ['a BMP that starts at its top', bmp(-2)],
    ['a WebP', WEBP],
    ['a WebP that loses nothing', LOSSLESS_WEBP],
  ];

  it.each(WHOLE)('is told from one that was cut short: %s', (_, bytes) => {
    expect(isWholePicture(bytes)).toBe(true);
    // Some programs write more after a picture: a phone a second one, others padding.
    expect(isWholePicture(Buffer.concat([bytes, Buffer.from('more')]))).toBe(true);
    for (let end = 12; end < bytes.length; end++) expect(isWholePicture(bytes.subarray(0, end)), `${end}`).toBe(false);
  });

  it('is no PNG with a changed byte in what it is made of', () => {
    const whole = png(40, 30);
    for (const at of [20, 60, whole.length - 20]) {
      const changed = Buffer.from(whole);
      changed[at] ^= 1;
      expect(isWholePicture(changed), `${at}`).toBe(false);
    }
  });

  it('is left to macOS to tell for the types whose cut copies it refuses itself', () => {
    expect(isWholePicture(GIF)).toBe(true);
    expect(isWholePicture(Buffer.from('II*\0 and then nothing'))).toBe(true);
  });
});
