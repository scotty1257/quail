import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDir } from '../paths';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../privatefs';

/** sha256 hex of a string, truncated to `n` characters. */
export const shortHash = (s: string, n = 16) => createHash('sha256').update(s).digest('hex').slice(0, n);

/** sha256 hex of a string (full length), e.g. to key trust by content. */
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** The install's telemetry key, by key-file path (one per data folder, read once). */
const installKeys = new Map<string, Buffer>();

/**
 * This install's secret key for request hashes: 32 random bytes in `telemetry.key` in the data folder (0600), made on
 * first use. Created with O_EXCL, so two quail processes starting together agree on one key.
 */
function installKey(): Buffer {
  const path = join(dataDir(), 'telemetry.key');
  const known = installKeys.get(path);
  if (known) return known;
  let hex: string;
  try {
    ensurePrivateDir(dirname(path));
    hex = randomBytes(32).toString('hex');
    writeFileSync(path, hex, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
  } catch {
    hex = readFileSync(path, 'utf8').trim();
  }
  const key = Buffer.from(hex, 'hex');
  installKeys.set(path, key);
  return key;
}

/**
 * The hash of a request body that telemetry records: HMAC-SHA256 under this install's key, truncated to `n`. It still
 * tells two requests apart on this machine (the prefix-cache checks compare them), but a shared telemetry file can't
 * be checked against a guessed prompt, as a plain sha256 could.
 */
export const requestHash = (s: string, n = 16) =>
  createHmac('sha256', installKey()).update(s).digest('hex').slice(0, n);
