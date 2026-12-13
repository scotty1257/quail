import type { Message } from 'ollama';

/**
 * How many tool results keep their image in the conversation: screenshots (the screen tool) and 3D snapshots (view3d)
 * alike. A picture costs about 1,000–1,500 prompt tokens on a vision model, and quail's token estimate doesn't count
 * images, so they can't pile up unbounded. But dropping an image edits an earlier message, and the server then re-reads
 * everything after it (the cache prefix breaks there). Dropping the oldest at every new picture (keep the last 2)
 * re-reads about two pictures' worth of history each time; letting them collect until there are more than this many
 * and then dropping all but the newest re-reads that history once per MAX_IMAGES pictures instead, so it costs about
 * a third as much prefill for at most ~5k tokens of images held. Compaction-only pruning would never re-read, but the
 * images would be invisible to the context budget until then.
 */
export const MAX_IMAGES = 3;

/** What replaces a dropped picture, after its result's text. */
export const IMAGE_REMOVED = '[earlier image removed]';

/**
 * Drops the images of all but the newest tool result that carries one once more than `max` do (see MAX_IMAGES for
 * why), keeping their text with IMAGE_REMOVED after it. Replaces those messages in `messages` and says whether it
 * changed any, so the caller can tell the request recorder the history was rewritten on purpose.
 */
export function pruneImages(messages: Message[], max = MAX_IMAGES): boolean {
  const at = messages.flatMap((m, i) => (m.role === 'tool' && m.images?.length ? [i] : []));
  if (at.length <= max) return false;
  for (const i of at.slice(0, -1)) {
    const { images: _images, ...rest } = messages[i];
    messages[i] = { ...rest, content: `${rest.content}\n${IMAGE_REMOVED}` };
  }
  return true;
}
