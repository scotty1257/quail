import { type Config, keepAlive, requestCtx } from '../config';
import { type ChatOptions, complete } from '../llm/client';
import { fastModel } from '../models/providerstart';
import type { Paid } from './cost';

/**
 * One non-streaming call with the fast model and the usual per-model context/keep-alive settings — the shared shape
 * of every background job (titles, summaries, memory extraction, `??` commands, grounding's search decision). `paid` is
 * told what it cost (see complete).
 */
export function completeFast(
  c: Config,
  o: Omit<ChatOptions, 'tools' | 'model' | 'numCtx' | 'keepAlive'>,
  paid?: Paid,
): Promise<string> {
  const model = fastModel(c);
  return complete(c.host, { ...o, model, numCtx: requestCtx(c, model), keepAlive: keepAlive(c, model) }, paid);
}
