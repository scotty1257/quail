import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import type { DocumentRead, DocumentSaved } from '../web/src/desktop';
import { routePath } from '../web/src/router';
import { fileText, pageText } from './textform';

/**
 * Markdown documents opened in the app: Quail is the Mac's default app for .md files, so Finder, `open` and Open With
 * hand it a path and it shows the file in a window of its own, to read or edit. A page can't name a file to read:
 * the main process grants each window the documents it opened there (from Finder, File ▸ Open File… or a restored
 * window), and the bridge refuses every other path. Reads and saves run here in the main process, never in the
 * engine, so a document window needs no conversation.
 */

/** The extensions Quail opens as Markdown, matching the document type in the app's Info.plist. */
export const MARKDOWN_EXTENSIONS = ['md', 'markdown', 'mdown', 'mkd'] as const;

/** The largest document Quail opens: a bigger file is almost certainly not prose, and a textarea would crawl. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/** Whether a path is an absolute path to a file with a Markdown extension. */
export function isMarkdownFile(path: string): boolean {
  if (!isAbsolute(path)) return false;
  const ext = extname(path).slice(1).toLowerCase();
  return (MARKDOWN_EXTENSIONS as readonly string[]).includes(ext) && basename(path) !== extname(path);
}

/** The app page that shows a document, as a window loads it. */
export function documentPagePath(path: string): string {
  return routePath({ page: 'document', path });
}

/**
 * Which window may read and save which documents. A path is granted only by the main process, only when it is a
 * Markdown file, and only to the window it opened in; closing the window drops its grants. Beside each path it keeps
 * what the file was on disk when the window last read or saved it, so that one deleted since comes back as it was.
 */
export class DocumentGrants {
  private readonly byWindow = new Map<number, Map<string, OnDisk | undefined>>();

  grant(windowId: number, path: string): void {
    if (!isMarkdownFile(path)) return;
    const paths = this.byWindow.get(windowId) ?? new Map<string, OnDisk | undefined>();
    if (!paths.has(path)) paths.set(path, undefined);
    this.byWindow.set(windowId, paths);
  }

  allows(windowId: number, path: string): boolean {
    return isMarkdownFile(path) && this.byWindow.get(windowId)?.has(path) === true;
  }

  /**
   * The window showing the document, whichever path it was opened by (a symlink, another spelling of a folder), so
   * opening it again brings that window forward: two windows on one file would let their edits drift apart. The other
   * name of a hard-linked file is another document, since a save gives only the name it was opened by the new text.
   */
  windowShowing(path: string): number | undefined {
    const file = realPath(path);
    for (const [id, paths] of this.byWindow)
      for (const granted of paths.keys()) if (granted === path || (file && realPath(granted) === file)) return id;
    return undefined;
  }

  /** Reads a document for a window it is granted to. */
  read(windowId: number, path: string): DocumentRead {
    const read = readDocument(path);
    if (read.ok) this.remember(windowId, path);
    return read;
  }

  /** Saves a document for a window it is granted to. */
  save(windowId: number, o: SaveRequest): DocumentSaved {
    const saved = saveDocument(o.path, o.text, o.mtimeMs, o.overReadOnly, this.byWindow.get(windowId)?.get(o.path));
    if (saved.ok) this.remember(windowId, o.path);
    return saved;
  }

  private remember(windowId: number, path: string): void {
    try {
      const file = realpathSync(path);
      const mode = statSync(file).mode & 0o7777;
      this.byWindow.get(windowId)?.set(path, { text: utf8Text(file), mode, tags: finderTags(file), file });
    } catch {
      // Gone again already: what the file last held still stands.
    }
  }

  closed(windowId: number): void {
    this.byWindow.delete(windowId);
  }
}

/**
 * A file's path with its links followed and its letters in the case they have on disk, which only the system's own
 * realpath gives; undefined when there is no file there.
 */
function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/**
 * Reads a document as UTF-8, and refuses a file that is not valid UTF-8 (Latin-1, Windows-1252, UTF-16): decoding it
 * would replace every byte it can't read with U+FFFD, and saving would write that over the owner's file, accents in
 * lines they never touched included. The page gets the text in the form it can hold, without a byte-order mark
 * (electron/textform.ts); a save writes the file's own form back.
 */
