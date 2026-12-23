import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiOptions } from './api';
import { answer, COOKIE, cookieValue, passkeyPrincipal, SECRET_SHAPE } from './auth';
import { hashSecret, newSecret, passkeyById, SESSION_DAYS, sessionPasskey, startSession } from './passkeys';

/**
 * Signs the iPhone app in. A free Apple account can't give the app's web view passkeys, so the owner signs in with
 * theirs in Apple's sign-in sheet, and the page there asks for a one-time code that the app redeems for a session of
 * its own. The code is bound to a secret only the app holds (PKCE, RFC 7636): the page sends the SHA-256 of the app's
 * verifier, and the code is worth nothing without the verifier itself, so seeing the callback URL signs nobody in.
 */

/** The device name of the app's session, as Settings, Devices shows it. */
export const APP_DEVICE = 'iPhone app';

/** How long the app has to redeem a code: the sheet hands it over at once, so this only covers a slow network. */
const APP_CODE_MS = 60_000;
/** Codes waiting at once. One sign-in needs one; the rest allow for retries. */
const MAX_PENDING_APP_CODES = 5;
/** A SHA-256 in base64url without padding. */
const CHALLENGE_SHAPE = /^[\w-]{43}$/;

/** A code waiting for the app. Kept in memory: a restart cancels it. */
interface PendingAppCode {
  challenge: string;
  /** The passkey that approved it. The app's session is recorded under it, so removing the passkey ends that too. */
  passkey: string;
  expires: number;
}

/** By the code's hash, so the code itself is never stored. */
const codes = new Map<string, PendingAppCode>();

/**
 * Gives the owner's browser a code for the app that made `body.challenge`. It takes a passkey session, never a device
 * token: a token may only sync memory, and must not be able to turn itself into a full sign-in.
 */
export function issueAppCode(
  req: IncomingMessage,
  res: ServerResponse,
  o: Pick<ApiOptions, 'now'>,
  body: Record<string, unknown>,
  now: number,
): true {
  const cookie = cookieValue(req.headers.cookie, COOKIE);
  if (!cookie || !passkeyPrincipal(req, o)) {
    return answer(res, 401, { error: 'Sign in with your passkey to sign the app in.' });
  }
  const { challenge } = body;
  if (typeof challenge !== 'string' || !CHALLENGE_SHAPE.test(challenge)) {
    return answer(res, 400, { error: 'This sign-in link is not complete. Start again from the Quail app.' });
  }
  // A session from before passkeys were recorded: removing its passkey could not sign the app out.
  const passkey = sessionPasskey(cookie, now);
  if (!passkey) {
    return answer(res, 409, { error: 'Sign out and sign in again with your passkey, then try once more.' });
  }
  for (const [hash, pending] of codes) if (pending.expires <= now) codes.delete(hash);
  if (codes.size >= MAX_PENDING_APP_CODES) {
    return answer(res, 429, { error: 'Too many app sign-ins are waiting. Wait a minute and try again.' });
  }
  const code = newSecret();
  codes.set(hashSecret(code), { challenge, passkey, expires: now + APP_CODE_MS });
  return answer(res, 200, { code });
}

/**
 * Trades a code and its verifier for a session. Anyone may ask, because the app has no sign-in until this answers;
 * the code and verifier are the proof, and the caller counts each try against its address first.
 */
export function redeemAppCode(res: ServerResponse, body: Record<string, unknown>, now: number): true {
  const { code, verifier } = body;
  if (typeof code !== 'string' || !SECRET_SHAPE.test(code)) return refuseAppCode(res);
  if (typeof verifier !== 'string' || !SECRET_SHAPE.test(verifier)) return refuseAppCode(res);
  const hash = hashSecret(code);
  const pending = codes.get(hash);
  // Spent before it is judged, so a code someone else got hold of allows one guess at the verifier, not many.
  codes.delete(hash);
  if (!pending || pending.expires <= now || !answersChallenge(verifier, pending.challenge)) return refuseAppCode(res);
  // The passkey may have been removed since: a session started under it now could no longer be ended with it.
  if (!passkeyById(pending.passkey)) return refuseAppCode(res);
  const session = startSession(APP_DEVICE, now, pending.passkey);
  return answer(res, 200, { session, maxAge: SESSION_DAYS * 86400 });
}

/** The one refusal for every failed redeem, so it doesn't say whether the code or the verifier was wrong. */
export function refuseAppCode(res: ServerResponse): true {
  return answer(res, 401, { error: 'That sign-in code did not work. Start again from the Quail app.' });
}

/** Empties the table, which outlives a test's server. */
export function forgetAppCodes(): void {
  codes.clear();
}

/** Both sides are 43 ASCII characters, the equal lengths timingSafeEqual needs. */
function answersChallenge(verifier: string, challenge: string): boolean {
  const answered = createHash('sha256').update(verifier).digest('base64url');
  return timingSafeEqual(Buffer.from(answered), Buffer.from(challenge));
}
