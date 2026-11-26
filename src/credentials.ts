import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CONFIG_DIR } from './config';

/**
 * API keys saved with `quail setup <provider>` or /connect: one JSON file readable only by you (mode 600), so the
 * key stays out of config.toml and your shell history. A key in the environment or in config still wins.
 */
// A function, not a constant: config imports this module (via providers) before CONFIG_DIR is set.
export const credentialsPath = () => join(process.env.QUAIL_CONFIG_DIR || CONFIG_DIR, 'credentials.json');

function read(path: string): Record<string, string> {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'));
    return j && typeof j === 'object' ? (j as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function storedKey(provider: string, path = credentialsPath()): string | undefined {
  const k = read(path)[provider];
  return typeof k === 'string' && k ? k : undefined;
}

export function saveKey(provider: string, key: string | undefined, path = credentialsPath()) {
  const all = read(path);
  if (key) all[provider] = key;
  else delete all[provider];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
  if (existsSync(path)) chmodSync(path, 0o600); // also when the file already existed with looser permissions
}

/** "sk-or-v1-abcd…wxyz" — enough to recognise a key without showing it. */
export function maskKey(key: string): string {
  return key.length <= 12 ? '…' : `${key.slice(0, 8)}…${key.slice(-4)}`;
}
