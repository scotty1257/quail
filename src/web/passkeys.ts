import { createHash, randomBytes } from 'node:crypto';
import { addColumn, getDb } from '../store/db';

type DB = ReturnType<typeof getDb>;

/** A registered passkey: the credential the browser holds, and which of the owner's devices it is. */
export interface Passkey {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  device: string;
}

/** How long a sign-in lasts without use; each use slides it forward. */
export const SESSION_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;

/** How long a check of the passkey counts, for what a sign-in alone may not do (isFresh). */
export const FRESH_MS = 5 * 60_000;

/** The schema is created on first use, per database handle (the tests swap databases between cases). */
const ready = new WeakSet<DB>();

function db(): DB {
  const handle = getDb();
  if (ready.has(handle)) return handle;
  handle.exec(`
    CREATE TABLE IF NOT EXISTS web_passkeys (
      id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL,
      device TEXT NOT NULL, created INTEGER NOT NULL, last_used INTEGER);
    CREATE TABLE IF NOT EXISTS web_sessions (
      hash TEXT PRIMARY KEY, device TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS web_enrolments (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS web_device_tokens (hash TEXT PRIMARY KEY, device TEXT NOT NULL, created INTEGER NOT NULL);
  `);
  // Which passkey signed a session in. NULL in sessions saved before it was recorded (see revokePasskey).
  addColumn(handle, 'web_sessions', 'passkey', 'TEXT');
  ready.add(handle);
  return handle;
}

/**
 * Secrets are stored as their SHA-256 only: a copy of the database (a backup, a volume snapshot) can't sign anyone
 * in. They are 32 random bytes, so a plain hash is enough; a slow hash is for guessable passwords.
 */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** A new random secret, URL-safe. */
