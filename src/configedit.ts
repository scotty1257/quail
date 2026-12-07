import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'smol-toml';
import { writePrivateFile } from './privatefs';

/**
 * Set `key = "value"` in a TOML `[table]`, editing the text so comments and layout survive: an existing
 * (uncommented) key in that table is replaced, otherwise the line is added at the end of the table, and the
 * table is created at the end of the file if it doesn't exist.
 *
 * Only plain `[table]` sections and `key = …` lines are edited in place. The result is parsed with the same
 * parser config.ts reads with, and anything else (an inline table, a dotted key, a multi-line string) throws
 * instead of writing a file quail can't load. Callers must write the file only after this returns.
 */
export function setTomlString(text: string, table: string, key: string, value: string): string {
  const out = editTomlString(text, table, key, value);
  if (out === undefined || !readsBack(out, table, key, value)) {
    throw new Error(`Couldn't update config.toml safely; set [${table}] ${key} = "${value}" by hand.`);
  }
  return out;
}

/**
 * The text-level edit, or undefined when the line can't be edited safely (a quoted value that never closes on
 * its line). Kept separate so setTomlString can check every outcome, including the ones it builds itself, in
 * one place.
 */
function editTomlString(text: string, table: string, key: string, value: string): string | undefined {
  const line = `${key} = ${JSON.stringify(value)}`;
  const lines = text.split('\n');
  const header = (l: string) => /^\s*\[\s*([^\]\s]+)\s*\]\s*(#.*)?$/.exec(l)?.[1];
  const start = lines.findIndex((l) => header(l) === table);
  if (start < 0) {
    const body = text.replace(/\n*$/, '');
    return `${body}${body ? '\n\n' : ''}[${table}]\n${line}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (header(lines[i]) !== undefined || /^\s*\[\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  // The key may be bare or in double quotes (`"code" = …`); both are the same key in TOML.
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyPrefix = new RegExp(`^\\s*(?:${escaped}|"${escaped}")\\s*=\\s*`);
  for (let i = start + 1; i < end; i++) {
    const prefix = keyPrefix.exec(lines[i]);
    if (!prefix) continue;
    const rest = lines[i].slice(prefix[0].length);
    const stop = valueEnd(rest);
    if (stop < 0) return undefined;
    // Only the value is replaced: the key, its spacing and everything after the value stay as written.
    lines[i] = prefix[0] + JSON.stringify(value) + rest.slice(stop);
    return lines.join('\n');
  }
  // After the table's last non-blank line.
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  lines.splice(at, 0, line);
  return lines.join('\n');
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
  const comment = /\s#/.exec(s);
  return comment ? comment.index : s.length;
}

/** True when `text` parses and `[table] key` holds exactly `value`, the same check config.ts's loader implies. */
function readsBack(text: string, table: string, key: string, value: string): boolean {
  try {
    const parsed = parse(text);
    return (parsed[table] as Record<string, unknown> | undefined)?.[key] === value;
  } catch {
    return false;
  }
}

/**
 * Write `[models] <role> = "<model>"` to the config file. A missing file (and its directory) is created private,
 * like every other file quail writes, and the rewrite is atomic so a crash can't leave a half-written config.
 * When setTomlString throws, nothing is written.
 */
export function saveModelChoice(path: string, role: string, model: string) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  writePrivateFile(path, setTomlString(text, 'models', role, model));
}
