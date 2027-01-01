import { createHash } from 'node:crypto';
import type { EffectShown } from './effect';
import { specOf } from './kinds';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/**
 * JSON with its keys in order, so the same value always gives the same text: in any language, and after it was saved and
 * read again. That drops a key whose value is undefined, so such a key is left out here too.
 */
export function canonical(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

const sha = (v: Json): string => createHash('sha256').update(canonical(v)).digest('hex');

/** What an effect does and what the owner was shown of it. */
export interface Shown {
  readonly tool: string;
  readonly args: Json;
  readonly kind: string;
  readonly scope: string;
  readonly recipients: readonly string[];
  readonly shown: Json;
}

/** What a yes is a yes to. Any change needs a new one. */
export const digestOf = (e: Shown): string => sha([e.tool, e.args, e.kind, e.scope, [...e.recipients].sort(), e.shown]);

/**
 * Whether a call that was changed on its card still has the files of that card, all of them. A tool reads them again for
 * the changed call, and no change is one to the files: one swapped in meanwhile is on no card the owner has seen.
 */
export const hasSameFiles = (a: EffectShown | undefined, b: EffectShown | undefined): boolean =>
  filesAsText(a) === filesAsText(b);

const filesAsText = (shown: EffectShown | undefined): string => canonical((shown?.files ?? null) as unknown as Json);

/**
 * The effect's name, the same when the run that proposed it starts again after a crash and words it differently.
 * - What others will see: its cause and place. One cause reaches one place once. An invitation has the start of its event
 *   as well: one run can invite the same people to lunch and to dinner.
 * - What adds a new thing (KindSpec.makes): its cause and `nth`, how many of the kind this try has proposed before it.
 *   The second try's first reminder is the first try's first reminder.
 * - The rest (tick off, move, write a file) comes to the same when it is done twice, so its content names it.
 */
export function keyOf(
  cause: string,
  e: Pick<Shown, 'kind' | 'scope' | 'recipients'> & { readonly args?: Json },
  digest: string,
  nth: number,
): string {
  const start = startInvitedTo(e);
  if (start !== undefined) return sha([cause, e.kind, e.scope, start]);
  if (e.recipients.length) return sha([cause, e.kind, e.scope]);
  return sha(specOf(e.kind)?.makes ? [cause, e.kind, nth] : [cause, e.kind, e.scope, digest]);
}

/** When the event of an invitation starts, as its row keeps it; undefined for any other act. */
export function startInvitedTo({ kind, args }: { kind: string; args?: Json }): string | undefined {
  if (kind !== 'event.invite' || typeof args !== 'object' || args === null || !('when' in args)) return undefined;
  return typeof args.when === 'string' ? args.when : undefined;
}

/** The name of a row the owner asked for in place of another: their own version of it, or one more try. */
export const keyAfter = (key: string, why: 'edit' | 'again', digest: string): string => sha([key, why, digest]);
