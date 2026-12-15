import type { Message } from 'ollama';
import { type Config, keepAlive, reasoningReplay, requestCtx } from '../config';
import { BackendError } from '../llm/backend';
import { chatStream } from '../llm/client';
import type { RequestRecorder } from './recorder';
import { buildRequest, type FrozenPrefix } from './request';
import { Watchdog } from './watchdog';

/** What a continuation request needs from the session it continues. */
export interface ContinuationSource {
  config: Config;
  model: string;
  prefix: FrozenPrefix;
  history: readonly Message[];
  recorder: RequestRecorder;
  /** The stall limit the request runs under (seconds; ≤ 0 turns it off). */
  stallSec: number;
}

/**
 * One more turn of a conversation, answered as JSON in `format` (a compaction summary, a subagent's report). The
 * conversation is resent as it stands, so everything before the instruction is a cache hit and only the answer is
 * decoded. Undefined when the request never finished: the watchdog cut it off, the reply was cut off mid-stream, or
 * it stopped at `maxTokens` (`doneReason` 'length'): JSON cut off there is a fragment, and a caller that stored it
 * as the summary would replace the history with it.
 * The instruction itself is not added to the history.
 */
export async function continuation(
  s: ContinuationSource,
  instruction: string,
  o: { format: object; maxTokens: number; signal?: AbortSignal },
): Promise<string | undefined> {
  const reasoning = reasoningReplay(s.config, s.model);
  const req = buildRequest({ prefix: s.prefix, history: s.history, reasoning });
  req.messages.push({ role: 'user', content: instruction });
  const watch = new Watchdog(s.stallSec, o.signal);
  const started = Date.now();
  let raw: string | undefined;
  try {
    for await (const ev of chatStream(s.config.host, {
      model: s.model,
      messages: req.messages,
      tools: req.tools,
      think: false,
      format: o.format,
      temperature: 0.2,
      maxTokens: o.maxTokens,
      numCtx: requestCtx(s.config, s.model),
      keepAlive: keepAlive(s.config, s.model),
      replayThinking: reasoning === 'preserve',
      signal: watch.signal,
    })) {
      if (ev.type !== 'done') {
        watch.progress(ev.type === 'progress' ? '' : ev.text);
        continue;
      }
      raw = ev.stats.metrics.doneReason === 'length' ? undefined : ev.message.content;
      s.recorder.record(
        req.messages,
        req.tools ?? [],
        ev.stats,
        { role: 'assistant', content: '' },
        new Map(),
        -1,
        false,
      );
    }
  } catch (e) {
    // A reply cut off mid-stream is no answer: like a stall, the caller carries on without it.
    if (e instanceof BackendError && e.kind === 'truncated' && !o.signal?.aborted) return undefined;
    if (!watch.tripped || o.signal?.aborted) throw e;
    s.recorder.trip(-1, false, watch.tripped, Date.now() - started);
  } finally {
    watch.stop();
  }
  return raw;
}
