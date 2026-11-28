import { describe, expect, it } from 'vitest';
import { APPROVAL_GRACE_MS, canAnswerApproval } from '../src/ui/typeahead';

describe('canAnswerApproval', () => {
  it('ignores keys typed ahead of the dialog', () => {
    expect(canAnswerApproval({}, 0)).toBe(false);
    expect(canAnswerApproval({}, APPROVAL_GRACE_MS - 1)).toBe(false);
  });
  it('accepts a plain key once the dialog has been up a moment', () => {
    expect(canAnswerApproval({}, APPROVAL_GRACE_MS)).toBe(true);
  });
  it('never counts ctrl or meta chords as an answer', () => {
    expect(canAnswerApproval({ ctrl: true }, 10_000)).toBe(false); // ctrl+y is not "y"
    expect(canAnswerApproval({ meta: true }, 10_000)).toBe(false);
  });
});
