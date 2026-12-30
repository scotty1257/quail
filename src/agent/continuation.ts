import type { Message, Tool } from 'ollama';
import { type Config, keepAlive, reasoningReplay, requestCtx } from '../config';
import { isBrokenOff, type Think, wasCut } from '../llm/backend';
import { chatStream } from '../llm/client';
import { costOfFailed } from '../llm/providers';
import type { SentReasoning } from '../llm/reasoningdetails';
import type { Carried } from '../llm/share';
import { carriedReasoning } from './ownreasoning';
import type { RequestRecorder } from './recorder';
import { buildRequest, type FrozenPrefix, type StoredMessage } from './request';
import { Watchdog } from './watchdog';

/** What a session's side request (a summary, a digest, a report) needs from it. */
export interface RequestSource {
  config: Config;
  model: string;
  recorder: RequestRecorder;
  /** The stall limit the request runs under (seconds; ≤ 0 turns it off). */
  stallSec: number;
  /** Session.holdsMoney, for the check where requests leave (ChatOptions.holdsMoney). */
  holdsMoney: boolean;
  /** What the session holds (Session.carries): a side request resends the conversation, or tells of it. */
  carries: Carried | undefined;
}

/** What a continuation request needs from the session it continues. */
export interface ContinuationSource extends RequestSource {
  prefix: FrozenPrefix;
  history: readonly StoredMessage[];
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
  const ownReasoning = carriedReasoning(req, s.history, s.model)?.details;
  req.messages.push({ role: 'user', content: instruction });
  const { messages, tools } = req;
  const replayThinking = reasoning === 'preserve';
  return jsonReply(s, { messages, tools, replayThinking, ownReasoning, cacheKey: s.cacheKey }, o);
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

/** What came back for a side request: the text, and whether it stopped before its end (wasCut). */
export interface SideReply {
  text: string;
  cut: boolean;
}

/**
 * standaloneText for an answer that is worth having cut short, from a model that thinks as its owner set it: `think`
 * undefined sends no thinking field and leaves it to the model. Nor is a temperature sent, which a model that thinks
 * may refuse. Undefined when the reply broke off or the watchdog ended it.
 */
export async function standaloneAnswer(
  s: RequestSource,
  messages: Message[],
  o: Omit<JsonRequestOptions, 'format'> & { think: Think | undefined },
): Promise<SideReply | undefined> {
  return sideReply(s, { messages, replayThinking: false, standalone: true }, { ...o, sampling: { think: o.think } });
}

/** sideReply for a caller that has no use for a reply that was cut. */
async function jsonReply(s: RequestSource, req: SideRequest, o: ReplyOptions): Promise<string | undefined> {
  const reply = await sideReply(s, req, o);
  return reply?.cut ? undefined : reply?.text;
}

interface SideRequest {
  messages: Message[];
  tools?: Tool[];
  replayThinking: boolean;
  ownReasoning?: SentReasoning;
  standalone?: boolean;
  /** The conversation's own name for its requests (ContinuationSource.cacheKey). */
  cacheKey?: string;
}

/** What a side request asks of the model beside the text. Neither field is sent when it is undefined. */
interface Sampling {
  think: Think | undefined;
  temperature?: number;
}

/** Most side requests are chores: no thinking, and little chance in how the answer is worded. */
const PLAIN_SAMPLING: Sampling = { think: false, temperature: 0.2 };

interface ReplyOptions extends Omit<JsonRequestOptions, 'format'> {
  format?: object;
  sampling?: Sampling;
}

async function sideReply(s: RequestSource, req: SideRequest, o: ReplyOptions): Promise<SideReply | undefined> {
  const { messages, tools, replayThinking } = req;
  let { ownReasoning } = req;
  const { think, temperature } = o.sampling ?? PLAIN_SAMPLING;
  const watch = new Watchdog(s.stallSec, o.signal);
  const started = Date.now();
  const sent = !o.signal?.aborted;
  let reply: SideReply | undefined;
  try {
    for await (const ev of chatStream(s.config.host, {
      model: s.model,
      messages,
      carries: s.carries,
      tools,
      think,
      format: o.format,
      temperature,
      maxTokens: o.maxTokens,
      numCtx: requestCtx(s.config, s.model),
      keepAlive: keepAlive(s.config, s.model),
      replayThinking,
      ownReasoning,
      // It went once more without. The replies keep it: after a summary none of it goes back, and a turn's own request
      // settles it otherwise.
      onReasoningRefused: () => {
        ownReasoning = undefined;
      },
      onReasoningLeftOut: () => {
        ownReasoning = undefined;
      },
      // A standalone request is cut to fit by the caller, and one a little too long is better cut than refused.
      refuseTooLong: !req.standalone,
      holdsMoney: s.holdsMoney,
      cacheKey: req.cacheKey,
      signal: watch.signal,
    })) {
      if (ev.type !== 'done') {
        if (ev.type === 'progress') watch.progress('', ev.args);
        else if (ev.type === 'waiting') watch.waiting(ev.forRoom);
        else if (ev.type !== 'reading') watch.progress(ev.text);
        continue;
      }
      reply = { text: ev.message.content, cut: wasCut(ev.stats.metrics.doneReason) };
      if (req.standalone) s.recorder.recordStandalone(messages, ev.stats, s.model, think);
      else
        s.recorder.record(
          messages,
          tools ?? [],
          ev.stats,
          { role: 'assistant', content: '' },
          new Map(),
          -1,
          false,
          undefined,
          undefined,
          undefined,
          ownReasoning,
        );
    }
  } catch (e) {
    const cost = costOfFailed(e, s.model, sent && !!o.signal?.aborted);
    s.recorder.brokenOff(-1, think, cost, Date.now() - started, s.model);
    // A reply cut off mid-stream is no answer: like a stall, the caller carries on without it.
    if (isBrokenOff(e) && !o.signal?.aborted) return undefined;
    if (!watch.tripped || o.signal?.aborted) throw e;
    s.recorder.trip(-1, think, watch.tripped, Date.now() - started, s.model);
  } finally {
    watch.stop();
  }
  return reply;
}
