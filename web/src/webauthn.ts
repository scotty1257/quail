import { appBridge } from './iosapp';

/**
 * The browser half of the passkey ceremony. The server (src/web/auth.ts) speaks WebAuthn's JSON form, with binary
 * fields as base64url; navigator.credentials wants ArrayBuffers. These convert both ways, by hand rather than with a
 * client library: it is three fields each way.
 */

export function toB64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const b of view) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

type Json = Record<string, unknown>;
type Descriptor = { id: string; type: string; transports?: string[] };

const descriptors = (list: unknown) =>
  ((list as Descriptor[] | undefined) ?? []).map((d) => ({
    ...d,
    id: fromB64url(d.id).buffer,
    transports: d.transports as AuthenticatorTransport[] | undefined,
    type: 'public-key' as const,
  }));

/** Registration options from /auth/register/options, ready for navigator.credentials.create. */
export function creationOptions(json: Json): PublicKeyCredentialCreationOptions {
  const user = json.user as { id: string; name: string; displayName: string };
  return {
    ...(json as unknown as PublicKeyCredentialCreationOptions),
    challenge: fromB64url(String(json.challenge)).buffer,
    user: { ...user, id: fromB64url(user.id).buffer },
    excludeCredentials: descriptors(json.excludeCredentials),
  };
}

/** Sign-in options from /auth/login/options, ready for navigator.credentials.get. */
export function requestOptions(json: Json): PublicKeyCredentialRequestOptions {
  return {
    ...(json as unknown as PublicKeyCredentialRequestOptions),
    challenge: fromB64url(String(json.challenge)).buffer,
    allowCredentials: descriptors(json.allowCredentials),
  };
}

/** A credential from create() or get() in the JSON form the server verifies. */
export function credentialJSON(cred: PublicKeyCredential): Json {
  const r = cred.response as unknown as Record<string, ArrayBuffer | null | (() => string[])>;
  const response: Json = {};
  for (const key of ['clientDataJSON', 'attestationObject', 'authenticatorData', 'signature', 'userHandle']) {
    const value = r[key];
    if (value instanceof ArrayBuffer) response[key] = toB64url(value);
  }
  if (typeof r.getTransports === 'function') response.transports = (r.getTransports as () => string[])();
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId),
    type: cred.type,
    response,
    clientExtensionResults: cred.getClientExtensionResults(),
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
  };
}

/** POSTs to an /auth route; throws the server's sentence on failure. */
async function post(path: string, body: Json): Promise<Json> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const reply = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) throw new Error(String(reply.error ?? `The server answered ${res.status}.`));
  return reply;
}

/** Registers this device's passkey with an enrolment token (from the link's fragment); signs it in. */
export async function enrolPasskey(token: string, device: string): Promise<void> {
  const options = await post('/auth/register/options', { token, device });
  const cred = (await navigator.credentials.create({ publicKey: creationOptions(options) })) as PublicKeyCredential;
  await post('/auth/register/verify', { token, response: credentialJSON(cred) });
}

/**
 * Has the owner confirm with their passkey that it is them, for what a sign-in alone may not do (the engine's
 * `needsPasskey`). Throws the sentence to show when there can be no check, and the browser's own error when they gave
 * up.
 */
export async function confirmWithPasskey(): Promise<void> {
  if (appBridge()) throw new Error(NOT_IN_THE_APP);
  if (typeof navigator.credentials?.get !== 'function') throw new Error(NO_PASSKEYS);
  await signChallenge('/auth/fresh');
}

const NOT_IN_THE_APP = "The Quail app can't use your passkey. Open quail in Safari to change this.";
const NO_PASSKEYS = "This browser can't use a passkey. Open quail in one that can to change this.";

/** Signs in with a passkey this device holds. */
export const signInWithPasskey = (): Promise<void> => signChallenge('/auth/login');

/** Has a passkey sign what the server gives at `route`, and hands it back there. */
async function signChallenge(route: '/auth/login' | '/auth/fresh'): Promise<void> {
  const options = await post(`${route}/options`, {});
  const cred = (await navigator.credentials.get({ publicKey: requestOptions(options) })) as PublicKeyCredential;
  await post(`${route}/verify`, { response: credentialJSON(cred) });
}
