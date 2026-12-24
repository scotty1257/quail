import { untilAnswered } from './connection';

/**
 * How long the engine waits for a picture it asked the page for, of the 3D viewer (SNAPSHOT_TIMEOUT_MS in
 * src/engine/viewerlink.ts) or of a mockup (PICTURE_TIMEOUT_MS in src/engine/mockuplink.ts). It calls a later one stale.
 */
export const PICTURE_WAIT_MS = 15_000;

/**
 * Sends the page's answer to a request for a picture, and again when the connection dropped before the engine had it:
 * the model is waiting for it. Only for as long as the engine waits, so that a picture too slow for a poor line can't
 * go on dropping every new connection. The engine refuses one that is late or came twice, which the owner need not hear.
 */
export function sendPicture(send: () => Promise<unknown>): void {
  const wantedUntil = Date.now() + PICTURE_WAIT_MS;
  untilAnswered(async () => {
    if (Date.now() < wantedUntil) await send();
  }).catch(() => {});
}