export function readDocument(path: string): DocumentRead {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return { ok: false, error: `${path} is not a file.` };
    if (stat.size > MAX_DOCUMENT_BYTES)
      return { ok: false, error: `${basename(path)} is too big to open (over ${MAX_DOCUMENT_BYTES >> 20} MB).` };
    try {
      return { ok: true, text: pageText(utf8Text(path)), mtimeMs: stat.mtimeMs };
    } catch (e) {
      if (e instanceof TypeError)
        return {
          ok: false,
          error: `${basename(path)} is not UTF-8 text, and saving it here would damage its accented characters. Open it in another editor, or convert it to UTF-8 first.`,
        };
      throw e;
    }
  } catch (e) {
    return { ok: false, error: `Quail could not read ${path}: ${reason(e)}` };
  }
}

/** What a page's text doesn't say of its file, for one that is deleted while the page shows it. */
export interface OnDisk {
  /** The text as it was on disk, with the line endings and the byte-order mark the page's own text has lost. */
  text: string;
  mode: number;
  /** Its Finder tags, as finderTags read them. */
  tags?: string;
  /** Its path with every link followed. */
  file: string;
}

/** The extended attribute Finder keeps a file's tags in. */
const FINDER_TAGS = 'com.apple.metadata:_kMDItemUserTags';

/** A file's Finder tags as hex, or undefined when it has none. It takes about 3 ms. */
function finderTags(path: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    const hex = execFileSync('/usr/bin/xattr', ['-px', FINDER_TAGS, path], { encoding: 'utf8', stdio: 'pipe' });
    return hex.replace(/\s/g, '') || undefined;
  } catch {
    return undefined;
  }
}

/** Gives a file its Finder tags back. One that can't take them is saved without. */
function setFinderTags(path: string, tags: string): void {
  try {
    execFileSync('/usr/bin/xattr', ['-wx', FINDER_TAGS, tags, path], { stdio: 'ignore' });
  } catch {}
}

/** A file's text with its byte-order mark, or a TypeError when it isn't valid UTF-8. */
function utf8Text(path: string): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

/**
 * Saves a document. It refuses, for the page to ask, when the file's modification time is no longer `mtimeMs` (another
 * app saved it since this window read it), so neither side's changes vanish unseen: the refusal names the time on disk
 * now, and saving with that one replaces that version and no later one. A read-only file is asked about too, unless
 * `overReadOnly`, and stays read-only. The text takes the form the file has on disk (electron/textform.ts), or the form
 * it had `before` when it is no longer UTF-8 or is gone; one that is gone gets its permissions and Finder tags back
 * too. The text goes to a temporary file beside the real one (through a symlink, to its target) that is then renamed
 * over it, keeping the old mode, so a crash mid-save leaves the old file whole.
 */
export function saveDocument(
  path: string,
  text: string,
  mtimeMs: number | undefined,
  overReadOnly = false,
  before?: OnDisk,
): DocumentSaved {
  let target = path;
  let mode: number | undefined;
  let body = before ? fileText(text, before.text) : text;
  let copied = false;
  let gone = false;
  let big = false;
  let renaming = false;
  try {
    target = realpathSync(path);
    const stat = statSync(target);
    // Reading or copying a named pipe waits for a writer, which here would freeze the app.
    if (!stat.isFile()) return { ok: false, error: `${path} is not a file.` };
    mode = stat.mode & 0o7777;
    if (mtimeMs !== undefined && stat.mtimeMs !== mtimeMs)
      return {
        ok: false,
        ask: { kind: 'changed', mtimeMs: stat.mtimeMs },
        error: `${basename(path)} changed on disk since you opened it.`,
      };
    const guard = writeGuard(target);
    if (guard === 'locked')
      return {
        ok: false,
        error: `${basename(path)} is locked. In Finder, choose File ▸ Get Info and turn off Locked, then save again.`,
      };
    if (guard === 'readOnly' && !overReadOnly)
      return { ok: false, ask: { kind: 'readOnly', mtimeMs: stat.mtimeMs }, error: `${basename(path)} is read-only.` };
    big = stat.size > MAX_DOCUMENT_BYTES;
    if (!big) body = fileText(text, utf8Text(target));
  } catch (e) {
    if (errorCode(e) === 'ELOOP')
      return { ok: false, error: `Quail could not save ${path}: it is a link that leads back to itself.` };
    // A file deleted since it was read is written afresh, and one that isn't UTF-8 any more has no form to keep.
    if (errorCode(e) === 'ENOENT') {
      gone = true;
      if (before && linkTarget(path) === before.file) target = before.file;
      mode = before?.mode;
    }
  }
  // A name nobody can foresee: a link waiting under it would lead the copy and the new text to another file.
  const temp = join(dirname(target), `.${basename(target)}.quail-${randomBytes(4).toString('hex')}.tmp`);
  try {
    // Copying the old file first carries its extended attributes (Finder tags and comments) to the new one; if the
    // copy fails the save goes on without them rather than not at all.
    // A file too big to open is not copied: it takes the fresh-temp path below, without its attributes.
    if (mode !== undefined && !big && !gone) copied = copyWithAttributes(target, temp);
    // The copy has the original's mode, and a read-only file's copy could not be written to.
    if (copied && mode !== undefined) chmodSync(temp, mode | 0o200);
    writeFileSync(temp, body, mode === undefined || copied ? undefined : { mode: mode | 0o200 });
    if (gone && before?.tags) setFinderTags(temp, before.tags);
    if (mode !== undefined) chmodSync(temp, mode);
    renaming = true;
    renameSync(temp, target);
    return { ok: true, mtimeMs: statSync(target).mtimeMs };
  } catch (e) {
    discard(temp);
    return { ok: false, error: `Quail could not save ${path}: ${saveFailure(e, target, renaming)}` };
  }
}

