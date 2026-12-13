import { describe, expect, it } from 'vitest';
import { MAX_FRAME_BYTES } from '../src/desktop/protocol/version';
import {
  attachmentFrom,
  base64Bytes,
  base64Length,
  bytesBase64,
  dataUrl,
  drawingFor,
  EXPORT_ATTEMPTS,
  editedName,
  exportAttempts,
  imageRoom,
  MAX_WORKING_EDGE,
  pickExport,
  redactionBlock,
  scaledNotice,
  sniffMime,
  TOO_LARGE_AFTER_EDIT,
  workingSize,
} from '../web/src/attachment';
import { EMPTY_SENT, forgetSend, rememberSend, settleSent } from '../web/src/sent';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const JPEG =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/';

describe('an attached image', () => {
  it('knows its type from its own first bytes, not from a file name', () => {
    expect(sniffMime(PNG)).toBe('image/png');
    expect(sniffMime(JPEG)).toBe('image/jpeg');
    expect(sniffMime('R0lGODlhAQABAAAAACw=')).toBe('image/gif');
    expect(sniffMime('UklGRiIAAABXRUJQVlA4')).toBe('image/webp');
    // Anything else is left for the browser to work out, as the composer always has.
    expect(sniffMime('PHN2ZyB4bWxucz0i')).toBe('image/*');
    expect(sniffMime('')).toBe('image/*');
  });

  it('is shown from a data: address, which the page policy allows for images', () => {
    expect(dataUrl({ mime: 'image/png', data: PNG })).toBe(`data:image/png;base64,${PNG}`);
  });

  it('keeps the name of the file it came from; one that arrives without a name is named by its place', () => {
    expect(attachmentFrom(PNG, 0, 'shot.png')).toMatchObject({ name: 'shot.png', mime: 'image/png', data: PNG });
    expect(attachmentFrom(JPEG, 2)).toMatchObject({ name: 'Image 3', mime: 'image/jpeg', data: JPEG });
    expect(attachmentFrom(PNG, 0, '')).toMatchObject({ name: 'Image 1' });
    expect(attachmentFrom(PNG, 0).id).not.toBe(attachmentFrom(PNG, 0).id);
  });

  it('turns base64 into bytes and back', () => {
    const bytes = base64Bytes(PNG);
    expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(bytesBase64(bytes)).toBe(PNG);
    expect(bytesBase64(new Uint8Array(0))).toBe('');
  });
});

describe("an edited image's name", () => {
  it('keeps the name with "-edited" before an extension that says what it now is', () => {
    expect(editedName('holiday.jpg', 'image/png')).toBe('holiday-edited.png');
    expect(editedName('holiday.JPEG', 'image/jpeg')).toBe('holiday-edited.jpg');
    expect(editedName('Screenshot 2026-12-13 at 10.02.11.png', 'image/png')).toBe(
      'Screenshot 2026-12-13 at 10.02.11-edited.png',
    );
    expect(editedName('Image 2', 'image/png')).toBe('Image 2-edited.png');
  });

  it('does not grow a second suffix when an edited image is edited again', () => {
    expect(editedName('holiday-edited.png', 'image/png')).toBe('holiday-edited.png');
    expect(editedName('holiday-edited.png', 'image/jpeg')).toBe('holiday-edited.jpg');
  });
});

describe('the working canvas', () => {
  it('is the image at its own size up to 4096 px on the long edge', () => {
    expect(MAX_WORKING_EDGE).toBe(4096);
    expect(workingSize({ width: 1280, height: 800 })).toEqual({ width: 1280, height: 800, scaled: false });
    expect(workingSize({ width: 4096, height: 4096 })).toEqual({ width: 4096, height: 4096, scaled: false });
  });

  it('scales a larger image down once, keeping its shape, and says so in plain words', () => {
    const size = workingSize({ width: 8000, height: 6000 });
    expect(size).toEqual({ width: 4096, height: 3072, scaled: true });
    expect(workingSize({ width: 1000, height: 10000 })).toEqual({ width: 410, height: 4096, scaled: true });
    expect(scaledNotice({ width: 8000, height: 6000 }, size)).toBe(
      'This image is 8000 × 6000 px. It is shown and saved at 4096 × 3072 px.',
    );
    expect(scaledNotice({ width: 1280, height: 800 }, workingSize({ width: 1280, height: 800 }))).toBeUndefined();
  });
});

