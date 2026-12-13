import { describe, expect, it, vi } from 'vitest';
import { accountFor, avatarInitial, GEAR_LABEL, GEAR_MENU, gearHolds, signOut } from '../web/src/foot';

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
  it('names the owner in a browser and offers Sign out', () => {
    expect(accountFor('browser')).toEqual({
      name: 'Owner',
      initial: 'O',
      menu: [{ id: 'signOut', label: 'Sign out' }],
    });
  });

  it('says This Mac in the desktop app, which has no sign-in, and offers nothing', () => {
    expect(accountFor('desktop')).toEqual({ name: 'This Mac', initial: 'T', menu: [] });
  });
});

describe('the gear', () => {
  it('opens Settings and Health, in that order, on both clients', () => {
    expect(GEAR_MENU).toEqual([
      { page: 'settings', label: 'Settings' },
      { page: 'health', label: 'Health' },
    ]);
    expect(GEAR_LABEL).toBe('Settings and Health');
  });

  it('stands for the current page when that is Settings or Health, and for no other', () => {
    expect(gearHolds('settings')).toBe(true);
    expect(gearHolds('health')).toBe(true);
    for (const page of ['home', 'sessions', 'projects', 'memory', 'conversation', 'notFound'] as const) {
      expect(gearHolds(page), page).toBe(false);
    }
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
