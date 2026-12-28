import { describe, expect, it } from 'vitest';
import { type FieldFacts, inPageScript, secretKind } from '../src/browser/inpage';

const field = (f: Partial<FieldFacts>) =>
  secretKind({ type: 'text', autocomplete: '', words: '', masked: false, wasPassword: false, ...f });

describe('fields only the owner fills in', () => {
  it.each<[string, Partial<FieldFacts>, string]>([
    ['a password field', { type: 'password' }, 'password'],
    ['one whose password is shown', { wasPassword: true }, 'password'],
    ['a text field drawn as dots', { masked: true }, 'password'],
    ['autocomplete current-password', { autocomplete: 'current-password' }, 'password'],
    ['autocomplete with a section', { autocomplete: 'section-a billing CC-Number' }, 'card number'],
    ['autocomplete cc-csc', { autocomplete: 'cc-csc' }, 'card security code'],
    ['autocomplete cc-exp-month', { autocomplete: 'cc-exp-month' }, 'card expiry date'],
    ['autocomplete one-time-code', { autocomplete: 'one-time-code' }, 'one-time code'],
    ['a password field for a code', { type: 'password', autocomplete: 'one-time-code' }, 'one-time code'],
    ['name cardNumber', { words: 'cardNumber' }, 'card number'],
    ['name cc_num', { words: 'cc_num' }, 'card number'],
    ['label Card number', { words: 'x1 | Card number' }, 'card number'],
    ['name cvv2', { words: 'cvv2' }, 'card security code'],
    ['label Security code', { words: 'Security code' }, 'card security code'],
    ['label Verification code', { words: 'Verification code' }, 'one-time code'],
    ['name otp', { words: 'user-otp' }, 'one-time code'],
    ['name user_password', { words: 'user_password' }, 'password'],
    ['name passwd', { words: 'passwd' }, 'password'],
  ])('%s', (_, facts, kind) => {
    expect(field(facts)).toBe(kind);
  });

  it.each(['Search', 'Email address', 'Discount code', 'Postcode', 'Business card text', 'Company', 'Passenger name'])(
    '%s is an ordinary field',
    (words) => expect(field({ words })).toBeUndefined(),
  );
});

it('is one expression that needs nothing from quail', () => {
  expect(() => new Function(`return ${inPageScript()}`)).not.toThrow();
  expect(inPageScript()).not.toMatch(/__vi_|import\(/);
});
