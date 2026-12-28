import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import type { ThinkLevel } from '../llm/thinklevels';
import { writePrivateFile } from '../privatefs';
import { whyUnreadable } from './unreadable';

/** A value config.toml can hold: the settings page writes booleans, whole and fractional numbers, and strings. */
export type TomlScalar = string | number | boolean;

/** A line-range of the file that belongs to one table: `[start, end)`. */
interface Region {
  start: number;
  end: number;
}

/**
 * Set `key = "value"` in a TOML `[table]`, editing the text so comments and layout survive: an existing
 * (uncommented) key in that table is replaced, otherwise the line is added at the end of the table, and the
 * table is created at the end of the file if it doesn't exist.
 *
 * Only plain `[table]` sections and `key = …` lines are edited in place. The result is parsed with the same
 * parser config.ts reads with, and anything else (an inline table, a dotted key, a multi-line string) throws
 * instead of writing a file quail can't load. So does a text that can't be read to begin with, naming the line.
 * Callers must write the file only after this returns.
 */
export function setTomlString(text: string, table: string, key: string, value: string): string {
  return writeScalar(text, table, key, value, false);
}

/**
 * Set any scalar at `[table] key`, or at the top level when `table` is undefined. Booleans and numbers are
 * written bare (`maxSteps = 60`), so a value read back by the loader has the type it had in the file.
 *
 * Placement, in order: an uncommented `key` line in the table has its value replaced, the comment after it kept;
 * else the first commented-out `# key = …` line (the generated config template has one per setting) is
 * uncommented; else the key is added. A top-level key goes after the last top-level key line, before the first
 * table header (at the top of the file when there are none). The result must parse and read back exactly
 * `value`, or this throws and the caller writes nothing.
 */
export function setTomlValue(text: string, table: string | undefined, key: string, value: TomlScalar): string {
  return writeScalar(text, table, key, value, true);
}

/**
 * Take `[table] key` out: its whole line, the comment after the value included. Every other line stays as written, and
 * a table left empty keeps its header. A text without the key comes back as it is. Throws like setTomlValue, on a text
 * that can't be read and on a key written in a way that can't be taken out by its line (an inline table, a dotted key).
 */
export function removeTomlKey(text: string, table: string, key: string): string {
  const unreadable = whyUnreadable(text);
  if (unreadable) throw new Error(unreadable);
  const wanted = parse(text) as Record<string, unknown>;
  const scope = tableAt(wanted, table);
  if (!scope || !Object.hasOwn(scope, key)) return text;
  delete scope[key];
  const lines = text.split('\n');
  const region = tableRegion(lines, table);
  const at = region ? findLine(lines, region, (l) => assignment(key).test(l)) : -1;
  if (at >= 0) lines.splice(at, 1);
  const out = lines.join('\n');
  if (!saysTheSame(out, wanted))
    throw new Error(`Couldn't update config.toml safely; take out [${table}] ${key} by hand.`);
  return out;
}

/**
 * Take the header of `[table]` out when nothing is left under it, with the blank lines there. A table with a key or a
 * comment stays as it is, and so does a text where this would change anything else.
 */
export function removeEmptyTable(text: string, table: string): string {
  const lines = text.split('\n');
  const region = tableRegion(lines, table);
  if (!region || lines[region.start - 1].includes('#')) return text;
  if (lines.slice(region.start, region.end).some((line) => line.trim())) return text;
  const wanted = parse(text) as Record<string, unknown>;
  delete wanted[table];
  lines.splice(region.start - 1, region.end - region.start + 1);
  const out = lines.join('\n');
  return saysTheSame(out, wanted) ? out : text;
}

/** Whether `text` parses to exactly `wanted`. */
function saysTheSame(text: string, wanted: Record<string, unknown>): boolean {
  try {
    return isDeepStrictEqual(parse(text), wanted);
  } catch {
    return false;
  }
}

/**
 * setTomlValue with the commented-line rule switchable. setTomlString keeps its older behaviour (a `# key` line is
 * left alone and the key is added) because its callers and tests depend on it.
 */
function writeScalar(
  text: string,
  table: string | undefined,
  key: string,
  value: TomlScalar,
  uncommentTemplate: boolean,
): string {
  const where = table === undefined ? key : `[${table}] ${key}`;
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`Couldn't write ${value} to ${where}: use a finite number.`);
  }
  const unreadable = whyUnreadable(text);
  if (unreadable) throw new Error(unreadable);
  const out = editTomlValue(text, table, key, value, uncommentTemplate);
  if (out === undefined || !readsBack(out, table, key, value)) {
    throw new Error(`Couldn't update config.toml safely; set ${where} by hand.`);
  }
  return out;
}

