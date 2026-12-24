import type { Mode } from '../config';
import type { TrustNeeds } from '../settings';
import type { FrontEnd } from '../startup';
import { inOneLine } from '../util/text';
import { type ConflictKey, type ConflictState, conflictKey } from './conflict';

/** What the user chose at the start-up trust picker. `quit` is ctrl+c: leave quail without starting the session. */
export type TrustChoice = 'not-now' | 'trust' | 'quit';

/**
 * The picker's choices. "Not now" is first and selected: a stray enter must never trust a repository, so the safe
 * answer is the default (the same fail-closed rule as the rest of the trust code).
 */
export const TRUST_OPTIONS: { label: string; value: TrustChoice }[] = [
  { label: 'Not now — start without them (/trust later)', value: 'not-now' },
  { label: 'Trust this project', value: 'trust' },
];

/**
 * Whether to show the trust picker before the session is built: only for a conversation (chat, code or work, not ask
 * mode, `quail today` or a headless run) at a real terminal, when the project has something waiting for trust.
 * `trustNeeds` is read last, so a run that can't show the picker doesn't read the project for it.
 */
export function shouldOfferTrust(o: {
  frontEnd: FrontEnd['kind'];
  mode: Mode;
  today: boolean;
  stdinTTY: boolean;
  stdoutTTY: boolean;
  trustNeeds: () => TrustNeeds | undefined;
}): boolean {
  if (o.frontEnd !== 'ui' || o.mode === 'ask' || o.today) return false;
  if (!o.stdinTTY || !o.stdoutTTY) return false;
  return (o.trustNeeds()?.needs.length ?? 0) > 0;
}

/** What the picker says: a title, one line per need, then the caveat about scripts and the old-format note. */
export function trustPickerText(n: TrustNeeds): { title: string; needs: string[]; notes: string[] } {
  return {
    title: n.again ? 'This project needs your trust again' : 'This project wants to run its own setup',
    // Names from a project that isn't trusted yet: what can't be seen in one is written out, as on an approval card,
    // and none starts a line that reads as the picker's own.
    needs: n.needs.map(inOneLine),
    notes: [n.caveat, n.note].filter((x): x is string => !!x),
  };
}

/**
 * One key press at the picker: a new selection, or the choice made. Ctrl+C quits quail at once; esc is "not now" at
 * once; any other answer waits out the type-ahead grace (`ms` since the picker appeared), so keys typed while quail
 * was starting can't trust the project.
 */
export function trustPickerKey(
  state: ConflictState,
  input: string,
  key: ConflictKey,
  ms: number,
): { state: ConflictState } | { choose: TrustChoice } {
  if (key.ctrl && input === 'c') return { choose: 'quit' };
  const r = conflictKey(state, input, key, { options: TRUST_OPTIONS.length, rows: 0, fit: 1, ms });
  return 'choose' in r ? { choose: TRUST_OPTIONS[r.choose].value } : r;
}
