import { type Connection, type MethodParams, untilAnswered } from './connection';

/** A tool's saved image as the page holds it: the bytes from the engine and the type it said they are. */
export interface ToolImageBytes {
  bytes: ArrayBuffer;
  mime: string;
}

/**
 * Fetches one saved image: a tool's by its absolute path, or one sent with a message by its id. What the transcript is
 * given so it can draw them.
 */
export type ReadToolImage = (path: string) => Promise<ToolImageBytes>;

/**
 * The image could not be had: the file is gone (a reopened conversation whose folder was cleaned), the path is
 * outside the session's images, or the engine refused. All read the same to the owner, so the tile says one thing.
 */
export class ImageNotFound extends Error {
  constructor() {
    super('Image not found');
  }
}

/** Reads a tool's saved image by its path. */
export const readToolImage = (connection: Reads, sessionId: string, path: string): Promise<ToolImageBytes> =>
  readImage(connection, { sessionId, path });

/** Reads an image sent with a message, by the id its replayed message names it with. */
export const readSentImage = (connection: Reads, sessionId: string, sent: string): Promise<ToolImageBytes> =>
  readImage(connection, { sessionId, sent });

type Reads = Pick<Connection, 'requestBinary'>;

/**
 * Reads one image through `image.read`, the engine's reply and then one binary message. Kept out of the component so
 * a test can call it. Over a dropped connection it goes on waiting and reads again on the next one, so the tile stays
 * loading for as long as the page is offline; any refusal, not only a missing file, becomes ImageNotFound.
 */
async function readImage(connection: Reads, wanted: MethodParams<'image.read'>): Promise<ToolImageBytes> {
  try {
    const { result, bytes } = await untilAnswered(() => connection.requestBinary('image.read', wanted));
    return { bytes, mime: typeof result.mime === 'string' ? result.mime : 'image/png' };
  } catch {
    throw new ImageNotFound();
  }
}
