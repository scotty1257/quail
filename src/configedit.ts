import { existsSync, readFileSync } from 'node:fs';
import { writePrivateFile } from './privatefs';

/**
 * Set `key = "value"` in a TOML `[table]`, editing the text so comments and layout survive: an existing
 * (uncommented) key in that table is replaced, otherwise the line is added at the end of the table, and the
 * table is created at the end of the file if it doesn't exist.
 */
export function setTomlString(text: string, table: string, key: string, value: string): string {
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
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  for (let i = start + 1; i < end; i++) {
    if (keyRe.test(lines[i])) {
      const comment = /\s+#.*$/.exec(lines[i].replace(/"(?:[^"\\]|\\.)*"/g, '""'))?.[0] ?? '';
      lines[i] = line + comment;
      return lines.join('\n');
    }
  }
  // After the table's last non-blank line.
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  lines.splice(at, 0, line);
  return lines.join('\n');
}

/**
 * Write `[models] <role> = "<model>"` to the config file. A missing file (and its directory) is created private,
 * like every other file quail writes, and the rewrite is atomic so a crash can't leave a half-written config.
 */
export function saveModelChoice(path: string, role: string, model: string) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  writePrivateFile(path, setTomlString(text, 'models', role, model));
}