/**
 * Where a path leads when no file is there. A link whose file was deleted stays, and a save writes the file it names
 * again; but only the one the window opened. A link that appeared since may have been made by a command that can write
 * in this folder and nowhere else, so a save that followed it would write outside for it: the document replaces it.
 */
function linkTarget(path: string): string {
  let here = path;
  let next: string;
  try {
    here = join(realpathSync(dirname(path)), basename(path));
    next = resolve(dirname(here), readlinkSync(here));
  } catch {
    return here;
  }
  return linkTarget(next);
}

/** Deletes a temporary copy, also one that took over an access list which forbids deleting it. */
function discard(temp: string): void {
  try {
    unlinkSync(temp);
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return;
    try {
      execFileSync('/bin/chmod', ['-N', temp], { stdio: 'ignore' });
      unlinkSync(temp);
    } catch {}
  }
}

/** Why a save failed; `renaming` when the new text was written and could not take the old file's place. */
function saveFailure(e: unknown, target: string, renaming: boolean): string {
  const code = errorCode(e);
  if (code === 'ENOENT') return `the folder ${dirname(target)} does not exist.`;
  if (renaming && code === 'EACCES')
    return 'an access list forbids replacing it. Run chmod -N on it in a terminal to remove its list, then save again.';
  return reason(e);
}

/**
 * What keeps a file from being written to: its permissions, which the save can work around because it replaces the
 * file, or Finder's Locked box, which it can't. A locked file's copy is locked too, so a save that went ahead would
 * fail and leave that copy behind.
 */
function writeGuard(path: string): 'readOnly' | 'locked' | undefined {
  try {
    accessSync(path, constants.W_OK);
    return undefined;
  } catch (e) {
    return errorCode(e) === 'EPERM' ? 'locked' : 'readOnly';
  }
}

/** Copies `from` to `to` with its mode, times and extended attributes (`cp -p` on macOS); false when it could not. */
function copyWithAttributes(from: string, to: string): boolean {
  try {
    execFileSync('/bin/cp', ['-p', from, to], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** What a page sends to save a document. */
export interface SaveRequest {
  path: string;
  text: string;
  mtimeMs?: number;
  overReadOnly: boolean;
}

/** What a page sent to save, or undefined when it isn't that shape. */
export function asSaveRequest(value: unknown): SaveRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { path, text, mtimeMs, overReadOnly } = value as Record<string, unknown>;
  if (typeof path !== 'string' || typeof text !== 'string') return undefined;
  if (mtimeMs !== undefined && (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs))) return undefined;
  return { path, text, ...(mtimeMs === undefined ? {} : { mtimeMs }), overReadOnly: overReadOnly === true };
}

function errorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

function reason(e: unknown): string {
  const code = errorCode(e);
  if (code === 'ENOENT') return 'it does not exist.';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied.';
  return e instanceof Error ? e.message : String(e);
}
