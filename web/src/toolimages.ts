import { type Connection, untilAnswered } from './connection';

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
 * Reads one image through `image.read`, the engine's reply and then one binary message. Kept out of the component so
 * a test can call it. Over a dropped connection it goes on waiting and reads again on the next one, so the tile stays
 * loading for as long as the page is offline; any refusal, not only a missing file, becomes ImageNotFound.
 */
export async function readToolImage(
  connection: Pick<Connection, 'requestBinary'>,
  sessionId: string,
  path: string,
): Promise<ToolImageBytes> {
  try {
    const { result, bytes } = await untilAnswered(() => connection.requestBinary('image.read', { sessionId, path }));
    return { bytes, mime: typeof result.mime === 'string' ? result.mime : 'image/png' };
  } catch {
    throw new ImageNotFound();
  }
}
