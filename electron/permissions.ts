import { APP_HOST, SCHEME } from './links';

/**
 * What a page in the app may do, for the session's permission request and check handlers. Security-sensitive: it
 * fails closed, so a permission, origin or request it can't read is a refusal, never a default.
 */

/** Permissions any page may have: writing to the clipboard, for the copy buttons. */
const ANY_PAGE = new Set(['clipboard-sanitized-write']);

/**
 * Whether `permission` is allowed. `details` is what Electron passes the handler: a request carries `mediaTypes`, a
 * check carries `mediaType`, and a check from a cross-origin frame carries `embeddingOrigin`. `origin` is the
 * requesting frame's origin (a request's `securityOrigin`, a check's `requestingOrigin`), which Chromium may serialise
 * with a trailing slash. `media` is allowed only for the microphone alone and only to the app's own pages
 * (quail://app), so the browser client can record speech; the camera, any other origin and any other permission are
 * refused.
 */
export function allowPermission(permission: string, details: unknown, origin: unknown): boolean {
  if (ANY_PAGE.has(permission)) return true;
  if (permission !== 'media') return false;
  if (!isRecord(details) || !isAppOrigin(origin)) return false;
  if ('embeddingOrigin' in details && !isAppOrigin(details.embeddingOrigin)) return false;
  if ('requestingUrl' in details && !isAppOrigin(details.requestingUrl)) return false;
  return asksForAudioOnly(details);
}

/**
 * Whether the microphone may be used once the page is allowed, given macOS's `getMediaAccessStatus('microphone')`.
 * The first time ('not-determined') macOS asks the user through `ask`; a denied, restricted or unknown status refuses
 * without asking, so the page gets NotAllowedError, and so does an `ask` that fails.
 */
export async function microphoneGrant(status: string, ask: () => Promise<boolean>): Promise<boolean> {
  if (status === 'granted') return true;
  if (status !== 'not-determined') return false;
  try {
    return (await ask()) === true;
  } catch {
    return false;
  }
}

/**
 * The permission check's answer for the microphone: yes while macOS allows it or hasn't asked yet (the request then
 * asks), no once the user has turned it off, so `navigator.permissions` tells the page the truth.
 */
export function microphoneCheck(status: string): boolean {
  return status === 'granted' || status === 'not-determined';
}

/**
 * True when a request's `mediaTypes` is exactly ['audio'] (or ['audio', 'audio']), or a check's `mediaType` is 'audio'.
 * When both are present they must both say audio only; when neither is, it is unknown and refused.
 */
function asksForAudioOnly(details: Record<string, unknown>): boolean {
  const hasTypes = 'mediaTypes' in details;
  const hasType = 'mediaType' in details;
  if (!hasTypes && !hasType) return false;
  if (hasTypes) {
    const types = details.mediaTypes;
    if (!Array.isArray(types) || types.length === 0 || !types.every((t) => t === 'audio')) return false;
  }
  return !hasType || details.mediaType === 'audio';
}

/** True for quail://app or any URL on it: the scheme and host exactly, with no port or credentials. */
function isAppOrigin(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.protocol === `${SCHEME}:` && parsed.host === APP_HOST && parsed.username === '' && parsed.password === ''
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
