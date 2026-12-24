import { describe, expect, it } from 'vitest';
import { MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import { photoTurn } from '../src/util/exif';
import {
  type Attachment,
  attachmentFrom,
  base64Length,
  bytesBase64,
  type Encoding,
  EXPORT_ATTEMPTS,
  exportAttempts,
  imagesLength,
  MAX_SENT_PIXELS,
  messageRoom,
  openedPicture,
  pickExport,
  sentSize,
  shareRoom,
  VECTOR_MIME,
  vectorSize,
} from '../web/src/attachment';
import { fitTogether, LEAST_SHARE, refusalLine, type Shrink } from '../web/src/fitpictures';
import { exif, PHOTO, taggedPhoto, withApp1 } from './fake-photo';

/** A picture of `chars` base64 characters that starts as a PNG or a JPEG does. */
const picture = (name: string, chars: number, start = 'iVBORw0KGgo'): Attachment =>
  attachmentFrom(start.padEnd(chars, 'A'), 0, name);

/** A stand-in for the canvas: fills the room it is given, and records what it was asked for. */
function shrinker(o: { unreadable?: (file: Blob) => Promise<boolean> } = {}) {
  const asked: { file: Blob; mime: string; room: number }[] = [];
  const shrink: Shrink = async (file, mime, room) => {
    asked.push({ file, mime, room });
    if (await o.unreadable?.(file)) throw new Error('The source image could not be decoded.');
    return { mime: 'image/jpeg', data: '/9j/'.padEnd(room, 'B') };
  };
  return { shrink, asked };
}

const room = messageRoom();

describe("a message's room for pictures", () => {
  it('is the frame less a reserve for the words, and less the words themselves when they are longer', () => {
    expect(messageRoom()).toBe(messageRoom('hello'));
    expect(messageRoom()).toBeGreaterThan(MAX_FRAME_BYTES * 0.9);
    expect(messageRoom('é'.repeat(200_000))).toBeLessThan(MAX_FRAME_BYTES - 400_000);
    expect(messageRoom('a'.repeat(MAX_FRAME_BYTES))).toBeLessThan(0);
  });

  it('is shared evenly, but for the pictures that want less than an even share', () => {
    expect(shareRoom([{ size: 900 }, { size: 900 }], 1006)).toEqual([500, 500]);
    expect(shareRoom([{ size: 5000 }, { size: 100 }, { size: 5000 }], 1009)).toEqual([450, 100, 450]);
    expect(shareRoom([{ size: 40 }, { size: 60 }], 1000)).toEqual([40, 60]);
    expect(shareRoom([{ size: 100 }, { size: 700, fixed: true }], 1000)).toEqual([100, 700]);
    expect(shareRoom([], 1000)).toEqual([]);
  });
});

describe('the size a picture is made smaller at', () => {
  it('has about twice the pixels the local vision model reads, in the same shape', () => {
    expect(sentSize({ width: 4032, height: 3024 })).toEqual({ width: 2365, height: 1774 });
    expect(MAX_SENT_PIXELS).toBeGreaterThan(2116 * 32 * 32);
    expect(sentSize({ width: 1280, height: 800 })).toEqual({ width: 1280, height: 800 });
  });

  it('goes below that only when no quality fits, and lands close under the room', async () => {
    const tried: Encoding[] = [];
    const sizeOf = (e: Encoding) => {
      tried.push(e);
      return Math.round((e.mime === 'image/png' ? 8e6 : 3e6 * (e.quality ?? 1)) * (e.scale ?? 1) ** 1.7);
    };
    const chosen = await pickExport('image/png', room, sizeOf);
    expect(tried.slice(0, 4)).toEqual(EXPORT_ATTEMPTS);
    expect(chosen).toMatchObject({ mime: 'image/jpeg', quality: 0.72 });
    const used = base64Length(sizeOf(chosen as Encoding));
    expect(used).toBeLessThanOrEqual(room);
    expect(used).toBeGreaterThan(room * 0.8);
    expect(tried.length).toBeLessThan(9);
  });
});

describe('fitting pictures in one message', () => {
  it('leaves pictures that fit as they came, byte for byte, and asks the browser for nothing', async () => {
    const { shrink, asked } = shrinker();
    const [a, b] = [picture('a.png', 400_000), picture('b.jpg', 400_000, '/9j/')];
    const fitted = await fitTogether([a], [b], room, shrink);
    expect(fitted).toEqual({ box: [a], added: [b], refused: [], fits: true });
    expect(fitted.box[0]).toBe(a);
    expect(fitted.added[0]).toBe(b);
    expect(asked).toEqual([]);
  });

  it('makes a 4 MB photo as large as the message has room for, and keeps the file it came from', async () => {
    const { shrink, asked } = shrinker();
    const photo = picture('IMG_1.jpg', 5_400_000, '/9j/');
    const { added, fits } = await fitTogether([], [photo], room, shrink);
    expect(fits).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0].room).toBeGreaterThan(room - 10);
    expect(added[0]).toMatchObject({ id: photo.id, name: 'IMG_1.jpg', mime: 'image/jpeg' });
    expect(imagesLength([added[0].data])).toBeLessThanOrEqual(room);
    expect(openedPicture(added[0])).toMatchObject({ name: 'IMG_1.jpg', file: added[0].whole?.file });
    expect(added[0].whole?.file.size).toBe(4_050_000);
  });

  it('makes the one attached before smaller again, from its own file, when another comes', async () => {
    const { shrink, asked } = shrinker();
    const first = (await fitTogether([], [picture('1.png', 5_000_000)], room, shrink)).added;
    const second = await fitTogether(first, [picture('2.png', 5_000_000)], room, shrink);
    expect(asked[1].file).toBe(first[0].whole?.file);
    expect(asked[1].mime).toBe('image/png');
    expect(asked[1].room).toBe(asked[2].room);
    expect(imagesLength([...second.box, ...second.added].map((a) => a.data))).toBeLessThanOrEqual(room);
    // A small one beside them keeps its bytes.
    const icon = picture('icon.png', 2_000);
    const third = await fitTogether([...second.box, ...second.added], [icon], room, shrink);
    expect(third.added[0]).toBe(icon);
    expect(third.fits).toBe(true);
  });

  it('makes one larger again, from its own file, once it has the room of the ones removed', async () => {
    const { shrink, asked } = shrinker();
    const three = [picture('a', 4_000_000), picture('b', 4_000_000), picture('c', 4_000_000)];
    const crowded = (await fitTogether([], three, room, shrink)).added;
    const [b] = (await fitTogether([crowded[1]], [], room, shrink)).box;
    expect(b.data.length).toBeGreaterThan(crowded[1].data.length * 2.9);
    expect(asked.at(-1)?.file).toBe(crowded[1].whole?.file);
    // Not again for a little more room, or when nothing has changed.
    const asks = asked.length;
    expect((await fitTogether([b], [], room, shrink)).box[0]).toBe(b);
    expect((await fitTogether([b], [], room * 1.1, shrink)).box[0]).toBe(b);
    expect(asked).toHaveLength(asks);
  });

  it('makes a marked-up picture smaller from its marked-up bytes, never from the picture before the marks', async () => {
    const { shrink, asked } = shrinker();
    const [shrunk] = (await fitTogether([], [picture('secret.png', 5_000_000)], room, shrink)).added;
    // As replaceAttachment leaves it: the export's name, type and bytes under the old id.
    const marked = 'iVBORw0KGgo'.padEnd(900_000, 'M');
    const edited: Attachment = {
      id: shrunk.id,
      name: 'secret-edited.png',
      mime: 'image/png',
      data: marked,
      edited: true,
    };
    const { box } = await fitTogether([edited], [picture('2.png', 5_000_000)], room, shrink);
    const from = asked[1].file;
    expect(bytesBase64(new Uint8Array(await from.arrayBuffer()))).toBe(marked);
    expect(box[0].edited).toBe(true);
  });

  it('refuses the pictures there is no room left for, by name, and keeps the ones there is', async () => {
    const { shrink } = shrinker();
    const many = Array.from({ length: 12 }, (_, i) => picture(`IMG_${i + 1}.jpg`, 5_000_000, '/9j/'));
    const { added, refused, fits } = await fitTogether([], many, room, shrink);
    expect(fits).toBe(true);
    expect(added).toHaveLength(Math.floor(room / LEAST_SHARE));
    expect(refused.map((r) => r.name)).toEqual(['IMG_11.jpg', 'IMG_12.jpg']);
    expect(refusalLine(refused)).toBe(
      '2 pictures were not attached, because this message has no room for more. Send them in the next one.',
    );
  });

  it('refuses one the browser cannot read, and gives its share to the others', async () => {
    const broken = picture('huge.png', 5_000_000, 'iVBORw0KGgoX');
    const { shrink } = shrinker({
      unreadable: async (f) => (await f.slice(0, 9).arrayBuffer()).byteLength === 9 && f.size === 3_750_000,
    });
    const photo = picture('IMG_1.jpg', 4_000_000, '/9j/');
    const { added, refused } = await fitTogether([], [broken, photo], room, shrink);
    expect(added.map((a) => a.name)).toEqual(['IMG_1.jpg']);
    expect(added[0].data.length).toBeGreaterThan(room - 10);
    expect(refused).toEqual([{ name: 'huge.png', why: 'unreadable' }]);
    expect(refusalLine(refused)).toBe(
      '“huge.png” was not attached, because this browser could not read it. Save it as a JPEG or PNG and attach that.',
    );
  });

  it('keeps one attached before that cannot be made smaller, and says when the message is full because of it', async () => {
    const { shrink } = shrinker({ unreadable: async () => true });
    const odd = picture('odd.gif', 950_000, 'R0lGOD');
    const { box, added, refused, fits } = await fitTogether([odd], [picture('2.png', 60_000)], room, shrink);
    expect(box[0]).toBe(odd);
    expect(added).toEqual([]);
    expect(refusalLine(refused)).toBe(
      '“2.png” was not attached, because this message has no room for another picture. Send it in the next one.',
    );
    expect(fits).toBe(true);
    // Alone and too large with nothing to leave out.
    const alone = await fitTogether([picture('big.gif', 1_200_000, 'R0lGOD')], [], room, shrink);
    expect(alone.fits).toBe(false);
  });
});

