import { readFileSync } from 'node:fs';

// package.json sits next to the bundle in dist/ and two levels up from src/, so try both.
function version(): string {
  for (const p of ['../package.json', '../../package.json']) {
    try {
      return (JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8')) as { version: string }).version;
    } catch {}
  }
  return '0.0.0';
}

/** The one User-Agent quail sends; the version comes from package.json so it never drifts. */
export const USER_AGENT = `quail/${version()} (local assistant)`;
