import type { Message, Tool } from 'ollama';
import { type Config, keepAlive, reasoningReplay, requestCtx } from '../config';
import { isBrokenOff, wasCut } from '../llm/backend';
import { chatStream } from '../llm/client';
import { costOfFailed } from '../llm/providers';
import type { Carried } from '../llm/share';
import type { RequestRecorder } from './recorder';
import { buildRequest, type FrozenPrefix } from './request';
import { Watchdog } from './watchdog';

/** What a session's side request (a summary, a digest, a report) needs from it. */
export interface RequestSource {
  config: Config;
  model: string;
  recorder: RequestRecorder;
  /** The stall limit the request runs under (seconds; ≤ 0 turns it off). */
  stallSec: number;
  /** What the session holds (Session.carries): a side request resends the conversation, or tells of it. */
  carries: Carried | undefined;
}

/** What a continuation request needs from the session it continues. */
export interface ContinuationSource extends RequestSource {
  prefix: FrozenPrefix;
  history: readonly Message[];
  /**
   * The name the conversation's own requests carry, so this one reaches the host that has them cached. Not Claude's
   * cache: that isn't found again by a request with a `format`, as each of these is (ChatRequest.cacheKey).
   */
  cacheKey: string;
}

/** How a side request is answered: JSON in `format`, at most `maxTokens` of it. */
export interface JsonRequestOptions {
  format: object;
  maxTokens: number;
  signal?: AbortSignal;
}

/**
 * One more turn of a conversation, answered as JSON in `format` (a compaction summary, a subagent's report). The
 * conversation is resent as it stands, so everything before the instruction is a cache hit and only the answer is
 * decoded. Undefined when the request never finished: the watchdog cut it off, the reply was cut off mid-stream, or
 * it stopped at `maxTokens` (`doneReason` 'length') or because the provider stopped it: JSON cut off there is a
 * fragment, and a caller that stored it as the summary would replace the history with it.
 * The instruction itself is not added to the history.
 */
export async function continuation(
  s: ContinuationSource,
  instruction: string,
  o: JsonRequestOptions,
): Promise<string | undefined> {
  const reasoning = reasoningReplay(s.config, s.model);
  const req = buildRequest({ prefix: s.prefix, history: s.history, reasoning, model: s.model });
  req.messages.push({ role: 'user', content: instruction });
  const { messages, tools } = req;
  return jsonReply(s, { messages, tools, replayThinking: reasoning === 'preserve', cacheKey: s.cacheKey }, o);
}

/**
 * A request that stands on its own, answered as JSON in `format`: no system prompt, no tools, none of the
 * conversation but what `messages` carry (digests of old tool output, a summary of turns about to be dropped). For
 * when the conversation itself no longer fits. Same model, context size and keep-alive as the session's requests, so
 * it never reloads the model. Undefined when it never finished, as for continuation().
 */
export async function standalone(
  s: RequestSource,
  messages: Message[],
  o: JsonRequestOptions,
): Promise<string | undefined> {
  return jsonReply(s, { messages, replayThinking: false, standalone: true }, o);
}

/**
 * A standalone request answered in plain text (a consult's advice), on `s.model`, which may be another model than the
 * session's: its telemetry names the model it went to. Undefined when it never finished, as for continuation().
 */
export async function standaloneText(
  s: RequestSource,
  messages: Message[],
  o: Omit<JsonRequestOptions, 'format'>,
): Promise<string | undefined> {
  return jsonReply(s, { messages, replayThinking: false, standalone: true }, o);
}

async function jsonReply(
  s: RequestSource,
  req: { messages: Message[]; tools?: Tool[]; replayThinking: boolean; standalone?: boolean; cacheKey?: string },
  o: Omit<JsonRequestOptions, 'format'> & { format?: object },
): Promise<string | undefined> {
  const { messages, tools, replayThinking } = req;
  const watch = new Watchdog(s.stallSec, o.signal);
  const started = Date.now();
  const sent = !o.signal?.aborted;
  let raw: string | undefined;
  try {
    for await (const ev of chatStream(s.config.host, {
      model: s.model,
      messages,
      carries: s.carries,
      tools,
      think: false,
      format: o.format,
      temperature: 0.2,
      maxTokens: o.maxTokens,
      numCtx: requestCtx(s.config, s.model),
      keepAlive: keepAlive(s.config, s.model),
      replayThinking,
      // A standalone request is cut to fit by the caller, and one a little too long is better cut than refused.
      refuseTooLong: !req.standalone,
      cacheKey: req.cacheKey,
      signal: watch.signal,
    })) {
      if (ev.type !== 'done') {
        if (ev.type === 'progress') watch.progress('', ev.args);
        else if (ev.type === 'waiting') watch.waiting(ev.forRoom);
        else if (ev.type !== 'reading') watch.progress(ev.text);
        continue;
      }
      const { doneReason } = ev.stats.metrics;
      raw = wasCut(doneReason) ? undefined : ev.message.content;
      if (req.standalone) s.recorder.recordStandalone(messages, ev.stats, s.model);
      else s.recorder.record(messages, tools ?? [], ev.stats, { role: 'assistant', content: '' }, new Map(), -1, false);
    }
  } catch (e) {
    const cost = costOfFailed(e, s.model, sent && !!o.signal?.aborted);
    s.recorder.brokenOff(-1, false, cost, Date.now() - started, s.model);
    // A reply cut off mid-stream is no answer: like a stall, the caller carries on without it.
    if (isBrokenOff(e) && !o.signal?.aborted) return undefined;
    if (!watch.tripped || o.signal?.aborted) throw e;
    s.recorder.trip(-1, false, watch.tripped, Date.now() - started, s.model);
  } finally {
    watch.stop();
  }
  return raw;
}
