import { type Call, toNobodyNamed } from './decide';
import { type Grant, TELLABLE } from './grant';
import { specOf } from './kinds';
import { others, unseenBy, type Writer } from './label';

export type GrantDraft = Omit<Grant, 'id'>;

const DAY = 24 * 3_600_000;
/** Writers whose words may lead to sending something, once the owner has allowed them by name. */
const NAMEABLE = /^(?:mail|message):/;

/**
 * The narrowest standing yes that would have covered this call, or undefined when there can't be one. Made by code from
 * the call alone. For sending, only proven people can be named, and only a TELLABLE kind can be told.
 */
export function offerFor(c: Call, now: number): GrantDraft | undefined {
  const spec = specOf(c.kind);
  if (!spec || spec.tier === 'ask' || toNobodyNamed(c)) return undefined;
  const place = { kind: c.kind, scope: c.scope, mission: null, perDay: spec.perDay };
  if (spec.tier === 'undo') return { ...place, from: 'anyone', mayTell: [], expires: now + 365 * DAY };
  const from: Writer[] = [...new Set([...others(c.control), ...others(c.content)])];
  if (from.some((w) => !NAMEABLE.test(w))) return undefined;
  const mayTell = unseenBy(c.content, c.recipients);
  if (mayTell.some((k) => !TELLABLE.includes(k))) return undefined;
  return { ...place, from, mayTell, expires: now + 90 * DAY };
}