describe('how much room an edited image has', () => {
  it('is what one frame holds, less a reserve for the message, less the other attachments', () => {
    expect(base64Length(3)).toBe(4);
    expect(base64Length(4)).toBe(8);
    expect(base64Length(0)).toBe(0);
    const alone = imageRoom([]);
    expect(alone).toBeLessThan(MAX_FRAME_BYTES);
    expect(alone).toBeGreaterThan(MAX_FRAME_BYTES * 0.9);
    expect(imageRoom(['a'.repeat(1000), 'b'.repeat(500)])).toBeLessThanOrEqual(alone - 1500);
    expect(imageRoom(['a'.repeat(2 * MAX_FRAME_BYTES)])).toBe(0);
  });
});

describe('choosing how an edited image is saved', () => {
  const room = imageRoom([]);
  const fits = Math.floor((room * 3) / 4) - 16;
  const jpegs = EXPORT_ATTEMPTS.filter((a) => a.mime === 'image/jpeg');

  it('tries PNG first, then JPEG at high quality and two steps lower', () => {
    expect(EXPORT_ATTEMPTS[0]).toEqual({ mime: 'image/png' });
    expect(jpegs.map((a) => a.quality)).toEqual([0.92, 0.82, 0.72]);
    expect(exportAttempts('image/png')).toEqual(EXPORT_ATTEMPTS);
  });

  it('saves a PNG source as a PNG when it fits', async () => {
    expect(await pickExport('image/png', room, (a) => (a.mime === 'image/png' ? 500_000 : 90_000))).toEqual({
      mime: 'image/png',
    });
  });

  it('turns a PNG that does not fit into a JPEG before refusing it', async () => {
    const tried: string[] = [];
    const result = await pickExport('image/png', room, (a) => {
      tried.push(a.mime);
      return a.mime === 'image/png' ? fits + 4096 : 1000;
    });
    expect(result).toEqual(jpegs[0]);
    expect(tried).toEqual(['image/png', 'image/jpeg']);
  });

  it('refuses in plain words when nothing fits', async () => {
    expect(await pickExport('image/png', room, () => 9e6)).toBeUndefined();
    expect(await pickExport('image/jpeg', room, () => 9e6)).toBeUndefined();
    expect(TOO_LARGE_AFTER_EDIT).toBe(
      'That image is too large to attach after editing. Crop it or attach a smaller one.',
    );
  });

  it('saves every source that is not a PNG as a JPEG: JPEG, WebP, GIF, HEIC or a type the page cannot name', () => {
    for (const mime of ['image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/avif', 'image/*']) {
      expect(exportAttempts(mime), mime).toEqual(jpegs);
    }
  });

  it('never tries a photo as a PNG, however small the PNG would be', async () => {
    const tried: string[] = [];
    expect(
      await pickExport('image/webp', room, (a) => {
        tried.push(a.mime);
        return 1000;
      }),
    ).toEqual(jpegs[0]);
    expect(tried).toEqual(['image/jpeg']);
  });

  it('steps the quality down until the photo fits: one that is sent unedited is not refused for one mark', async () => {
    // A 684 KB JPEG that grows when it is encoded again at high quality.
    const sizes: Record<string, number> = { '0.92': 900_000, '0.82': 760_000, '0.72': 640_000 };
    expect(await pickExport('image/jpeg', room, (a) => sizes[String(a.quality)])).toEqual(jpegs[2]);
    expect(await pickExport('image/jpeg', room, (a) => (a.quality === 0.82 ? fits : 9e6))).toEqual(jpegs[1]);
  });

  it('counts the other attachments: an image that fits alone may not fit beside them', async () => {
    const size = () => 300_000;
    expect(await pickExport('image/png', imageRoom([]), size)).toEqual({ mime: 'image/png' });
    expect(await pickExport('image/png', imageRoom(['x'.repeat(800_000)]), size)).toBeUndefined();
  });

  it('asks for each size only when it is needed, since encoding a large image is slow', async () => {
    const asked: string[] = [];
    await pickExport('image/jpeg', room, (a) => {
      asked.push(`${a.mime} ${a.quality}`);
      return 1000;
    });
    expect(asked).toEqual(['image/jpeg 0.92']);
  });

  it('draws for the encoding: a JPEG gets its black areas on 16-pixel blocks and white paper, a PNG neither', () => {
    expect(drawingFor({ mime: 'image/png' })).toEqual({ block: 1 });
    expect(drawingFor({ mime: 'image/jpeg' })).toEqual({ block: 16, paper: '#ffffff' });
    // The screen draws as the first encoding tried will, so what is sent is what was shown.
    expect(redactionBlock('image/png')).toBe(1);
    expect(redactionBlock('image/webp')).toBe(16);
  });
});

