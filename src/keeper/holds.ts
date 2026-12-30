import { NUMBERS } from '../autonomy/numbers';
import type { Presence } from './types';

/**
 * What the keeper does with a held row of a grant. A hold is there so the owner can stop it, so it counts only while
 * they could be told. `phone`: the doorbell reaches one. No presence (`quail keep`): somebody started it by hand. It goes
 * only on times that can be compared: a missing one waits, or starts the hold again.
 */
export function holdNow(due: number, now: number, phone: boolean, p?: Presence): 'wait' | 'again' | 'go' {
  if (!(due <= now)) return 'wait';
  if (!phone && (p?.state === 'away' || p?.state === 'locked')) return 'wait';
  if (now - due > NUMBERS.lateMs) return 'again';
  const cameBack = !phone && p?.back !== undefined && !(p.back <= due - NUMBERS.lateMs);
  return cameBack ? 'again' : 'go';
}
