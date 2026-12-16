import { chmodSync, readFileSync } from 'node:fs';
import { credentialsPath } from '../paths';
import { PRIVATE_FILE_MODE, writePrivateFile } from '../privatefs';

/**
 * API keys saved with `quail setup <provider>` or /connect: one JSON file readable only by you (mode 600), so the
 * key stays out of config.toml and your shell history. A key in the environment or in config still wins.
 */
export { credentialsPath };

/**
 * The saved keys. A missing or empty file has none. A file that isn't a JSON object is undefined, so a reader can
 * treat it as empty while a writer refuses to replace it (that would lose every other saved key).
 */
function parse(path: string): Record<string, string> | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  if (!text.trim()) return {};
  try {
    const j = JSON.parse(text);
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, string>) : undefined;
  } catch {
    return undefined;
  }
}

const read = (path: string): Record<string, string> => parse(path) ?? {};

export function storedKey(provider: string, path = credentialsPath()): string | undefined {
  const k = read(path)[provider];
  return typeof k === 'string' && k ? k : undefined;
}

/** Save (or, with no key, remove) one provider's key, keeping the others. Throws when the file can't be parsed. */
export function saveKey(provider: string, key: string | undefined, path = credentialsPath()) {
  const all = parse(path);
  if (!all) throw new Error(`credentials.json isn't valid JSON; fix or delete ${path}`);
  if (key) all[provider] = key;
  else delete all[provider];
  writePrivateFile(path, JSON.stringify(all, null, 2) + '\n');
  chmodSync(path, PRIVATE_FILE_MODE); // also when the file already existed with looser permissions
}

/** "sk-or-v1-abcd…wxyz" — enough to recognise a key without showing it. */
export function maskKey(key: string): string {
  return key.length <= 12 ? '…' : `${key.slice(0, 8)}…${key.slice(-4)}`;
}
