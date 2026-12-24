import { type Config, ensureConfigFile } from '../config';
import type { TomlScalar } from '../config/edit';
import { CONFIG_FIELDS, type ConfigField, fieldValue, parseFieldInput, saveField } from '../config/fields';
import { configPath } from '../paths';
import type { CliArgs } from './args';

const USAGE = 'Usage: quail config get <key> | quail config set <key> <value>';

/**
 * `quail config`: with no words, create the config file if it's missing and print its path. `list`, `get` and `set`
 * read and change settings from the shell, for scripts and quick edits. A change from here reaches new sessions only,
 * since a running session has its own copy of the config.
 */
export function configCommand(config: Config, { rest }: CliArgs): void {
  const [verb, ...words] = rest;
  switch (verb) {
    case undefined:
      console.log(ensureConfigFile());
      return;
    case 'list':
      listSettings(config);
      return;
    case 'get':
      getSetting(config, words);
      return;
    case 'set':
      setSetting(config, words);
      return;
    default:
      fail('Usage: quail config | quail config list | quail config get <key> | quail config set <key> <value>');
      return;
  }
}

/** One `key = value` line per setting, grouped under a `# Section` heading with a blank line between groups. */
function listSettings(config: Config): void {
  const sections = new Map<string, string[]>();
  for (const field of CONFIG_FIELDS) {
    const lines = sections.get(field.section) ?? [];
    lines.push(`${field.key} = ${tomlValue(fieldValue(config, field))}`);
    sections.set(field.section, lines);
  }
  console.log([...sections].map(([section, lines]) => [`# ${section}`, ...lines].join('\n')).join('\n\n'));
}

/** The value alone, without quotes, so a script can use it as it is. */
function getSetting(config: Config, [key]: string[]): void {
  if (key === undefined) {
    fail(USAGE);
    return;
  }
  const field = findField(key);
  if (!field) {
    unknownSetting(key);
    return;
  }
  console.log(String(fieldValue(config, field)));
}

/**
 * Checks the typed value the same way the settings page does, then writes it. The config file is created first so a
 * fresh install has the template to write into. A value that doesn't fit writes nothing.
 */
function setSetting(config: Config, [key, ...valueWords]: string[]): void {
  if (key === undefined || valueWords.length === 0) {
    fail(USAGE);
    return;
  }
  const field = findField(key);
  if (!field) {
    unknownSetting(key);
    return;
  }
  const parsed = parseFieldInput(field, valueWords.join(' '));
  if (!parsed.ok) {
    fail(parsed.error);
    return;
  }
  ensureConfigFile();
  let note: string | undefined;
  try {
    note = saveField(configPath(), config, field, parsed.value);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return;
  }
  const saved = `Saved ${field.key} = ${tomlValue(parsed.value)}. Applies to new sessions.`;
  console.log(note ? `${saved} ${note}` : saved);
}

function findField(key: string): ConfigField | undefined {
  return CONFIG_FIELDS.find((f) => f.key === key);
}

/**
 * Says the key is unknown and, when one setting fits it, names that setting. A bare name such as `mouse` is the
 * usual slip, since the settings are dotted by table (`ui.mouse`), and so is a letter-case difference.
 */
function unknownSetting(key: string): void {
  const lines = [`Unknown setting ${key}. Settings you can change: quail config list.`];
  const guess = suggestedField(key);
  if (guess) lines.push(`Did you mean ${guess.key}?`);
  fail(lines.join('\n'));
}

function suggestedField(key: string): ConfigField | undefined {
  const lower = key.toLowerCase();
  return CONFIG_FIELDS.find((f) => {
    const fieldKey = f.key.toLowerCase();
    return fieldKey === lower || fieldKey.endsWith(`.${lower}`);
  });
}

/** A value as config.toml writes it: strings in double quotes, numbers and booleans bare. */
function tomlValue(value: TomlScalar): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/** Prints an error and makes the command exit 1, without ending the process. */
function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}
