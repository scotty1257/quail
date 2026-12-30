import type { Config } from '../config';
import type { KeeperParts, Runner } from '../keeper/types';
import { anyToTell, type GateAt, meetingsAt, tellNotices } from './notices';

/**
 * The runner `nudges` (docs/superpowers/specs/2026-12-27-assistant/spec-initiative.md, 10). For now it has the ref
 * `notices` alone: the one gate every interruption of every feature goes through (notices.ts). It needs no model, so
 * it waits neither for room() nor for the owner's chats, and is on whenever the assistant is.
 */

/** The ref of the gate's job. */
export const NOTICES = 'notices';

export function nudgesRunner(config: Config, parts: Pick<KeeperParts, 'now' | 'presence' | 'show'>): Runner {
  const at = (now = parts.now()): GateAt => ({ config, now, presence: parts.presence(), meetings: meetingsAt(now) });
  const gate = { at: () => at(), show: parts.show };
  return {
    name: 'nudges',
    usesModel: false,
    on: () => config.assistant.on,
    due: (now) => (anyToTell(at(now)) ? [NOTICES] : []),
    run: async (job) => (job.ref === NOTICES ? tellNotices(gate) : `Nothing is done for ${job.ref} yet.`),
    // That quail isn't sure something was sent is said in a pause too.
    whilePaused: () => void tellNotices(gate),
  };
}
