/** A photo as a phone saves one held upright: the pixels lie on their side, and an EXIF tag says how to turn them. */

/** 32 × 16 px, red on the left and blue on the right, with no metadata. */
export const PHOTO = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/wAARCAAQACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwATExMTExMgExMgLSAgIC09LS0tLT1NPT09PT1NXU1NTU1NTV1dXV1dXV1dcHBwcHBwg4ODg4OTk5OTk5OTk5OT/9sAQwEXGBglIyVAIyNAmWhVaJmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZ/90ABAAC/9oADAMBAAIRAxEAPwDJooorgPrDMooor7s+MP/Z',
  'base64',
);

/** EXIF with this orientation and a place (52° north), little-endian as most phones write it unless `big`. */
export function exif(orientation: number, { big = false } = {}): Buffer {
  const tiff = Buffer.alloc(74);
  const u16 = (n: number, at: number) => (big ? tiff.writeUInt16BE(n, at) : tiff.writeUInt16LE(n, at));
  const u32 = (n: number, at: number) => (big ? tiff.writeUInt32BE(n, at) : tiff.writeUInt32LE(n, at));
  tiff.write(big ? 'MM' : 'II', 0, 'latin1');
  u16(42, 2);
  u32(8, 4);
  // The first directory: the orientation (a short), and where the GPS directory is.
  u16(2, 8);
  for (const [i, [tag, type, count]] of [
    [0x0112, 3, 1],
    [0x8825, 4, 1],
  ].entries()) {
    u16(tag, 10 + i * 12);
    u16(type, 12 + i * 12);
    u32(count, 14 + i * 12);
  }
  u16(orientation, 18);
  u32(38, 30);
  // The GPS directory: the latitude, as degrees over 1.
  u16(1, 38);
  u16(2, 40);
  u16(5, 42);
  u32(1, 44);
  u32(66, 48);
  u32(52, 66);
  u32(1, 70);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
}

/** `photo` with `payload` in a metadata segment (APP1, where EXIF and XMP go) at its start. */
export function withApp1(photo: Buffer, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([photo.subarray(0, 2), head, payload, photo.subarray(2)]);
}

/** PHOTO with an EXIF orientation: 6 is a phone held upright, to be turned a quarter clockwise. */
export const taggedPhoto = (orientation = 6, o?: { big?: boolean }): Buffer => withApp1(PHOTO, exif(orientation, o));

/** A JPEG's width and height, from its frame header. */
export function jpegSize(jpeg: Buffer): [width: number, height: number] {
  const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  return [jpeg.readUInt16BE(frame + 7), jpeg.readUInt16BE(frame + 5)];
}
