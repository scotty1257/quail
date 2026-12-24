import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import type { Config } from '../config';
import { configDir, dataDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { listTree } from '../repo/tree';
import { displayText } from '../util/text';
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

/**
 * Every doc file quail reads for `cwd`: `[apiDocs] paths`, `.quail/apidocs/` in the project and
 * `~/.config/quail/apidocs/`. `cut` names the folders with more files than are looked at.
 */
export function docSources(config: Config, cwd: string): { files: string[]; cut: string[] } {
  const roots = [
    ...(config.apiDocs?.paths ?? []).map((p) => expand(p, cwd)),
    join(cwd, '.quail', 'apidocs'),
    join(configDir(), 'apidocs'),
  ];
  const files: string[] = [];
  const cut: string[] = [];
  for (const r of roots) {
    try {
      const st = statSync(r);
      if (st.isFile()) files.push(r);
      else if (st.isDirectory()) {
        const tree = listTree(r, MAX_DOC_TREE);
        if (tree.cut) cut.push(r);
        for (const f of tree.paths) if (DOC_EXTS.has(extname(f).toLowerCase())) files.push(join(r, f));
      }
    } catch {}
  }
  return { files: [...new Set(files)], cut };
}

/** Doc files above this are skipped: reading one would stall the turn and hold the whole file in memory. */
const MAX_DOC_BYTES = 50 * 1024 * 1024;

/** Why parseFile gives nothing for the doc file at `path`, or undefined when it reads it. */
function unreadDoc(path: string): string | undefined {
  const named = displayText(path);
  try {
    if (statSync(path).size > MAX_DOC_BYTES)
      return `${named} is over ${MAX_DOC_BYTES / 1024 / 1024} MB: split it into smaller files`;
    accessSync(path, constants.R_OK);
  } catch (e) {
    // The folder's list has it, so the file a link leads to is what is missing.
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ELOOP') return `${named} is a link to nothing: fix the link or delete it`;
    return `${named} can't be read: check its permissions`;
  }
}

/** The most folders and files docsLeftOut names. */
const LEFT_OUT_SHOWN = 3;

/**
 * What of the API docs quail didn't read, why, and what to do about it; undefined when it read them all. Without it,
 * an API that is in the docs was reported as unknown (#517). It looks at every doc file, over a second for 60,000, so
 * the answer is kept for `conversation`. The names go in quail's own words, and a project nobody trusted yet can choose
 * them, so each is made one plain line (displayText).
 */
export function docsLeftOut(config: Config, cwd: string, conversation?: string): string | undefined {
  if (conversation === undefined) return lookForUnreadDocs(config, cwd);
  const key = `${conversation}\0${cwd}`;
  if (!leftOutOf.has(key)) leftOutOf.set(key, lookForUnreadDocs(config, cwd));
  return leftOutOf.get(key);
}

/** docsLeftOut's answers, by conversation and folder. */
const leftOutOf = new Map<string, string | undefined>();

function lookForUnreadDocs(config: Config, cwd: string): string | undefined {
  const { files, cut } = docSources(config, cwd);
  const limit = MAX_DOC_TREE.toLocaleString('en-US');
  const why = [
    ...cut.map(
      (folder) =>
        `${displayText(folder)} holds more files than quail looks at (${limit}): point [apiDocs] paths at the folder the docs are in`,
    ),
    ...files.flatMap((file) => unreadDoc(file) ?? []),
  ];
  if (!why.length) return undefined;
  const more = why.length > LEFT_OUT_SHOWN ? ` ${why.length - LEFT_OUT_SHOWN} more were left out too.` : '';
  return `Not all API docs were read. ${why.slice(0, LEFT_OUT_SHOWN).join('. ')}.${more}`;
}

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
