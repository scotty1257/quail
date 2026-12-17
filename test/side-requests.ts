import type { FakeRequest, Reply } from './fake-ollama';

/**
 * Telling quail's standalone side requests apart in a fake server's log, and answering them. They are not
 * continuations of the conversation, so they carry none of its system prompt.
 */

/** A request for digests of old tool output. */
export const isDigestRequest = (r: Pick<FakeRequest, 'messages'>) =>
  r.messages[0]?.role === 'system' && r.messages[0].content.startsWith('You compact old tool output');

/** A request to fold turns about to be dropped into the pinned facts. */
export const isDroppedTurnsRequest = (r: Pick<FakeRequest, 'messages'>) =>
  r.messages.length === 1 && r.messages[0].content.startsWith('<earlier_turns>');

/** The ids of the outputs a digest request asks about. */
export const digestIds = (r: Pick<FakeRequest, 'messages'>) =>
  [...(r.messages.at(-1)?.content ?? '').matchAll(/<output id="(\d+)"/g)].map((m) => Number(m[1]));

/** A reply that digests every output a digest request asks about as `digest of <id>`. */
export const digestReply = (r: Pick<FakeRequest, 'messages'>): Reply => ({
  content: JSON.stringify({ digests: digestIds(r).map((id) => ({ id, digest: `digest of ${id}` })) }),
});
