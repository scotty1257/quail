import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { defaultKeepPath } from '../src/mockup/limits';
import { approvalKey } from '../web/src/approval';
import { canKeep, KEEP_PATH_LIMIT, keepAfter, keepEscape, keepLine } from '../web/src/mockup/keep';
import type { MockupSource } from '../web/src/mockup/link';
import { KeepForm } from '../web/src/views/Mockups';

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

  it('Escape on Replace? goes back to the field; anywhere else it closes the form', () => {
    expect(keepEscape({ kind: 'confirming', path: 'a.html' })).toBe('back');
    expect(keepEscape({ kind: 'editing', path: 'a.html' })).toBe('close');
    expect(keepEscape({ kind: 'saved', path: 'a.html' })).toBe('close');
    expect(keepEscape(undefined)).toBe('close');
  });

  it("the open form owns Escape, so a waiting approval isn't declined by it", () => {
    const source = {} as MockupSource;
    const closed = renderToStaticMarkup(createElement(KeepForm, { source, set: 'login form', letter: 'B' }));
    expect(closed).not.toContain('data-keeps-escape');
    for (const start of [
      { path: 'mockups/login-form-b.html' },
      { path: 'page.html', step: { kind: 'confirming', path: 'page.html' } as const },
    ]) {
      const open = renderToStaticMarkup(createElement(KeepForm, { source, set: 'login form', letter: 'B', start }));
      expect(open).toMatch(/<fieldset class="mockups-keep"[^>]*data-keeps-escape=""/);
    }
    // The approval card's own check: an element inside the form, even an empty field, leaves Escape alone.
    const inForm = {
      tagName: 'INPUT',
      value: '',
      closest: (sel: string) => (sel.includes('[data-keeps-escape]') ? {} : null),
    };
    const block = { kind: 'approval', choices: ['yes', 'no'] } as unknown as Parameters<typeof approvalKey>[1];
    expect(approvalKey({ key: 'Escape', ctrlKey: false, metaKey: false, target: inForm }, block)).toBeUndefined();
  });
});
