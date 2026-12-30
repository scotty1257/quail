import { kindsIn, type Label } from '../autonomy/label';
import { type Config, keepAlive, requestCtx, sharedKinds } from '../config';
import { type ChatOptions, complete } from '../llm/client';
import type { Carried } from '../llm/share';
import { fastModel } from '../models/providerstart';
import type { Paid } from './cost';

/** What a background job is told about the session it belongs to. A job of no session says that it holds no money. */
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
  | { inUse?: undefined; holdsMoney: false }
);

/** What a job is told that belongs to no session. */
export const NO_SESSION: SessionJob = { holdsMoney: false };

/** A job about one text, whose caller says what of the owner's can be in it (ChatOptions.carries). */
export type CarryingJob = SessionJob & { carries: Carried | undefined };

/** What a job carries whose text has this label, for a job that belongs to a chat or to nothing (ChatOptions.carries). */
export const chatCarries = (c: Config, label: Label): Carried => ({
  holds: kindsIn(label),
  background: false,
  shared: sharedKinds(c),
});

/**
 * One non-streaming call with the fast model and the usual per-model context/keep-alive settings — the shared shape
 * of every background job (titles, summaries, memory extraction, `??` commands, grounding's search decision). The fast
 * model can be a hosted one when the conversation's is on this Mac, so each job says what it carries.
 */
export function completeFast(
  c: Config,
  o: Omit<ChatOptions, 'tools' | 'model' | 'numCtx' | 'keepAlive' | 'holdsMoney'>,
  { inUse, paid, holdsMoney }: SessionJob,
): Promise<string> {
  const model = fastModel(c, inUse);
  const settings = { model, numCtx: requestCtx(c, model), keepAlive: keepAlive(c, model) };
  return complete(c.host, { ...o, ...settings, holdsMoney }, paid);
}
