import { metadataSize, photoTurn, withMetadataOf } from '../../src/util/exif';
import {
  type Attachment,
  base64Bytes,
  base64Length,
  bytesBase64,
  modelsRead,
  shareRoom,
  sharesLength,
  sniffMime,
} from './attachment';

/*
 * Making a message's pictures fit one frame together, in types models read. A picture that fits is sent byte for byte;
 * one that does not is made smaller, from the file it came as, into its share of the frame (shareRoom). One of another
 * type (an SVG, a HEIC photo) is converted first, whatever its size, and a photo that lies on its side is turned. The
 * canvas work is in picturecanvas.ts, so this runs in a test without a browser.
 */

/**
 * Encodes a picture again in at most `room` base64 characters, or resolves with undefined when it cannot be made that
 * small. Rejects when the browser cannot read the picture.
 */
export type Shrink = (file: Blob, mime: string, room: number) => Promise<Pick<Attachment, 'mime' | 'data'> | undefined>;

/**
 * A file that was not attached, and why: the message is full, the browser cannot read it, it took too long to come, or
 * it is no picture.
 */
export interface Refused {
  name: string;
  why: 'full' | 'unreadable' | 'slow' | 'other';
}

/**
 * The least room a picture is made to fit, in base64 characters: about 900 × 700 px of a photo, where print can still
 * be read. A message holds ten pictures of this size, and the next one is refused rather than all made smaller again.
 */
export const LEAST_SHARE = 90_000;

/** How much more room a picture needs than its copy was made for before it is made again: less would not show. */
const GROWS_FROM = 1.25;

/** What a picture could use of the frame: its own size, or, for a copy, its file's or that of a longer copy before it. */
const wanted = ({ data, whole }: Attachment) =>
  whole ? Math.max(data.length, base64Length(whole.file.size), whole.most ?? 0) : data.length;

/** Whether the picture is a copy that was made for much less than `share`: the ones beside it have gone. */
const grows = (a: Attachment, share: number) => a.whole !== undefined && share > a.whole.room * GROWS_FROM;

/** The pictures of a message once they fit it together. */
export interface Fitted {
  /** What was attached before, in its order; the same objects where nothing changed. */
  box: Attachment[];
  /** The new ones there is room for. */
  added: Attachment[];
  refused: Refused[];
  /** False when what was attached before does not fit even with nothing new beside it. */
  fits: boolean;
}

/**
 * Fits what is attached (`box`) and what is being attached (`added`) into `room` characters of one frame. New pictures
 * the frame has no room for, and those the browser cannot read, are left out and named; one attached before stays, as
 * small as it must be, and is made larger again when there is room.
 */
export async function fitTogether(
  box: Attachment[],
  added: Attachment[],
  room: number,
  shrink: Shrink,
): Promise<Fitted> {
  const refused: Refused[] = [];
  let coming: Attachment[] = [];
  const [alone] = shareRoom([{ size: room }], room);
  for (const a of added) {
    const readable = modelsRead(a.data) ? await upright(a, alone, shrink) : await encodedAgain(a, alone, shrink);
    if (readable) coming.push(readable);
    else refused.push({ name: a.name, why: 'unreadable' });
  }
  /** Pictures attached before that the browser cannot make smaller: they keep their bytes. */
  const fixed = new Set<string>();
  for (;;) {
    const all = [...box, ...coming];
    const shares = shareRoom(
      all.map((a) => (fixed.has(a.id) ? { size: a.data.length, fixed: true } : { size: wanted(a) })),
      room,
    );
    const crowded = shares.some((share, i) => share < Math.min(all[i].data.length, LEAST_SHARE));
    if (crowded || sharesLength(shares) > room) {
      const last = coming.at(-1);
      if (!last) return { box, added: [], refused, fits: false };
      refused.unshift({ name: last.name, why: 'full' });
      coming = coming.slice(0, -1);
      continue;
    }
    const fitted = await fitEach(all, shares, shrink);
    if (Array.isArray(fitted)) {
      return { box: fitted.slice(0, box.length), added: fitted.slice(box.length), refused, fits: true };
    }
    // One could not be read: a new one is left out, one attached before keeps its bytes, and the rest share again.
    if (box.includes(fitted.failed)) fixed.add(fitted.failed.id);
    else {
      refused.push({ name: fitted.failed.name, why: 'unreadable' });
      coming = coming.filter((a) => a !== fitted.failed);
    }
  }
}

