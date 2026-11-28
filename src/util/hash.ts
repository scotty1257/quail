import { createHash } from 'node:crypto';

/** sha256 hex of a string, truncated to `n` characters. */
export const shortHash = (s: string, n = 16) => createHash('sha256').update(s).digest('hex').slice(0, n);

/** sha256 hex of a string (full length), e.g. to key trust by content. */
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
