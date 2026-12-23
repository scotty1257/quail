/**
 * The pure parts of /app-signin, the page the iPhone app opens in Apple's sign-in sheet (views/AppSignIn.tsx). A web
 * view in the app has no passkeys, so the owner signs in in the sheet and the server hands the app a session of its
 * own for a one-time code, bound to a PKCE challenge whose verifier only the app holds.
 */

/** A PKCE S256 challenge: 32 bytes as base64url, so exactly 43 characters. */
const CHALLENGE = /^[\w-]{43}$/;

/** The app's challenge from the address's fragment, which never reaches a server log, or undefined for anything else. */
export function challengeFrom(hash: string): string | undefined {
  const challenge = hash.startsWith('#') ? hash.slice(1) : '';
  return CHALLENGE.test(challenge) ? challenge : undefined;
}

/** Where the page sends the code: the scheme the app's sign-in sheet waits for, which closes it. */
export function callbackUrl(code: string): string {
  return `quail-signin://done?code=${encodeURIComponent(code)}`;
}

/** The server's one-time code for the app's challenge. A reply that holds no code is a failure, never a sign-in. */
export async function requestAppCode(challenge: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const res = await fetchFn('/api/app/code', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challenge }),
  });
  const body = (await res.json().catch(() => undefined)) as { code?: unknown; error?: string } | null | undefined;
  if (!res.ok) throw new Error(body?.error ?? `The server answered ${res.status}.`);
  if (typeof body?.code !== 'string' || !body.code) throw new Error('The server sent no sign-in code. Try again.');
  return body.code;
}
