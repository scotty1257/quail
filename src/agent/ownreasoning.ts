import { createHash } from 'node:crypto';
import type { Message } from 'ollama';
import { toOpenAIMessages } from '../llm/openai';
import { remoteModel } from '../llm/providers';
import { type ReasoningDetail, readDetails, type SentReasoning, sendableDetails } from '../llm/reasoningdetails';
import { type BuiltRequest, type OwnReasoning, type StoredMessage, withoutReasoning } from './request';

/**
 * Which of a hosted model's own reasoning goes back to it. Claude works on from its reasoning between tool calls, but
 * refuses the whole request when the system prompt, the tools or a message before the reasoning is no longer what it
 * was, or when a piece between others is missing. So each reply keeps a hash of the request it answered.
 */

/** What goes with a request to a model that takes its reasoning back. */
export interface CarriedReasoning {
  details: SentReasoning;
  /** The replies whose reasoning that is, as the conversation holds them. */
  replies: ReadonlySet<Message>;
  /** The request without any reasoning, as a hash: what its reply is kept with (OwnReasoning.answered). */
  answered: string;
}

/**
 * The reasoning that goes with `req`, which was built from `history` for `model`: the longest unbroken run up to the
 * newest reply that has any, each by the same model and with everything before it as it was. Undefined for a model that
 * is not asked through OpenRouter, whose requests stay as they are.
 *
 * What is hashed is what the server gets, tool-call ids included. Reasoning is left out of it: a model takes a request
 * with the oldest of its reasoning gone, so its absence must not count as a change.
 */
export function carriedReasoning(
  req: BuiltRequest,
  history: readonly StoredMessage[],
  model: string,
): CarriedReasoning | undefined {
  if (remoteModel(model)?.provider !== 'openrouter') return undefined;
  const sent = createHash('sha256').update(JSON.stringify(req.tools ?? []));
  /** Places in the request of the replies that everything before is still the same for. */
  const unchanged = new Set<number>();
  for (const [at, message] of toOpenAIMessages(req.messages).entries()) {
    const own = history[at - 1]?.ownReasoning; // the system prompt comes first
    if (own && own.answered === sent.copy().digest('hex')) unchanged.add(at);
    sent.update(`\n${JSON.stringify(message)}`);
  }
  const details = new Map<number, readonly ReasoningDetail[]>();
  const replies = new Set<Message>();
  for (let at = history.length; at > 0; at--) {
    const reply = history[at - 1];
    const own = reply.ownReasoning && sendableDetails(reply.ownReasoning.details);
    if (!own?.length) continue;
    if (reply.by !== model || !unchanged.has(at)) break;
    details.set(at, own);
    replies.add(reply);
  }
  return { details, replies, answered: sent.digest('hex') };
}

/** `history` once a server refused the reasoning of `replies`: it is never sent again, also after a save. */
export const withReasoningRefused = (
  history: readonly StoredMessage[],
  replies: ReadonlySet<Message>,
): StoredMessage[] => history.map((m) => (replies.has(m) ? withoutReasoning(m) : m));

/** A saved message with its reasoning as strictly read as anything that goes to a server: without it when it is damaged. */
export function withReadReasoning(m: StoredMessage): StoredMessage {
  if (m.ownReasoning === undefined) return m;
  return m.role === 'assistant' && readOwnReasoning(m.ownReasoning) ? m : withoutReasoning(m);
}

function readOwnReasoning(value: unknown): OwnReasoning | undefined {
  const { details, answered } = (value ?? {}) as Partial<Record<keyof OwnReasoning, unknown>>;
  const read = readDetails(details);
  return read && typeof answered === 'string' && /^[0-9a-f]{64}$/.test(answered)
    ? { details: read, answered }
    : undefined;
}