/** Each picture in its share, one after another so only one is decoded at a time; or the first that failed. */
async function fitEach(
  all: Attachment[],
  shares: number[],
  shrink: Shrink,
): Promise<Attachment[] | { failed: Attachment }> {
  const fitted: Attachment[] = [];
  for (const [i, a] of all.entries()) {
    if (a.data.length <= shares[i] && !grows(a, shares[i])) {
      fitted.push(a);
      continue;
    }
    const smaller = await encodedAgain(a, shares[i], shrink);
    if (!smaller) return { failed: a };
    fitted.push(smaller);
  }
  return fitted;
}

/** The picture in at most `room` characters, made from the file it came as; undefined when that cannot be done. */
async function encodedAgain(a: Attachment, room: number, shrink: Shrink): Promise<Attachment | undefined> {
  const whole: NonNullable<Attachment['whole']> = a.whole ?? {
    mime: a.mime,
    file: new Blob([base64Bytes(a.data)], { type: a.mime }),
    room,
  };
  const made = await shrink(whole.file, whole.mime, room).catch(() => undefined);
  if (!made) return undefined;
  return { ...a, ...made, whole: { ...whole, room, most: Math.max(whole.most ?? 0, made.data.length) } };
}

/**
 * A photo that fits and whose EXIF tag says to turn it, turned: model servers read its pixels and not the tag
 * (src/util/exif.ts). Its metadata stays, which a canvas would drop, and the copy takes the photo's place, since a
 * picture made from it later is upright too. Any other picture is the same object, and so is one the browser can't
 * turn. One too large to fit is not turned here: what makes it smaller draws it upright.
 */
async function upright(a: Attachment, room: number, shrink: Shrink): Promise<Attachment> {
  const mime = 'image/jpeg';
  if (sniffMime(a.data) !== mime || a.data.length > room) return a;
  const photo = base64Bytes(a.data);
  if (photoTurn(photo) === 1) return a;
  const spare = room - base64Length(metadataSize(photo));
  const turned = await shrink(new Blob([photo], { type: mime }), mime, spare).catch(() => undefined);
  return turned ? { ...a, mime, data: bytesBase64(withMetadataOf(photo, base64Bytes(turned.data))) } : a;
}

/** What the page says about files that were not attached; undefined when all were. */
export function refusalLine(refused: Refused[]): string | undefined {
  const lines = (['unreadable', 'slow', 'full', 'other'] as const).flatMap((why) => {
    const names = refused.filter((r) => r.why === why).map((r) => r.name);
    return names.length ? [NOT_ATTACHED[why](names)] : [];
  });
  return lines.length ? lines.join(' ') : undefined;
}

const NOT_ATTACHED: Record<Refused['why'], (names: string[]) => string> = {
  unreadable: (names) =>
    names.length === 1
      ? `“${names[0]}” was not attached, because this browser could not read it. Save it as a JPEG or PNG and attach that.`
      : `${names.length} pictures were not attached, because this browser could not read them. Save them as JPEG or PNG and attach those.`,
  slow: (names) =>
    names.length === 1
      ? `“${names[0]}” was not attached, because reading it took too long. If it is still downloading, wait for that, then attach it again.`
      : `${names.length} pictures were not attached, because reading them took too long. If they are still downloading, wait for that, then attach them again.`,
  full: (names) =>
    names.length === 1
      ? `“${names[0]}” was not attached, because this message has no room for another picture. Send it in the next one.`
      : `${names.length} pictures were not attached, because this message has no room for more. Send them in the next one.`,
  other: (names) =>
    names.length === 1
      ? `“${names[0]}” was not attached, because only pictures can be. Paste its text, or name its path in your message.`
      : `${names.length} files were not attached, because only pictures can be. Paste their text, or name their paths in your message.`,
};
