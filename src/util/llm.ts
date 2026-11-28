import { type Config, keepAlive, requestCtx } from '../config';
import { type ChatOptions, complete } from '../llm/client';

/**
 * One non-streaming call with the fast model and the usual per-model context/keep-alive settings — the shared shape
 * of every background job (titles, summaries, memory extraction, `??` commands, grounding's search decision).
 */
export function completeFast(
  c: Config,
  o: Omit<ChatOptions, 'tools' | 'model' | 'numCtx' | 'keepAlive'>,
): Promise<string> {
  return complete(c.host, {
    ...o,
    model: c.models.fast,
    numCtx: requestCtx(c, c.models.fast),
    keepAlive: keepAlive(c, c.models.fast),
  });
}
