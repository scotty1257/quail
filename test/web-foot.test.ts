import { describe, expect, it, vi } from 'vitest';
import {
  accountFor,
  avatarInitial,
  GEAR_LABEL,
  GEAR_MENU,
  gearHolds,
  gearItems,
  leave,
  signOut,
} from '../web/src/foot';

describe("the avatar's initial", () => {
  it('is the first letter or digit of the name, in capitals', () => {
    expect(avatarInitial('Owner')).toBe('O');
    expect(avatarInitial('  scotty')).toBe('S');
    expect(avatarInitial('This Mac')).toBe('T');
    expect(avatarInitial('élan')).toBe('É');
    expect(avatarInitial('42 Wallaby Way')).toBe('4');
    expect(avatarInitial('(quail)')).toBe('Q');
  });

  it('is a question mark when the name has nothing to show', () => {
    expect(avatarInitial('')).toBe('?');
    expect(avatarInitial(' … ')).toBe('?');
  });
});

describe('the account row', () => {
  it('names the owner in a browser, with a person in the circle, and offers Sign out', () => {
    // The initial of "Owner" would read as an empty ring.
    expect(accountFor('browser')).toEqual({
      name: 'Owner',
      avatar: { icon: 'user' },
      menu: [{ id: 'signOut', label: 'Sign out' }],
    });
  });

  it('says This Mac in the desktop app, with a laptop in the circle, and offers nothing: it has no sign-in', () => {
    expect(accountFor('desktop')).toEqual({ name: 'This Mac', avatar: { icon: 'laptop' }, menu: [] });
  });

  it("shows a real name's initial once the server gives one, and keeps Owner for a blank one", () => {
    expect(accountFor('browser', 'scotty')).toMatchObject({ name: 'scotty', avatar: { initial: 'S' } });
    expect(accountFor('browser', '  ')).toMatchObject({ name: 'Owner', avatar: { icon: 'user' } });
    // The app has nobody signed in, whatever it is told.
    expect(accountFor('desktop', 'scotty')).toMatchObject({ name: 'This Mac', avatar: { icon: 'laptop' } });
  });
});

describe('the gear', () => {
  it('opens Settings, Memory and Health, in that order, on both clients', () => {
    expect(GEAR_MENU).toEqual([
      { page: 'settings', label: 'Settings' },
      { page: 'memory', label: 'Memory' },
      { page: 'health', label: 'Health' },
    ]);
    expect(GEAR_LABEL).toBe('Settings, Memory and Health');
  });

  it('stands for the current page when that is Settings, Memory or Health, and for no other', () => {
    expect(gearHolds('settings')).toBe(true);
    expect(gearHolds('memory')).toBe(true);
    expect(gearHolds('health')).toBe(true);
    for (const page of [
      'home',
      'sessions',
      'projects',
      'pictures',
      'extensions',
      'conversation',
      'notFound',
    ] as const) {
      expect(gearHolds(page), page).toBe(false);
    }
  });
});

describe("the gear's menu rows", () => {
  it('link to their pages, and the one for the current page says so', () => {
    expect(gearItems('health')).toEqual([
      { page: 'settings', label: 'Settings', href: '/settings', current: false },
      { page: 'memory', label: 'Memory', href: '/memory', current: false },
      { page: 'health', label: 'Health', href: '/health', current: true },
    ]);
    expect(gearItems('settings').map((i) => i.current)).toEqual([true, false, false]);
    expect(gearItems('memory').map((i) => i.current)).toEqual([false, true, false]);
    expect(gearItems('home').map((i) => i.current)).toEqual([false, false, false]);
  });
});

describe('leaving the page on sign-out', () => {
  const ok = async () => new Response('{"signedOut":true}', { status: 200 });

  it('signs out, closes the socket, then replaces the document, so nothing of the session stays', async () => {
    const steps: string[] = [];
    await leave({
      post: async () => {
        steps.push('post');
        return ok();
      },
      close: () => steps.push('close'),
      replace: (url) => steps.push(`replace ${url}`),
    });
    expect(steps).toEqual(['post', 'close', 'replace /']);
  });

  it('stays on the page, signed in and connected, when the server refuses or is not reached', async () => {
    const close = vi.fn();
    const replace = vi.fn();
    const refused = async () => new Response('{"error":"This request came from another site."}', { status: 403 });
    await expect(leave({ post: refused, close, replace })).rejects.toThrow('This request came from another site.');
    const unreachable = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(leave({ post: unreachable, close, replace })).rejects.toThrow("Sign out didn't reach the server.");
    expect(close).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('signing out', () => {
  it('posts to /auth/logout with the cookie, and resolves when the server says it is done', async () => {
    const post = vi.fn(async () => new Response('{"signedOut":true}', { status: 200 }));
    await expect(signOut(post)).resolves.toBeUndefined();
    expect(post).toHaveBeenCalledWith('/auth/logout', { method: 'POST', credentials: 'same-origin' });
  });

  it("gives the server's sentence when it refuses", async () => {
    const refused = async () =>
      new Response('{"error":"Too many sign-in attempts. Wait a minute and try again."}', { status: 429 });
    await expect(signOut(refused)).rejects.toThrow('Too many sign-in attempts. Wait a minute and try again.');
  });

  it('says what to do when the refusal has no sentence, or the request never arrived', async () => {
    await expect(signOut(async () => new Response('nope', { status: 500 }))).rejects.toThrow(
      'Sign out failed (500). Try again.',
    );
    const unreachable = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(signOut(unreachable)).rejects.toThrow(
      "Sign out didn't reach the server. Check the connection and try again.",
    );
  });
});
