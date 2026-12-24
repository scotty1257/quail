import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import type { Config } from '../config';
import { configDir, dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { listTree } from '../repo/tree';
import { type ApiEntry, parseJsonDocs, parseMarkdownDocs, parseXmlDocs } from './parse';

const DOC_EXTS = new Set(['.xml', '.json', '.jsonl', '.md']);

function expand(p: string, cwd: string): string {
  const home = p.startsWith('~') ? join(homedir(), p.slice(1)) : p;
  return isAbsolute(home) ? home : resolve(cwd, home);
}

/**
 * The most files and folders looked at under one docs folder. Every turn looks for doc files again, so a path set to a
 * huge folder must not hold it up: docs past this, the deepest ones, are not found.
 */
const MAX_DOC_TREE = 50_000;

/** Every doc file quail reads for `cwd`: `[apiDocs] paths`, `.quail/apidocs/` in the project and `~/.config/quail/apidocs/`. */
export function docSources(config: Config, cwd: string): string[] {
  const roots = [
    ...(config.apiDocs?.paths ?? []).map((p) => expand(p, cwd)),
    join(cwd, '.quail', 'apidocs'),
    join(configDir(), 'apidocs'),
  ];
  const files: string[] = [];
  for (const r of roots) {
    try {
      const st = statSync(r);
      if (st.isFile()) files.push(r);
      else if (st.isDirectory())
        for (const f of listTree(r, MAX_DOC_TREE).paths)
          if (DOC_EXTS.has(extname(f).toLowerCase())) files.push(join(r, f));
    } catch {}
  }
  return [...new Set(files)];
}

/** Doc files above this are skipped: reading one would stall the turn and hold the whole file in memory. */
const MAX_DOC_BYTES = 50 * 1024 * 1024;

/** Bump when a parser changes what it returns for the same file, so the cache doesn't keep serving the old entries. */
const PARSER_VERSION = 2;

/** The entries in one doc file, from the on-disk cache while the file's size and mtime are unchanged. */
export function parseFile(path: string): ApiEntry[] {
  const st = statSync(path);
  if (!st.isFile() || st.size > MAX_DOC_BYTES) return [];
  const cacheDir = join(dataDir(), 'apidocs-cache');
  const cachePath = join(cacheDir, `${createHash('sha1').update(path).digest('hex')}.json`);
  const stamp = `${PARSER_VERSION}:${st.size}:${st.mtimeMs}`;
  try {
    const c = JSON.parse(readFileSync(cachePath, 'utf8')) as { stamp: string; entries: ApiEntry[] };
    if (c.stamp === stamp) return c.entries;
  } catch {}
  const text = readFileSync(path, 'utf8');
  const source = basename(path);
  const ext = extname(path).toLowerCase();
  let entries: ApiEntry[] = [];
  try {
    if (ext === '.xml') entries = /<members>/.test(text) ? parseXmlDocs(text, source) : [];
    else if (ext === '.md') entries = parseMarkdownDocs(text, source);
    else entries = parseJsonDocs(text, source);
  } catch {
    entries = [];
  }
  try {
    writePrivateFile(cachePath, JSON.stringify({ stamp, entries }));
  } catch {}
  return entries;
}
