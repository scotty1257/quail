import { type Config, keepAlive, requestCtx } from '../config';
import { type ChatOptions, complete } from '../llm/client';
import { fastModel } from '../models/providerstart';
import type { Paid } from './cost';

/** What a background job is told about the session it belongs to. A job of no session is given nothing. */
export type SessionJob = {
  /** Told what the job cost (see complete). */
  paid?: Paid;
} & (
  | {
      /** The session's model as the job runs, so the job doesn't unload it (see fastModel). */
      inUse: string | undefined;
      /** Session.holdsMoney (see ChatOptions). Goes with `inUse`, so that no job of a session can forget to say. */
      holdsMoney: boolean;
    }
  | { inUse?: undefined; holdsMoney?: undefined }
);

/**
 * One non-streaming call with the fast model and the usual per-model context/keep-alive settings — the shared shape
 * of every background job (titles, summaries, memory extraction, `??` commands, grounding's search decision).
 */
export function completeFast(
  c: Config,
  o: Omit<ChatOptions, 'tools' | 'model' | 'numCtx' | 'keepAlive' | 'holdsMoney'>,
  { inUse, paid, holdsMoney = false }: SessionJob = {},
): Promise<string> {
  const model = fastModel(c, inUse);
  const settings = { model, numCtx: requestCtx(c, model), keepAlive: keepAlive(c, model) };
  return complete(c.host, { ...o, ...settings, holdsMoney }, paid);
}