/**
 * The text-level edit, or undefined when the line can't be edited safely (a quoted value that never closes on
 * its line). Kept separate so setTomlValue can check every outcome, including the ones it builds itself, in
 * one place.
 */
function editTomlValue(
  text: string,
  table: string | undefined,
  key: string,
  value: TomlScalar,
  uncommentTemplate: boolean,
): string | undefined {
  const lines = text.split('\n');
  const line = `${tomlKey(key)} = ${tomlLiteral(value)}`;
  if (table === undefined)
    return editRegion(lines, topLevelRegion(lines), key, value, { top: true, uncommentTemplate });
  const region = tableRegion(lines, table);
  return region
    ? editRegion(lines, region, key, value, { top: false, uncommentTemplate })
    : appendTable(text, table, line);
}

/** How a scalar is written in TOML: strings as JSON (a valid TOML basic string), booleans and numbers bare. */
function tomlLiteral(value: TomlScalar): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/** How a key is written: bare when TOML allows it (`A-Za-z0-9_-`), else a basic string (`"local/ornith:q4"`). */
export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Matches the start of a live `key = …` line, up to the value. A bare key may also be in double quotes (`"code" = …`);
 * both are the same key in TOML.
 */
function assignment(key: string): RegExp {
  const bare = tomlKey(key) === key ? `${escapeRegex(key)}|` : '';
  return new RegExp(`^\\s*(?:${bare}${escapeRegex(JSON.stringify(key))})\\s*=\\s*`);
}

/** The table header name on a `[name]` line, or undefined for any other line (including `[[array]]`). */
export function headerName(line: string): string | undefined {
  return /^\s*\[\s*([^\]\s]+)\s*\]\s*(#.*)?$/.exec(line)?.[1];
}