describe('the images a page remembers sending', () => {
  const user = (id: string, text: string) => ({ id, kind: 'user' as const, text });

  it('shows them under the message they went with, once the transcript shows that message', () => {
    let state = settleSent(EMPTY_SENT, [user('a', 'hello')]);
    state = rememberSend(state, { text: 'what is this?', images: ['AAA', 'BBB'] }).state;
    expect(state.byBlock).toEqual({});
    state = settleSent(state, [user('a', 'hello'), user('b', 'what is this?')]);
    expect(state.byBlock).toEqual({ b: ['AAA', 'BBB'] });
    expect(state.pending).toEqual([]);
  });

  it('does not give them to an earlier message with the same words', () => {
    let state = settleSent(EMPTY_SENT, [user('a', 'what is this?')]);
    state = rememberSend(state, { text: 'what is this?', images: ['AAA'] }).state;
    state = settleSent(state, [user('a', 'what is this?')]);
    expect(state.byBlock).toEqual({});
    state = settleSent(state, [user('a', 'what is this?'), user('b', 'what is this?')]);
    expect(state.byBlock).toEqual({ b: ['AAA'] });
  });

  it('matches queued messages in the order they were sent', () => {
    let state = EMPTY_SENT;
    state = rememberSend(state, { text: 'same', images: ['ONE'] }).state;
    state = rememberSend(state, { text: 'same', images: ['TWO'] }).state;
    state = settleSent(state, [user('a', 'same')]);
    state = settleSent(state, [user('a', 'same'), user('b', 'same')]);
    expect(state.byBlock).toEqual({ a: ['ONE'], b: ['TWO'] });
  });

  it('forgets a send that failed, so its images do not land on a later message', () => {
    const remembered = rememberSend(EMPTY_SENT, { text: 'hi', images: ['AAA'] });
    const state = settleSent(forgetSend(remembered.state, remembered.send), [user('a', 'hi')]);
    expect(state.byBlock).toEqual({});
  });

  it('returns the same state when nothing changed, so a render can call it freely', () => {
    const state = settleSent(EMPTY_SENT, [user('a', 'hello')]);
    expect(settleSent(state, [user('a', 'hello')])).toBe(state);
  });

  it('keeps only the newest unmatched sends, so a message that never shows cannot pile up images', () => {
    let state = EMPTY_SENT;
    for (let i = 0; i < 40; i += 1) state = rememberSend(state, { text: `m${i}`, images: ['X'] }).state;
    expect(state.pending.length).toBeLessThanOrEqual(16);
    expect(state.pending.at(-1)?.text).toBe('m39');
  });
});

describe("an attached image's type when its bytes do not show it", () => {
  it("takes the browser's word for the file, and only when it is an image", () => {
    expect(attachmentFrom('PHN2ZyB4bWxucz0i', 0, 'logo.svg', 'image/svg+xml').mime).toBe('image/svg+xml');
    expect(attachmentFrom('PHN2ZyB4bWxucz0i', 0, 'logo.svg', 'text/html').mime).toBe('image/*');
    // The bytes win when they do show it: a PNG named .jpg is a PNG.
    expect(attachmentFrom('iVBORw0KGgo=', 0, 'shot.jpg', 'image/jpeg').mime).toBe('image/png');
  });
});
