/**
 * How long after the approval dialog appears before a key can answer it. Someone typing their next message while
 * the model works can't stop in time when the dialog pops up; ~150 ms covers the keys already on their way.
 */
export const APPROVAL_GRACE_MS = 150;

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
