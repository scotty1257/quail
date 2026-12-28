import { createHash } from 'node:crypto';
import type { Message } from 'ollama';
import { toolsSentTo } from '../llm/client';
import { toOpenAIMessages } from '../llm/openai';
import { takesReasoningBack } from '../llm/providers';
import { type ReasoningDetail, readDetails, type SentReasoning, sendableDetails } from '../llm/reasoningdetails';
import {
  type BuiltRequest,
  type OwnReasoning,
  type StoredMessage,
  withoutReasoning,
  withReasoningGone,
} from './request';

/**
 * Which of a hosted model's own reasoning goes back to it. Claude works on from its reasoning between tool calls, but
 * each piece holds only for what came before it in the request that produced it: the system prompt, the tools and the
 * messages. (The model, the effort, `max_tokens`, `tool_choice` and `response_format` don't count.) Opus 5.6, Sonnet
 * 5.6 and Fable 5.2 refuse a request where any of that changed. Older ones may take it without a word and go on from
 * reasoning about something else, so quail can't leave it to them: each reply keeps a hash of the request it answered.
 *
 * What goes must also be an unbroken run: the oldest pieces may be missing, or all of them, but not one between others.
 */

/** What goes with a request to a model that takes its reasoning back. */
export interface CarriedReasoning {
  details: SentReasoning;
  /** The same by the replies it belongs to, as the conversation holds them. */
  replies: ReadonlyMap<Message, readonly ReasoningDetail[]>;
  /** The request without any reasoning, as a hash: what its reply is kept with (OwnReasoning.answered). */
  answered: string;
}

/**
 * The reasoning that goes with `req`, which was built from `history` for `model`: the longest unbroken run up to the
 * newest reply that has any, each by the same model and with everything before it as it was. A reply whose reasoning is
 * gone (refused, left out, damaged in a save) ends the run. Undefined for a model that is not asked through OpenRouter,
 * whose requests stay as they are.
 *
 * What is hashed is what the server gets, tool-call ids included, and no tools for a model that turned out to take none.
 * The pictures of a tool result are always in it, also for a model that gets them after it (picturesFollowResults).
 * Reasoning is left out of it: a model takes a request with the oldest of its reasoning gone, so its absence must not
 * count as a change.
 */
export function carriedReasoning(
  req: BuiltRequest,
  history: readonly StoredMessage[],
  model: string,
): CarriedReasoning | undefined {
  if (!takesReasoningBack(model)) return undefined;
  const sent = createHash('sha256').update(JSON.stringify(toolsSentTo(model, req.tools) ?? []));
  /** Places in the request of the replies that everything before is still the same for. */
  const unchanged = new Set<number>();
  for (const [at, message] of toOpenAIMessages(req.messages).entries()) {
    const own = keptReasoning(history[at - 1]); // the system prompt comes first
    if (own && own.answered === sent.copy().digest('hex')) unchanged.add(at);
    sent.update(`\n${JSON.stringify(message)}`);
  }
  const details = new Map<number, readonly ReasoningDetail[]>();
  const replies = new Map<Message, readonly ReasoningDetail[]>();
  for (let at = history.length; at > 0; at--) {
    const reply = history[at - 1];
    if (reply.ownReasoning === 'gone') break;
    const own = keptReasoning(reply);
    if (!own) continue;
    const goes = sendableDetails(own.details);
    const fits = reply.by === model && unchanged.has(at);
    // An empty list goes back too, for the models that want it, but nothing is missing without it.
    if (!fits && goes.length) break;
    if (!fits || (own.details.length && !goes.length)) continue;
    details.set(at, goes);
    replies.set(reply, goes);
  }
  return { details, replies, answered: sent.digest('hex') };
}

/** The reasoning kept with a message, whether it goes back now or not. */
export const keptReasoning = (m: StoredMessage | undefined): OwnReasoning | undefined =>
  m?.ownReasoning === 'gone' ? undefined : m?.ownReasoning;

/** `history` once a server refused the reasoning of `replies`: it is never sent again, also after a save. */
export const withReasoningRefused = (
  history: readonly StoredMessage[],
  replies: CarriedReasoning['replies'],
): StoredMessage[] => history.map((m) => (replies.has(m) ? withReasoningGone(m) : m));

/** A saved message with its reasoning as strictly read as anything that goes to a server: gone when it is damaged. */
export function withReadReasoning(m: StoredMessage): StoredMessage {
  if (m.ownReasoning === undefined) return m;
  if (m.role !== 'assistant') return withoutReasoning(m);
  return m.ownReasoning === 'gone' || readOwnReasoning(m.ownReasoning) ? m : { ...m, ownReasoning: 'gone' };
}

function readOwnReasoning(value: unknown): OwnReasoning | undefined {
  const { details, answered } = (value ?? {}) as Partial<Record<keyof OwnReasoning, unknown>>;
  const read = readDetails(details);
  return read && typeof answered === 'string' && /^[0-9a-f]{64}$/.test(answered)
    ? { details: read, answered }
    : undefined;
}