describe('a drawing whose file is much smaller than its picture', () => {
  it('grows back like a photo when the picture it was made smaller for is removed', async () => {
    const full = 700_000;
    const shrink: Shrink = async (_, mime, share) => ({
      mime: 'image/png',
      data: 'iVBORw0KGgo'.padEnd(mime === VECTOR_MIME ? Math.min(full, share) : share, 'A'),
    });
    const svg = attachmentFrom(btoa('<svg xmlns="http://www.w3.org/2000/svg"/>'), 0, 'logo.svg', VECTOR_MIME);
    const [alone] = (await fitTogether([], [svg], room, shrink)).added;
    expect(alone.data).toHaveLength(full);
    const { box } = await fitTogether([alone], [picture('photo.jpg', 5_000_000, '/9j/')], room, shrink);
    expect(box[0].data.length).toBeLessThan(full * 0.8);
    expect((await fitTogether(box, [], room, shrink)).box[0].data).toHaveLength(full);
  });
});

describe('a photo whose EXIF tag says to turn it', () => {
  const attach = (photo: Buffer, name = 'IMG_1.jpg') => attachmentFrom(photo.toString('base64'), 0, name);
  /** A stand-in for the canvas, which draws a photo upright and leaves its metadata behind. */
  function turner() {
    const asked: { mime: string; room: number }[] = [];
    const shrink: Shrink = async (_, mime, room) => {
      asked.push({ mime, room });
      return { mime: 'image/jpeg', data: PHOTO.toString('base64') };
    };
    return { shrink, asked };
  }

  it('is turned as it is attached, since model servers ignore the tag, and keeps its metadata', async () => {
    const { shrink, asked } = turner();
    const [photo, plain] = [attach(taggedPhoto(6)), attach(taggedPhoto(1), 'plain.jpg')];
    const { added, refused } = await fitTogether([], [photo, plain], room, shrink);
    expect(refused).toEqual([]);
    // Only the one that lies on its side is touched.
    expect(asked).toHaveLength(1);
    expect(added[1]).toBe(plain);
    expect(added[0]).toMatchObject({ id: photo.id, name: 'IMG_1.jpg', mime: 'image/jpeg' });
    const sent = Buffer.from(added[0].data, 'base64');
    expect(photoTurn(sent)).toBe(1);
    expect(sent).toEqual(withApp1(PHOTO, exif(1)));
    // The upright copy is the picture now: nothing is left to turn or to grow back from.
    expect(added[0]).not.toHaveProperty('whole');
  });

  it('leaves the turned copy room for its metadata', async () => {
    const { shrink, asked } = turner();
    const photo = attach(taggedPhoto(8));
    await fitTogether([], [photo], room, shrink);
    expect(asked[0].room).toBeLessThanOrEqual(room - base64Length(exif(8).length));
  });

  it('is made smaller like any other when it is too large, without being turned first', async () => {
    const { shrink, asked } = shrinker();
    const large = attach(Buffer.concat([taggedPhoto(6), Buffer.alloc(3_000_000)]));
    const { added } = await fitTogether([], [large], room, shrink);
    expect(asked).toHaveLength(1);
    expect(added[0].whole?.file.size).toBe(taggedPhoto(6).length + 3_000_000);
  });

  it('goes as it came when the browser cannot turn it', async () => {
    const { shrink } = shrinker({ unreadable: async () => true });
    const photo = attach(taggedPhoto(6));
    expect(await fitTogether([], [photo], room, shrink)).toMatchObject({ added: [photo], refused: [] });
  });
});

