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
    ['a sentence about a code', { words: 'Enter the 6-digit code we sent to your phone' }, 'one-time code'],
    ['label Pin', { words: 'Pin | Enter code' }, 'one-time code'],
    ['name otc', { words: 'otc | Code' }, 'one-time code'],
    ['name sms_code', { words: 'sms_code' }, 'one-time code'],
    ['name authCode', { words: 'authCode' }, 'one-time code'],
    ['label 6-digit token', { words: '6-digit token' }, 'one-time code'],
    ['label Recovery code', { words: 'Recovery code' }, 'one-time code'],
    ['one box of a code', { digits: 1 }, 'one-time code'],
    ['a short field for digits called a code', { words: 'Code', digits: 6 }, 'one-time code'],
    ['Passwort', { words: 'Passwort' }, 'password'],
    ['Mot de passe', { words: 'Mot de passe' }, 'password'],
    ['Contraseña', { words: 'Contraseña' }, 'password'],
    ['Senha', { words: 'Senha' }, 'password'],
    ['Wachtwoord', { words: 'Wachtwoord' }, 'password'],
    ['Hasło', { words: 'Hasło' }, 'password'],
    ['Пароль', { words: 'Пароль' }, 'password'],
    ['Kartennummer', { words: 'Kartennummer' }, 'card number'],
    ['Numéro de carte', { words: 'Numéro de carte' }, 'card number'],
    ['Número de tarjeta', { words: 'Número de tarjeta' }, 'card number'],
    ['Numero della carta', { words: 'Numero della carta' }, 'card number'],
    ['Prüfnummer', { words: 'Prüfnummer' }, 'card security code'],
    ['Code de sécurité', { words: 'Code de sécurité' }, 'card security code'],
    ['Bestätigungscode', { words: 'Bestätigungscode' }, 'one-time code'],
    ['Code de vérification', { words: 'Code de vérification' }, 'one-time code'],
    ['Código de verificación', { words: 'Código de verificación' }, 'one-time code'],
    ['Codice di verifica', { words: 'Codice di verifica' }, 'one-time code'],
    ['Verificatiecode', { words: 'Verificatiecode' }, 'one-time code'],
    ['Kod z SMS', { words: 'Kod SMS' }, 'one-time code'],
    ['TAN', { words: 'TAN' }, 'one-time code'],
    ['label mTAN', { words: 'field3 | mTAN' }, 'one-time code'],
    ['name photoTan', { words: 'photoTan' }, 'one-time code'],
    ['label Verify code', { words: 'Verify code' }, 'one-time code'],
    ['a new password after a reset', { words: 'Password reset | New password' }, 'password'],
    ['a PIN and where it was sent', { words: 'PIN sent to your location' }, 'one-time code'],
  ])('%s', (_, facts, kind) => {
    expect(field(facts)).toBe(kind);
  });

  it.each([
    ...['Search', 'Email address', 'Discount code', 'Postcode', 'Business card text', 'Company', 'Passenger name'],
    ...['ZIP code', 'Country code', 'Promo code', 'Palabras clave', 'Pinterest link', 'Year', 'Postleitzahl'],
    ...['Pin location', 'pinLocation', 'Password reset email', 'Password recovery e-mail', 'Tangent', 'Sultan'],
  ])('%s is an ordinary field', (words) => expect(field({ words })).toBeUndefined());

  it.each(['Code postal', 'Código postal', 'Codice postale', 'Postal code', 'codePostal'])(
    '%s is an ordinary field, also one that takes five digits only',
    (words) => expect(field({ words, digits: 5 })).toBeUndefined(),
  );

  it('a larger field that speaks of a tan is an ordinary one', () => {
    expect(field({ type: '', words: '¿Qué tan bueno es?' })).toBeUndefined();
  });
});

it('is one expression that needs nothing from quail', () => {
  expect(() => new Function(`return ${inPageScript()}`)).not.toThrow();
  expect(inPageScript()).not.toMatch(/__vi_|import\(/);
});
