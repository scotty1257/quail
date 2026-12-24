import { existsSync, readFileSync } from 'node:fs';
import { validateConfig } from './check';
import type { TomlScalar } from './edit';
import { DEFAULTS, parseConfigText } from './index';

/**
 * Why the next start would drop `value` for a setting and use another in its place, or undefined when it would use it.
 * It is the start's own check on the file at `path` with the value in it, so it goes by the rest of the file: which
 * names and rates suit the voice depends on the speech engine that is saved. The sentence is the check's too, without
 * its end ("; using "af_heart""), which is about a value already in the file.
 */
export function droppedAtStart(
  path: string,
  table: string | undefined,
  name: string,
  value: TomlScalar,
): string | undefined {
  const raw = rawFile(path);
  if (!raw) return undefined;
  if (table === undefined) raw[name] = value;
  else raw[table] = { ...(raw[table] as object | undefined), [name]: value };
  const key = table === undefined ? name : `${table}.${name}`;
  const issue = validateConfig(raw, DEFAULTS as unknown as Record<string, unknown>).find((i) => i.path === key);
  return issue && `${issue.message.replace(/; using [^;]*$/, '')}.`;
}

/** The file's settings as written, or undefined when it can't be read: saving to it fails then, and says so. */
function rawFile(path: string): Record<string, unknown> | undefined {
  try {
    return existsSync(path) ? parseConfigText(readFileSync(path, 'utf8')).raw : {};
  } catch {
    return undefined;
  }
}
