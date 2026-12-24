import type { Message } from 'ollama';
import { replyShown } from '../interaction/strip';
import { BackendError, isContextOverflow } from '../llm/backend';
import type { StoredMessage } from './request';

/*
 * A picture the model server turned down. Every request carries the whole conversation, so one picture a server can't
 * read failed every message after it too. It stays in the conversation, where the owner sees it and a retry sends it
 * again (to another model, say), and later requests leave it out.
 */

/** What a request says to the model in place of a picture that is left out. */
export const PICTURE_LEFT_OUT = '[the picture sent with this message is left out: the model server refused it]';

/** What the owner is told after the server's own error. */
const LEFT_OUT_FROM_HERE =
  'The picture stays in this conversation but is left out of the next messages, so you can go on without it. To send it again, use /retry.';

/** Statuses that say the request itself was at fault. Not 402 (no credit), 401 or 403 (the key) or 429 (the rate). */
const AT_FAULT = new Set([400, 413, 415, 422]);

/**
 * Whether a server may have turned a request down for a picture in it. llama-server says so ("Failed to load image or
 * audio file"), but a provider's 400 often gives no reason, so any refusal of the request counts, except one for a
 * full context. An error that names images counts whatever its status: llama-server answers 500 when the model has no
 * projector, and OpenRouter 404 when no endpoint takes images.
 */
export function mayRefusePicture(e: unknown): e is BackendError {
  if (!(e instanceof BackendError) || isContextOverflow(e.message)) return false;
  if (e.kind === 'bad_request') return e.status !== undefined && AT_FAULT.has(e.status);
  return (e.kind === 'server' || e.kind === 'model_not_found') && /\bimages?\b/i.test(e.message);
}

/** A reply the model wrote, not only the note that the turn was stopped before it wrote one. */
function isReply(m: Message): boolean {
  if (m.role !== 'assistant') return false;
  const { text, interrupted } = replyShown(m.content);
  return !interrupted || text !== '' || !!m.tool_calls?.length;
}

/**
 * The messages with the owner's pictures that no reply has followed marked to be left out of requests; the same
 * objects where nothing changed. A picture the model has answered was read, so it stays: the error is about
 * something else.
 */
export function leaveOutRefused(messages: readonly StoredMessage[]): StoredMessage[] {
  const answered = messages.findLastIndex(isReply);
  return messages.map((m, i) =>
    i > answered && m.role === 'user' && m.images?.length && !m.pictureRefused ? { ...m, pictureRefused: true } : m,
  );
}

/** The server's error with what became of the picture after it. */
export function pictureRefusal(e: BackendError): BackendError {
  return new BackendError(`${e.message.trimEnd().replace(/(?<![.!?])$/, '.')} ${LEFT_OUT_FROM_HERE}`, e.kind, e.status);
}