export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function savePasskey(p: Passkey, now: number): void {
  db()
    .prepare(
      'INSERT INTO web_passkeys (id, public_key, counter, transports, device, created) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(p.id, p.publicKey, p.counter, JSON.stringify(p.transports), p.device, now);
}

export function passkeyById(id: string): Passkey | undefined {
  const row = db().prepare('SELECT * FROM web_passkeys WHERE id = ?').get(id) as
    | { id: string; public_key: Uint8Array; counter: number; transports: string; device: string }
    | undefined;
  if (!row) return undefined;
  return {
    id: row.id,
    publicKey: new Uint8Array(row.public_key),
    counter: row.counter,
    transports: JSON.parse(row.transports),
    device: row.device,
  };
}

export function passkeyUsed(id: string, counter: number, now: number): void {
  db().prepare('UPDATE web_passkeys SET counter = ?, last_used = ? WHERE id = ?').run(counter, now, id);
}

/** Stores a one-time enrolment token (as its hash) that is good until `expires`. */
export function saveEnrolment(token: string, expires: number): void {
  db().prepare('INSERT INTO web_enrolments (hash, expires, used) VALUES (?, ?, 0)').run(hashSecret(token), expires);
}

/** Whether an enrolment token is live: issued, unused and unexpired. */
export function enrolmentLive(token: string, now: number): boolean {
  if (!token) return false;
  const row = db().prepare('SELECT expires, used FROM web_enrolments WHERE hash = ?').get(hashSecret(token)) as
    | { expires: number; used: number }
    | undefined;
  return row !== undefined && row.used === 0 && row.expires > now;
}

/** Spends an enrolment token. True only for the one call that spent a live token, so two racing registrations can't both use it. */
export function spendEnrolment(token: string, now: number): boolean {
  return (
    db()
      .prepare('UPDATE web_enrolments SET used = 1 WHERE hash = ? AND used = 0 AND expires > ?')
      .run(hashSecret(token), now).changes === 1
  );
}

/**
 * Starts a signed-in session for `device`, signed in with the passkey `passkey`, so removing that passkey ends it.
 * Returns the cookie value (the database keeps only its hash).
 */
export function startSession(device: string, now: number, passkey?: string): string {
  const id = newSecret();
  db()
    .prepare('INSERT INTO web_sessions (hash, device, passkey, created, expires) VALUES (?, ?, ?, ?, ?)')
    .run(hashSecret(id), device, passkey ?? null, now, now + SESSION_DAYS * DAY_MS);
  return id;
}

/**
 * The device a session cookie belongs to, or undefined when it is unknown or expired. A live session's expiry slides
 * forward, at most once an hour so a busy page doesn't write on every request.
 */
export function sessionDevice(id: string, now: number): string | undefined {
  const hash = hashSecret(id);
  const row = db().prepare('SELECT device, expires FROM web_sessions WHERE hash = ?').get(hash) as
    | { device: string; expires: number }
    | undefined;
  if (!row || row.expires <= now) return undefined;
  const fresh = now + SESSION_DAYS * DAY_MS;
  if (fresh - row.expires > 60 * 60_000) {
    db().prepare('UPDATE web_sessions SET expires = ? WHERE hash = ?').run(fresh, hash);
  }
  return row.device;
}

/**
 * The passkey a live session was signed in with, so a session started on its behalf can be recorded under the same
 * one. Undefined when the session is unknown or expired, or was saved before passkeys were recorded. Only a lookup: it
 * doesn't slide the expiry.
 */
export function sessionPasskey(id: string, now: number): string | undefined {
  const row = db().prepare('SELECT passkey, expires FROM web_sessions WHERE hash = ?').get(hashSecret(id)) as
    | { passkey: string | null; expires: number }
    | undefined;
  if (!row || row.expires <= now) return undefined;
  return row.passkey ?? undefined;
}

/**
 * The last passkey check of each sign-in, by the hash of its cookie (signInOf in auth.ts). In memory: a restart of the
 * server forgets them, and the owner confirms once more.
 */
const checks = new Map<string, { at: number; passkey: string }>();

/** Notes that the owner behind a sign-in has just confirmed with `passkey` that it is them. */
export function noteFresh(signIn: string, passkey: string, now: number): void {
  for (const [other, { at }] of checks) if (!isRecent(at, now)) checks.delete(other);
  checks.set(signIn, { at: now, passkey });
}

/**
 * Whether the owner behind a sign-in confirmed in the last five minutes that it is them, with a passkey that still
 * counts. Signing in is no such check: whoever has the cookie may have it from a page that signed in a moment ago.
 */
export function isFresh(signIn: string, now: number): boolean {
  const check = checks.get(signIn);
  return check !== undefined && isRecent(check.at, now) && passkeyById(check.passkey) !== undefined;
}

/** A check from later than now is none: the clock was set back, and it would count for longer than it should. */
const isRecent = (at: number, now: number): boolean => at <= now && now - at < FRESH_MS;

/**
 * A sign-in that is still live, named as signInOf names it (the hash of its cookie), with the passkey it was made with
 * (null for one saved before that was recorded); undefined when it ended or expired. What a push subscription it made
 * needs. Only a lookup: it doesn't slide the expiry.
 */
export function liveSignIn(signIn: string, now: number): { passkey: string | null } | undefined {
  const row = db().prepare('SELECT passkey, expires FROM web_sessions WHERE hash = ?').get(signIn) as
    | { passkey: string | null; expires: number }
    | undefined;
  return row !== undefined && row.expires > now ? { passkey: row.passkey } : undefined;
}

export function endSession(id: string): void {
  db().prepare('DELETE FROM web_sessions WHERE hash = ?').run(hashSecret(id));
}

/**
 * A bearer token for a machine without a browser (the Mac's memory sync). Shown once; the database keeps its hash.
 * Issued from the server's own command line (`quail web token <device>`), or when the signed-in owner approves a
 * device link from `quail remote login`.
 */
export function issueDeviceToken(device: string, now = Date.now()): string {
  const token = newSecret();
  db()
    .prepare('INSERT INTO web_device_tokens (hash, device, created) VALUES (?, ?, ?)')
    .run(hashSecret(token), device, now);
  return token;
}

export function deviceForToken(token: string): string | undefined {
  const row = db().prepare('SELECT device FROM web_device_tokens WHERE hash = ?').get(hashSecret(token)) as
    | { device: string }
    | undefined;
  return row?.device;
}

/** The registered passkeys, for the settings page: ids and devices, never the keys. */
export function listPasskeys(): { id: string; device: string; created: number; lastUsed: number | null }[] {
  return db()
    .prepare('SELECT id, device, created, last_used AS lastUsed FROM web_passkeys ORDER BY created')
    .all() as unknown as { id: string; device: string; created: number; lastUsed: number | null }[];
}

/** Each device with live sign-ins: how many browser sessions and machine tokens it has. */
export function signedInDevices(now: number): { device: string; sessions: number; tokens: number }[] {
  const counts = new Map<string, { sessions: number; tokens: number }>();
  const entry = (device: string) => counts.get(device) ?? counts.set(device, { sessions: 0, tokens: 0 }).get(device)!;
  const sessions = db().prepare('SELECT device FROM web_sessions WHERE expires > ?').all(now) as { device: string }[];
  for (const row of sessions) entry(row.device).sessions++;
  for (const row of db().prepare('SELECT device FROM web_device_tokens').all() as { device: string }[]) {
    entry(row.device).tokens++;
  }
  return [...counts].map(([device, c]) => ({ device, ...c }));
}

/** Signs a device out everywhere: its browser sessions and its machine tokens. Returns how many were ended. */
export function revokeDevice(device: string): number {
  const sessions = db().prepare('DELETE FROM web_sessions WHERE device = ?').run(device).changes;
  const tokens = db().prepare('DELETE FROM web_device_tokens WHERE device = ?').run(device).changes;
  return Number(sessions) + Number(tokens);
}

/**
 * Removes a passkey and ends the sessions it signed in, so a lost device is signed out with it. A session that
 * doesn't say which passkey it was is ended if it has the passkey's device name: two devices can share a name, and
 * signing one out too often costs a tap, where keeping the lost one signed in costs everything. The last passkey is
 * refused: without one nobody can sign in again until someone runs `quail web enroll` at the server.
 */
export function revokePasskey(id: string): 'revoked' | 'last' | 'unknown' {
  const passkey = passkeyById(id);
  if (!passkey) return 'unknown';
  const { n } = db().prepare('SELECT COUNT(*) AS n FROM web_passkeys').get() as { n: number };
  if (n <= 1) return 'last';
  db()
    .prepare('DELETE FROM web_sessions WHERE passkey = ? OR (passkey IS NULL AND device = ?)')
    .run(id, passkey.device);
  db().prepare('DELETE FROM web_passkeys WHERE id = ?').run(id);
  return 'revoked';
}
