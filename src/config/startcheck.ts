import { existsSync, readFileSync } from 'node:fs';
import { CARAMEL_VOICES } from '../voice/tts';
import { type ConfigIssue, validateConfig } from './check';
import type { TomlScalar } from './edit';
import { DEFAULTS, parseConfigText } from './index';

/** What the check on config.toml uses in place of a value it drops: the end of its message. */
const INSTEAD = /; using ([^;]*)$/;

/**
 * Why the next start would drop `value` for a setting and use another in its place, or undefined when it would use it.
 * It is the start's own check on the file at `path` with the value in it, so it goes by the rest of the file: which
 * names and rates suit the voice depends on the speech engine that is saved. The sentence is the check's too, without
 * its end ("; using "caramel-2-female""), which is about a value already in the file. The check never repeats a value,
 * as any in the file may be a key; this one was given just now, so it is put in front.
 */
export function droppedAtStart(
  path: string,
  table: string | undefined,
  name: string,
  value: TomlScalar,
): string | undefined {
  const raw = rawFile(path);
  if (!raw) return undefined;
  const key = dotted(table, name);
  const issue = startIssues(withValue(raw, table, name, value)).find((i) => i.path === key);
  return issue && `${JSON.stringify(value)} ${issue.message.replace(INSTEAD, '')}.`;
}

/** A setting in the file that the start can't use, by its dotted key, and what it uses `instead`, in words. */
export interface Unused {
  key: string;
  value: unknown;
  instead: string;
}

/**
 * The other settings in the file at `path` that saving `value` puts out of use, such as a macOS voice when the speech
 * engine becomes caramel. The next start says so too, but by then nobody is thinking of the setting that did it. One the
 * start can't use already is left out: this save is not what is wrong with it.
 */
export function putOutOfUse(path: string, table: string | undefined, name: string, value: TomlScalar): Unused[] {
  const raw = rawFile(path);
  if (!raw) return [];
  const before = new Set(unusedAtStart(raw).map((u) => u.key));
  const key = dotted(table, name);
  return unusedAtStart(withValue(raw, table, name, value)).filter((u) => u.key !== key && !before.has(u.key));
}

/**
 * The settings in the file at `path` that the value saved for a choice setting keeps out of use: those the start could
 * use with another of its `choices`. What putOutOfUse says as the value is saved, for reading it back later. The file
 * is read once, and nothing more is checked while the start can use everything in it.
 */
export function keptOutOfUse(
  path: string,
): (table: string | undefined, name: string, choices: readonly string[]) => Unused[] {
  const raw = rawFile(path);
  const unused = raw ? unusedAtStart(raw) : [];
  if (!raw || unused.length === 0) return () => [];
  return (table, name, choices) => {
    const others = choices.map((c) => new Set(unusedAtStart(withValue(raw, table, name, c)).map((u) => u.key)));
    return unused.filter((u) => u.key !== dotted(table, name) && others.some((keys) => !keys.has(u.key)));
  };
}

function unusedAtStart(raw: Record<string, unknown>): Unused[] {
  const dropped = startIssues(raw).flatMap(({ path: key, message }) => {
    const instead = INSTEAD.exec(message)?.[1];
    return instead ? [{ key, value: valueAt(raw, key), instead }] : [];
  });
  return [...dropped, ...unusedBySay(raw)];
}

/**
 * The start's check takes these without a word, as they are what a Caramel-2 voice is set to: macOS say has no such voice
 * and no such speed, and goes by the system's (sayArgs).
 */
function unusedBySay(raw: Record<string, unknown>): Unused[] {
  if (valueAt(raw, 'voice.engine') !== 'say') return [];
  const name = valueAt(raw, 'voice.name');
  const rate = valueAt(raw, 'voice.rate');
  const unused: Unused[] = [];
  if (CARAMEL_VOICES.includes(name as string)) {
    unused.push({ key: 'voice.name', value: name, instead: 'the system voice' });
  }
  // 0 and 1 are the usual speed, which is what the system's rate is.
  if (typeof rate === 'number' && rate > 0 && rate <= 2 && rate !== 1) {
    unused.push({ key: 'voice.rate', value: rate, instead: 'the system rate' });
  }
  return unused;
}

/** What the start says of these settings. It takes out what it drops, so it is given a copy. */
function startIssues(raw: Record<string, unknown>): ConfigIssue[] {
  return validateConfig(structuredClone(raw), DEFAULTS as unknown as Record<string, unknown>);
}

const dotted = (table: string | undefined, name: string) => (table === undefined ? name : `${table}.${name}`);

/** The settings `raw` with one of them changed. */
function withValue(raw: Record<string, unknown>, table: string | undefined, name: string, value: TomlScalar) {
  if (table === undefined) return { ...raw, [name]: value };
  return { ...raw, [table]: { ...(raw[table] as object | undefined), [name]: value } };
}

function valueAt(raw: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], raw);
}

/** The file's settings as written, or undefined when it can't be read: saving to it fails then, and says so. */
function rawFile(path: string): Record<string, unknown> | undefined {
  try {
    return existsSync(path) ? parseConfigText(readFileSync(path, 'utf8')).raw : {};
  } catch {
    return undefined;
  }
}
