/**
 * The sidebar's foot: who is signed in, with the way out, and the gear that holds Settings and Health. What each
 * client shows is decided here, away from the view, so a test can ask.
 */

import type { Route } from './router';

/** Where the page runs: a browser signed in to quail web, or the desktop app, which has no sign-in. */
export type Client = 'browser' | 'desktop';

/** What the account's menu offers. Sign out is the only thing so far. */
export interface AccountAction {
  id: 'signOut';
  label: string;
}

/** The account row: the name beside the avatar, the avatar's initial, and the menu the row opens. */
export interface Account {
  name: string;
  initial: string;
  /** Empty in the desktop app: the row is then plain text, not a button. */
  menu: AccountAction[];
}

/**
 * The initial an avatar shows: the name's first letter or digit, in capitals, skipping spaces and punctuation. A name
 * with neither shows a question mark rather than an empty circle.
 */
export function avatarInitial(name: string): string {
  const first = name.match(/[\p{L}\p{N}]/u)?.[0];
  return first ? first.toUpperCase() : '?';
}

/**
 * quail has one user and /auth/me names the device, not a person (the passkey is registered to "owner"), so a
 * browser's account is the owner. The desktop app talks to its own engine with no sign-in, so there is nobody to
 * sign out: it names the machine instead.
 */
const NAME: Record<Client, string> = { browser: 'Owner', desktop: 'This Mac' };

/** The account row for a client. */
export function accountFor(client: Client): Account {
  const name = NAME[client];
  return {
    name,
    initial: avatarInitial(name),
    menu: client === 'browser' ? [{ id: 'signOut', label: 'Sign out' }] : [],
  };
}

/** The pages the gear opens, in the menu's order; the same on both clients. */
export const GEAR_MENU: { page: Extract<Route['page'], 'settings' | 'health'>; label: string }[] = [
  { page: 'settings', label: 'Settings' },
  { page: 'health', label: 'Health' },
];

/** The gear's name: an icon button says what its menu holds. */
export const GEAR_LABEL = 'Settings and Health';

/** Whether the current page is one of the gear's, so the gear is marked as the current page in their place. */
export function gearHolds(page: Route['page']): boolean {
  return GEAR_MENU.some((item) => item.page === page);
}

/**
 * Signs this browser out: POST /auth/logout, which ends the session and clears the cookie. Rejects with a sentence
 * for the owner when the server refused or was not reached; the page then stays signed in and shows it.
 */
export async function signOut(
  post: (url: string, init: { method: 'POST'; credentials: 'same-origin' }) => Promise<Response>,
): Promise<void> {
  let res: Response;
  try {
    res = await post('/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } catch {
    throw new Error("Sign out didn't reach the server. Check the connection and try again.");
  }
  if (res.ok) return;
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  throw new Error(typeof body.error === 'string' ? body.error : `Sign out failed (${res.status}). Try again.`);
}
