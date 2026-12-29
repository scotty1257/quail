import { type Call, toNobodyNamed } from './decide';
import { type Grant, TELLABLE } from './grant';
import { specOf } from './kinds';
import { others, unseenBy, type Writer } from './label';

export type GrantDraft = Omit<Grant, 'id'>;

const DAY = 24 * 3_600_000;
/** Whether this writer's words may lead to sending something, once the owner has allowed them by name. */
export const isNameable = (w: Writer): boolean => /^(?:mail|message):/.test(w);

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
  if (!from.every(isNameable)) return undefined;
  const mayTell = unseenBy(c.content, c.recipients);
  if (mayTell.some((k) => !TELLABLE.includes(k))) return undefined;
  return { ...place, from, mayTell, expires: now + 90 * DAY };
}

/**
 * The new standing yes with all that the live one for the same kind, place and mission allows. There is one for each kind
 * and place, so a new one that left something out would take it away without a word. The owner agrees to the sentence of
 * what this gives back, never to that of `d` alone. `live` is one that is in force: what has ended, or whose time is up,
 * comes back only when the owner allows it again.
 */
export function widened(d: GrantDraft, live?: GrantDraft): GrantDraft {
  if (!live || live.kind !== d.kind || live.scope !== d.scope || live.mission !== d.mission) return d;
  const from =
    d.from === 'anyone' || live.from === 'anyone' ? 'anyone' : [...new Set([...live.from, ...d.from])].sort();
  return {
    ...d,
    from,
    mayTell: [...new Set([...live.mayTell, ...d.mayTell])].sort(),
    perDay: Math.max(live.perDay, d.perDay),
    expires: Math.max(live.expires, d.expires),
  };
}

/**
 * What the owner's yes to a mission's first mail to somebody gives: one reminder a day to them, in that mission alone, and
 * only when nobody else's words led to it. offerFor() can't make this one, since nobody has written back yet.
 */
export function offerInMission(address: string, mission: string, until: number): GrantDraft {
  const person = address.toLowerCase();
  const place = { kind: 'mail.send', scope: `to:${person}`, mission };
  return { ...place, from: [`mail:${person}`], mayTell: [], perDay: 1, expires: until };
}
