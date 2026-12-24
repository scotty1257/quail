import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Message } from 'ollama';
import type { StoredMessage } from '../agent/request';

/**
 * The images of saved conversations. A message's images go to the model again with every request, so a conversation
 * that is opened again needs them back exactly as they were sent: the same base64, or the server's cached prefix breaks
 * at the first one. They are kept beside the messages and not in them, because listing, searching and inspecting
 * conversations parse the messages, and a few photos would make each of those read megabytes.
 */

/** The trigger removes a conversation's images with its row, on whatever path the row goes. */
export const IMAGES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_images (
    session TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE (session, id)
  );
  CREATE TRIGGER IF NOT EXISTS session_images_ad AFTER DELETE ON sessions BEGIN
    DELETE FROM session_images WHERE session = old.id; END;
`;

type Images = NonNullable<Message['images']>;

/** A message as its row holds it: the ids of its images in place of the images. */
type SavedMessage = StoredMessage & { imageIds?: string[] };

const base64 = (image: Images[number]) => (typeof image === 'string' ? image : Buffer.from(image).toString('base64'));

/** Ids already worked out, by the message's own list: a conversation is saved after every step, all of it each time. */
const known = new WeakMap<Images, string[]>();

/** What each image of a message is called, in the database and by a page that asks for it: the hash of its base64. */
export function imageIds(images: Images): string[] {
  const ids = known.get(images) ?? images.map((i) => createHash('sha256').update(base64(i)).digest('hex'));
  known.set(images, ids);
  return ids;
}

/** The message to put in the row: its images named, not held. */
export function withoutImages(m: Message): Message {
  const { images, ...rest } = m;
  return images?.length ? ({ ...rest, imageIds: imageIds(images) } as SavedMessage) : rest;
}

/**
 * Keeps the images `messages` hold under `session`, and drops the ones no message names any more (a deleted turn, a
 * compaction). Run in the transaction that writes the messages. A message loaded and not given its images back still
 * names them, so saving it loses none.
 */
export function saveImages(handle: DatabaseSync, session: string, messages: readonly Message[]): void {
  const rows = handle.prepare('SELECT id FROM session_images WHERE session = ?').all(session) as { id: string }[];
  const unused = new Set(rows.map((r) => r.id));
  const stored = new Set(unused);
  for (const m of messages as readonly SavedMessage[]) {
    for (const id of m.imageIds ?? []) unused.delete(id);
    if (!m.images?.length) continue;
    const { images } = m;
    imageIds(images).forEach((id, i) => {
      unused.delete(id);
      if (stored.has(id)) return;
      handle
        .prepare('INSERT INTO session_images (session, id, data) VALUES (?, ?, ?)')
        .run(session, id, base64(images[i]));
      stored.add(id);
    });
  }
  for (const id of unused) handle.prepare('DELETE FROM session_images WHERE session = ? AND id = ?').run(session, id);
}

/**
 * Loaded messages with their images put back. One whose data is missing is counted in the message's `imagesGone`, which
 * tells the model, the owner and the page (StoredMessage), so none of them takes the message for one without images.
 */
export function restoreImages(handle: DatabaseSync, session: string, messages: Message[]): Message[] {
  if (!messages.some((m) => (m as SavedMessage).imageIds)) return messages;
  const read = handle.prepare('SELECT data FROM session_images WHERE session = ? AND id = ?');
  return messages.map((m) => {
    const { imageIds: saved, ...rest } = m as SavedMessage;
    if (!saved) return m;
    const ids = Array.isArray(saved) ? saved : [saved];
    const found = ids.flatMap((id) => {
      const row = typeof id === 'string' ? (read.get(session, id) as { data: string } | undefined) : undefined;
      return row ? [{ id, data: row.data }] : [];
    });
    const back: StoredMessage = { ...rest };
    if (found.length) {
      back.images = found.map((f) => f.data);
      known.set(
        back.images,
        found.map((f) => f.id),
      );
    }
    const gone = (rest.imagesGone ?? 0) + ids.length - found.length;
    if (gone) back.imagesGone = gone;
    return back;
  });
}
