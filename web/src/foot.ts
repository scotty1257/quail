/**
 * The sidebar's foot: who is signed in, with the way out, and the gear that holds Settings, Memory and Health. What each
 * client shows is decided here, away from the view, so a test can ask.
 */

import { type Route, routePath } from './router';
import { forgetUnsent } from './unsent';

/** Where the page runs: a browser signed in to quail web, or the desktop app, which has no sign-in. */
export type Client = 'browser' | 'desktop';

/** What the account's menu offers. Sign out is the only thing so far. */
export interface AccountAction {
  id: 'signOut';
  label: string;
}

/**
 * What the avatar's circle holds: a real name's initial, or an icon when there is no name to take one from (a person
 * for the owner, a laptop for the desktop app's machine).
 */
export type AvatarMark = { initial: string } | { icon: 'user' | 'laptop' };

/** The account row: the name beside the avatar, what the avatar shows, and the menu the row opens. */
export interface Account {
  name: string;
  avatar: AvatarMark;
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
 * The account row for a client. The desktop app talks to its own engine with no sign-in, so there is nobody to sign
 * out: it names the machine, with a laptop in the circle. A browser's account is the owner. quail has one user and
 * /auth/me names the device, not a person (the passkey is registered to "owner"), so today no `name` is passed and
 * the row says Owner with a person in the circle: the initial of "Owner" reads as an empty ring. When the server
 * gives a name, the row shows it and its initial.
 */
export function accountFor(client: Client, name?: string): Account {
  if (client === 'desktop') return { name: 'This Mac', avatar: { icon: 'laptop' }, menu: [] };
  const real = name?.trim();
  return {
    name: real || 'Owner',
    avatar: real ? { initial: avatarInitial(real) } : { icon: 'user' },
    menu: [{ id: 'signOut', label: 'Sign out' }],
  };
}

/** The pages the gear opens, in the menu's order; the same on both clients. */
export const GEAR_MENU: { page: Extract<Route['page'], 'settings' | 'memory' | 'health'>; label: string }[] = [
  { page: 'settings', label: 'Settings' },
  { page: 'memory', label: 'Memory' },
  { page: 'health', label: 'Health' },
];

/** The gear's name: an icon button says what its menu holds. */
export const GEAR_LABEL = 'Settings, Memory and Health';

/** Whether the current page is one of the gear's, so the gear is marked as the current page in their place. */
export function gearHolds(page: Route['page']): boolean {
  return GEAR_MENU.some((item) => item.page === page);
}

/** The gear's menu rows for the current page: each links to its page, and the current one is marked. */
export function gearItems(
  current: Route['page'],
): { page: (typeof GEAR_MENU)[number]['page']; label: string; href: string; current: boolean }[] {
  return GEAR_MENU.map((item) => ({
    ...item,
    href: routePath({ page: item.page }),
    current: item.page === current,
  }));
}

/** How the page posts to the server: `fetch`, or a test's stand-in. */
type Post = (url: string, init: { method: 'POST'; credentials: 'same-origin' }) => Promise<Response>;

/**
 * Signs out and leaves: once the server has ended the session, the socket is closed and the document replaced, so
 * nothing of the session survives in the tab (the conversations the page followed, unsent messages, Recent) and
 * the next sign-in starts from an empty page. When the sign-out fails, this rejects with its sentence and does
 * neither: the page stays signed in and connected.
 */
export async function leave(steps: {
  post: Post;
  /** Closes the connection for good. */
  close: () => void;
  /** Replaces the document, as `location.replace` does. */
  replace: (url: string) => void;
}): Promise<void> {
  await signOut(steps.post);
  forgetUnsent();
  steps.close();
  steps.replace('/');
}

/**
 * Signs this browser out: POST /auth/logout, which ends the session and clears the cookie. Rejects with a sentence
 * for the owner when the server refused or was not reached; the page then stays signed in and shows it.
 */
export async function signOut(post: Post): Promise<void> {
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