/** True for any table header, `[name]` or `[[name]]`: the line that ends the region above it. */
export function isHeader(line: string): boolean {
  return headerName(line) !== undefined || /^\s*\[\[/.test(line);
}

/** The lines before the first table header: where top-level keys live. */
function topLevelRegion(lines: string[]): Region {
  const firstHeader = lines.findIndex(isHeader);
  return { start: 0, end: firstHeader < 0 ? lines.length : firstHeader };
}

/** The lines under `[table]`, or undefined when the file has no such header. */
function tableRegion(lines: string[], table: string): Region | undefined {
  const head = lines.findIndex((l) => headerName(l) === table);
  if (head < 0) return undefined;
  const next = lines.findIndex((l, i) => i > head && isHeader(l));
  return { start: head + 1, end: next < 0 ? lines.length : next };
}

/**
 * Edit `key` inside one region: replace a live assignment, else uncomment the first `# key = …` line (when
 * `uncommentTemplate` is set), else insert a new line. `top` says the region is the top level, where a new key goes
 * after the last key line rather than after the last non-blank line.
 */
function editRegion(
  lines: string[],
  region: Region,
  key: string,
  value: TomlScalar,
  options: { top: boolean; uncommentTemplate: boolean },
): string | undefined {
  const written = tomlKey(key);
  const live = assignment(key);
  const commented = new RegExp(`^\\s*#\\s*${escapeRegex(written)}\\s*=\\s*`);
  const liveAt = findLine(lines, region, (l) => live.test(l));
  if (liveAt >= 0) return replaceValue(lines, liveAt, live, value);
  const commentedAt = options.uncommentTemplate ? findLine(lines, region, (l) => commented.test(l)) : -1;
  if (commentedAt >= 0) return uncomment(lines, commentedAt, commented, written, value);
  lines.splice(insertionPoint(lines, region, options.top), 0, `${written} = ${tomlLiteral(value)}`);
  return lines.join('\n');
}

function findLine(lines: string[], region: Region, test: (line: string) => boolean): number {
  for (let i = region.start; i < region.end; i++) {
    if (test(lines[i])) return i;
  }
  return -1;
}

/** Replace only the value of an assignment: the key, its spacing and everything after the value stay as written. */
function replaceValue(lines: string[], at: number, prefix: RegExp, value: TomlScalar): string | undefined {
  const head = prefix.exec(lines[at]) as RegExpExecArray;
  const rest = lines[at].slice(head[0].length);
  const stop = valueEnd(rest);
  if (stop < 0) return undefined;
  lines[at] = head[0] + tomlLiteral(value) + rest.slice(stop);
  return lines.join('\n');
}

/**
 * Turn `# key = old    # note` into `key = new    # note`. The template's commented lines hold one value and an
 * optional trailing comment, so the value is the text up to a comment; the comment is kept with its spacing.
 */
function uncomment(lines: string[], at: number, prefix: RegExp, key: string, value: TomlScalar): string {
  const head = prefix.exec(lines[at]) as RegExpExecArray;
  const rest = lines[at].slice(head[0].length);
  const comment = /(\s+#.*)$/.exec(rest);
  lines[at] = `${key} = ${tomlLiteral(value)}${comment ? comment[1] : ''}`;
  return lines.join('\n');
}

/** Where a new key goes in its region (see editRegion). */
function insertionPoint(lines: string[], region: Region, top: boolean): number {
  if (top) {
    let last = region.start - 1;
    for (let i = region.start; i < region.end; i++) {
      const trimmed = lines[i].trim();
      if (trimmed && !trimmed.startsWith('#')) last = i;
    }
    return last + 1;
  }
  // After the table's last non-blank line.
  let at = region.end;
  while (at > region.start && !lines[at - 1].trim()) at--;
  return at;
}

/** Add `[table]` with `line` at the end of the file, after a blank line when the file has text. */
function appendTable(text: string, table: string, line: string): string {
  const body = text.replace(/\n*$/, '');
  return `${body}${body ? '\n\n' : ''}[${table}]\n${line}\n`;
}

/**
 * Index just past the value at the start of `s` (the text after `key =`), or -1 when a quoted value doesn't close
 * on this line. The comment after the value is found from this index, not from a copy of the line with quoted
 * text blanked out, so a `#` or a quote inside the comment can't move it. A `#` inside a quoted value is part of
 * the value, and a backslash escapes the next character in a basic string (`"a \" b"`).
 */
function valueEnd(s: string): number {
  if (s.startsWith('"')) {
    for (let i = 1; i < s.length; i++) {
      if (s[i] === '\\') i++;
      else if (s[i] === '"') return i + 1;
    }
    return -1;
  }
  if (s.startsWith("'")) {
    const close = s.indexOf("'", 1);
    return close < 0 ? -1 : close + 1;
  }
  // The whitespace before a comment is part of the comment's spacing, so the cut starts at the first space.
  const comment = /\s+#/.exec(s);
  return comment ? comment.index : s.length;
}

/** True when `text` parses and `key` (in `table`, a dotted path such as `thinking.models`, or at the top level) holds exactly `value`. */
function readsBack(text: string, table: string | undefined, key: string, value: TomlScalar): boolean {
  try {
    return tableAt(parse(text) as Record<string, unknown>, table)?.[key] === value;
  } catch {
    return false;
  }
}

/** The table at a dotted path in parsed TOML (the top level when undefined); undefined when nothing, or no table, is there. */
function tableAt(parsed: Record<string, unknown>, table: string | undefined): Record<string, unknown> | undefined {
  let scope: unknown = parsed;
  for (const part of table === undefined ? [] : table.split('.')) {
    if (typeof scope !== 'object' || scope === null) return undefined;
    scope = (scope as Record<string, unknown>)[part];
  }
  return typeof scope === 'object' && scope !== null ? (scope as Record<string, unknown>) : undefined;
}

/**
 * Write `[models] <role> = "<model>"` to the config file. A missing file (and its directory) is created private,
 * like every other file quail writes, and the rewrite is atomic so a crash can't leave a half-written config.
 * When setTomlString throws, nothing is written.
 */
export function saveModelChoice(path: string, role: string, model: string) {
  saveConfigValue(path, 'models', role, model);
}

/**
 * Write any scalar to config.toml at `[table] key` (or the top level when `table` is undefined), with the same
 * privacy and atomicity as saveModelChoice. When setTomlValue throws, nothing is written.
 */
export function saveConfigValue(path: string, table: string | undefined, key: string, value: TomlScalar) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  writePrivateFile(path, setTomlValue(text, table, key, value));
}

/**
 * Take `[table] key` out of config.toml (removeTomlKey), with the same privacy and atomicity as saveConfigValue. A file
 * that isn't there or hasn't got the key is left alone.
 */
export function removeConfigValue(path: string, table: string, key: string): void {
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  const without = removeTomlKey(text, table, key);
  if (without !== text) writePrivateFile(path, without);
}

/**
 * Remember how much `model` thinks: `[thinking.models] "<model>" = "<level>"`. The key is the full model id, which
 * has `/`, `:` or `.` in it, so it is written quoted. Same privacy and atomicity as saveConfigValue.
 */
export function saveThinkLevel(path: string, model: string, level: ThinkLevel) {
  saveConfigValue(path, 'thinking.models', model, level);
}
