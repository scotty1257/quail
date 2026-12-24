import { APPROVAL_GRACE_MS } from '../interaction/approvals';

export { APPROVAL_GRACE_MS };

/** The parts of an Ink key that decide whether it can answer a dialog. */
export interface KeyMods {
  ctrl?: boolean;
  meta?: boolean;
}

/**
 * Whether a key may answer the approval dialog (y, n, e, a digit, enter, esc). Keys typed ahead (within
 * APPROVAL_GRACE_MS of the dialog appearing) don't count, and neither do ctrl or meta chords: ctrl+y is not "y".
 */
export function canAnswerApproval(key: KeyMods, msSinceShown: number): boolean {
  if (key.ctrl || key.meta) return false;
  return msSinceShown >= APPROVAL_GRACE_MS;
}
