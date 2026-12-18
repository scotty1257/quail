import { describe, expect, it } from 'vitest';
import { defaultKeepPath } from '../src/mockup/limits';
import { canKeep, KEEP_PATH_LIMIT, keepAfter, keepLine } from '../web/src/mockup/keep';

describe('the Keep form', () => {
  it('keepAfter: kept → saved line; exists → confirming; refusal → its words', () => {
    const saved = keepAfter({ kept: true, path: 'mockups/login-form-b.html' }, 'mockups/login-form-b.html');
    expect(saved).toEqual({ kind: 'saved', path: 'mockups/login-form-b.html' });
    expect(keepLine(saved)).toBe('Saved as mockups/login-form-b.html.');

    const confirming = keepAfter({ exists: true, path: 'page.html' }, './page.html');
    expect(confirming).toEqual({ kind: 'confirming', path: 'page.html' });
    expect(keepLine(confirming)).toBe('Replace page.html?');

    const words =
      "Keep saves only inside this conversation's folder: writes outside the project (../x.html). Choose another path.";
    const refused = keepAfter({ error: words }, '../x.html');
    expect(keepLine(refused)).toBe(words);
  });

  it('an error with no words still says what happened', () => {
    expect(keepLine(keepAfter({ error: '' }, 'a.html'))).toBe("quail couldn't save a.html. Try again.");
  });

  it('says nothing while the owner types', () => {
    expect(keepLine({ kind: 'editing', path: 'a.html' })).toBeUndefined();
  });

  it('sends only a path with something in it, within the engine limit', () => {
    expect(canKeep('  ')).toBe(false);
    expect(canKeep('a.html')).toBe(true);
    expect(canKeep('a'.repeat(KEEP_PATH_LIMIT))).toBe(true);
    expect(canKeep('a'.repeat(KEEP_PATH_LIMIT + 1))).toBe(false);
  });

  it('the field starts at the safe default name for the set', () => {
    expect(defaultKeepPath('Login form!', 'B')).toBe('mockups/login-form-b.html');
    expect(defaultKeepPath('../../etc', 'A')).toBe('mockups/etc-a.html');
    expect(defaultKeepPath('ÉÉ', 'C')).toBe('mockups/ee-c.html');
    expect(defaultKeepPath('!!!', 'A')).toBe('mockups/mockup-a.html');
  });
});
