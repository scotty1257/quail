import type { Connection } from './connection';

/** A tool's saved image as the page holds it: the bytes from the engine and the type it said they are. */
export interface ToolImageBytes {
  bytes: ArrayBuffer;
  mime: string;
}

/** Fetches one saved image by its absolute path; what the transcript is given so it can draw tool images. */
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

/**
 * The image may well exist but the read never got an answer: the connection dropped or is offline. Not "not found":
 * the tile keeps loading and the read is tried again.
 */
export class ImageUnreachable extends Error {
  constructor() {
    super('The connection dropped');
  }
}

/**
 * Reads one image through `image.read`, the engine's reply and then one binary message. Kept out of the component so
 * a test can call it. A dropped connection (RequestError code 'offline') becomes ImageUnreachable; any other
 * failure, not only a missing file, becomes ImageNotFound.
 */
export async function readToolImage(
  connection: Pick<Connection, 'requestBinary'>,
  sessionId: string,
  path: string,
): Promise<ToolImageBytes> {
  try {
    const { result, bytes } = await connection.requestBinary('image.read', { sessionId, path });
    return { bytes, mime: typeof result.mime === 'string' ? result.mime : 'image/png' };
  } catch (e) {
    if ((e as { code?: unknown } | undefined)?.code === 'offline') throw new ImageUnreachable();
    throw new ImageNotFound();
  }
}
