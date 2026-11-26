import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA_DIR } from '../config';

/** Input history shared by every session: one JSON string per line (entries can span lines). */
export const HISTORY_PATH = join(DATA_DIR, 'history.jsonl');
const KEEP = 1000;

export function loadHistory(path = HISTORY_PATH): string[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const v = JSON.parse(line);
      if (typeof v === 'string') out.push(v);
    } catch {}
  }
  // Trim the file now and then so it never grows without bound.
  if (out.length > KEEP * 2) {
    try {
      writeFileSync(path, out.slice(-KEEP).map((v) => JSON.stringify(v)).join('\n') + '\n');
    } catch {}
  }
  return out.slice(-KEEP);
}

export function appendHistory(entry: string, path = HISTORY_PATH) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(entry) + '\n');
  } catch {}
}
