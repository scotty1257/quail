import { readFileSync } from 'node:fs';

/** Read a JSON file, falling back when it's missing or malformed. */
export function readJson<T>(p: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
