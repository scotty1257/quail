import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Route } from '../web/src/router';
import { pageName, TabTitle } from '../web/src/tabtitle';

/*
 * What the browser's tab is called. Every tab was called "Quail", so three open conversations looked the same in the
 * tab strip, the history and a screen reader's list of windows.
 */

describe("the page's name", () => {
  const named = (route: Route, conversation?: string) => pageName(route, { conversation });

  it("is the open conversation's title", () => {
    expect(named({ page: 'conversation', id: 'a' }, 'Fix the flaky login test')).toBe('Fix the flaky login test');
  });

  it('is left out until the engine has said what the address holds', () => {
    expect(named({ page: 'conversation', id: 'a' })).toBeUndefined();
  });

  it('is what the sidebar calls the page', () => {
    const pages = ['sessions', 'projects', 'money', 'pictures', 'extensions', 'memory', 'settings', 'health'] as const;
    expect(pages.map((page) => named({ page }))).toEqual([
      'Conversations',
      'Projects',
      'Money',
      'Pictures',
      'Extensions',
      'Memory',
      'Settings',
      'Health',
    ]);
  });

  it('is left out on home, which is the app itself', () => {
    expect(named({ page: 'home' })).toBeUndefined();
    // Signed in, the sign-in address shows home.
    expect(named({ page: 'signin' })).toBeUndefined();
  });

  it('says what the pages outside the sidebar are for', () => {
    expect(named({ page: 'approve' })).toBe('Link a device');
    expect(named({ page: 'app-signin' })).toBe('Sign in the Quail app');
    expect(named({ page: 'enroll' })).toBe('Add this device');
    expect(named({ page: 'notFound' })).toBe('Not found');
  });

  it('does not say which conversation was open once the page is signed out', () => {
    const route: Route = { page: 'conversation', id: 'a' };
    expect(pageName(route, { conversation: 'Plan the surprise party', signedOut: true })).toBe('Sign in');
    // An enrolment link works signed out, and still shows its own page.
    expect(pageName({ page: 'enroll' }, { signedOut: true })).toBe('Add this device');
  });
});

describe("the tab's title", () => {
  const tab = () => {
    const shown: string[] = [];
    return { shown, title: new TabTitle((text) => shown.push(text)) };
  };

  it('names what the page shows, then the app', () => {
    const { shown, title } = tab();
    title.shows('Memory');
    title.shows(undefined);
    expect(shown).toEqual(['Memory · Quail', 'Quail']);
  });

  it('keeps the number waiting in front as the page changes, and the name as the number does', () => {
    const { shown, title } = tab();
    title.waits(2);
    title.shows('Fix the flaky login test');
    title.waits(1);
    title.waits(0);
    expect(shown).toEqual([
      '(2) Quail',
      '(2) Fix the flaky login test · Quail',
      '(1) Fix the flaky login test · Quail',
      'Fix the flaky login test · Quail',
    ]);
  });

  it('is written in one place, besides a document window, which is named for its file', () => {
    const src = join(import.meta.dirname, '../web/src');
    const writers = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => /document\.title\s*=[^=]/.test(readFileSync(join(src, file), 'utf8')));
    expect(writers.sort()).toEqual(['main.tsx', 'views/Document.tsx']);
    expect(readFileSync(join(src, 'main.tsx'), 'utf8').match(/document\.title/g)).toHaveLength(1);
  });
});
