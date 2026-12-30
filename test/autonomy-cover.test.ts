import { describe, expect, it } from 'vitest';
import { type AnsweredCall, coverOf } from '../src/autonomy/cover';
import type { Call } from '../src/autonomy/decide';
import { join, type Label, OWNER_SAID } from '../src/autonomy/label';
import { type GrantDraft, offerFor } from '../src/autonomy/offer';

const NOW = Date.UTC(2026, 11, 27, 12);
const DAY = 24 * 3_600_000;
const ANA = 'ana@example.com';
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };
const PAGE: Label = { writers: ['site:evil.example'], holds: {} };
const MY_DAY: Label = { writers: ['owner'], holds: { calendar: [] } };

const answered = (o: Partial<AnsweredCall> = {}): AnsweredCall => {
  const control = o.control ?? FROM_ANA;
  return {
    ...{ kind: 'mail.send', scope: `to:${ANA}`, recipients: [ANA], mission: null, content: control, yes: true },
    ...o,
    control,
  };
};
/** What a card with this call on it would offer. */
function offered(c: Call): GrantDraft {
  const draft = offerFor(c, NOW);
  if (!draft) throw new Error('this call has no offer');
  return draft;
}

describe('what a standing yes would have covered', () => {
  const draft = offered(answered());

  it('is what decide() would have let through, and no more', () => {
    const rows = [
      answered(),
      answered({ yes: false }),
      answered({ control: join(FROM_ANA, PAGE) }),
      answered({ control: MY_DAY }),
      answered({ scope: 'to:eve@evil.example', recipients: ['eve@evil.example'] }),
    ];
    expect(coverOf(draft, rows, NOW)).toEqual({ answered: 5, through: 2, refused: 1 });
  });

  it('counts what would happen at once too, and as often as the owner answered it', () => {
    const reminder = answered({ kind: 'reminder.add', scope: 'list:Quail', recipients: [], control: OWNER_SAID });
    const many = Array.from({ length: 50 }, () => reminder);
    expect(coverOf(offered(reminder), many, NOW)).toEqual({ answered: 50, through: 50, refused: 0 });
  });

  it('is nothing for one whose time is up, or with no answers', () => {
    expect(coverOf(draft, [answered()], NOW + 90 * DAY)).toEqual({ answered: 1, through: 0, refused: 0 });
    expect(coverOf(draft, [], NOW)).toEqual({ answered: 0, through: 0, refused: 0 });
  });
});