describe('a picture of a type models do not read', () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>').toString('base64');
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(300)]).toString(
    'base64',
  );

  it('is converted as it is attached, however small it is, and keeps the file it came as', async () => {
    const { shrink, asked } = shrinker();
    const logo = attachmentFrom(svg, 0, 'logo.svg', 'image/svg+xml');
    const png = picture('shot.png', 400);
    const { added, refused } = await fitTogether([], [logo, png], room, shrink);
    expect(refused).toEqual([]);
    expect(added[0]).toMatchObject({ id: logo.id, name: 'logo.svg', mime: 'image/jpeg' });
    expect(added[0].data.startsWith('/9j/')).toBe(true);
    expect(added[0].whole?.mime).toBe('image/svg+xml');
    expect(await added[0].whole?.file.text()).toContain('<svg');
    // The PNG beside it still goes byte for byte.
    expect(added[1]).toBe(png);
    expect(asked.map((a) => a.mime)).not.toContain('image/png');
  });

  it('is told by its bytes, not by the name or type the browser gives the file', async () => {
    const { shrink, asked } = shrinker();
    const { added } = await fitTogether([], [attachmentFrom(heic, 0, 'IMG_1.png', 'image/png')], room, shrink);
    expect(asked).toHaveLength(1);
    expect(added[0].data.startsWith('/9j/')).toBe(true);
  });

  it('is refused in words when the browser cannot read it, and the others are attached', async () => {
    const { shrink } = shrinker({ unreadable: async () => true });
    const png = picture('shot.png', 400);
    const got = await fitTogether([], [attachmentFrom(heic, 0, 'IMG_1.heic', 'image/heic'), png], room, shrink);
    expect(got.added).toEqual([png]);
    expect(refusalLine(got.refused)).toBe(
      '“IMG_1.heic” was not attached, because this browser could not read it. Save it as a JPEG or PNG and attach that.',
    );
  });

  it('is saved as a PNG when it is a drawing, and as a JPEG when it is a photo', () => {
    for (const drawing of ['image/svg+xml', 'image/bmp']) expect(exportAttempts(drawing)).toEqual(EXPORT_ATTEMPTS);
    for (const photo of ['image/heic', 'image/avif', 'image/tiff'])
      expect(exportAttempts(photo)[0].mime).toBe('image/jpeg');
  });

  it('is drawn large enough to read when it is a vector, which has no pixels of its own', () => {
    expect(vectorSize({ width: 24, height: 12 })).toEqual({ width: 1024, height: 512 });
    expect(vectorSize({ width: 1600, height: 900 })).toEqual({ width: 1600, height: 900 });
    const poster = vectorSize({ width: 20_000, height: 10_000 });
    expect(poster.width * poster.height).toBeLessThanOrEqual(MAX_SENT_PIXELS * 1.01);
  });
});
