import { MAX_FRAME_BYTES, REPLY_OVERHEAD_BYTES } from './protocol/version';

/** The room one reply has for its data, in bytes. */
export const REPLY_ROOM = MAX_FRAME_BYTES - REPLY_OVERHEAD_BYTES;

/** How many bytes `value` takes in a reply. */
export const replyBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** The first of `items` that fit in `room`, at least `least` of them however large they are. */
export function firstThatFit<T>(items: T[], room = REPLY_ROOM, least = 0): T[] {
  let left = room;
  const over = items.findIndex((item, i) => {
    left -= replyBytes(item) + 1;
    return left < 0 && i >= least;
  });
  return over < 0 ? items : items.slice(0, over);
}
