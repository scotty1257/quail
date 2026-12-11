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

/**
 * Whether a URL or `host:port` points at this machine: localhost, any 127.x address, ::1, or 0.0.0.0 (the
 * all-interfaces bind address, which connects locally). Only such a server can be started from here, and only such
 * a server is trusted to run without an API key. Anything that can't be parsed counts as remote.
 */
export function isLocalHost(host: string): boolean {
  try {
    const { hostname } = new URL(host.includes('://') ? host : `http://${host}`);
    if (['localhost', '[::1]', '0.0.0.0'].includes(hostname)) return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
  } catch {
    return false;
  }
}
