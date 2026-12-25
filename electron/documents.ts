import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { nameInOneLine } from '../src/util/text';
import type { DocumentRead, DocumentSaved } from '../web/src/desktop';
import { routePath } from '../web/src/router';
import { shellQuote } from './shellenv';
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
  private readonly byWindow = new Map<number, Map<string, Watched | undefined>>();

  grant(windowId: number, path: string): void {
    if (!isMarkdownFile(path)) return;
    const paths = this.byWindow.get(windowId) ?? new Map<string, Watched | undefined>();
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
    const known = this.byWindow.get(windowId)?.get(o.path);
    const before = known && { ...known, mode: lastMode(known) };
    const saved = saveDocument(o.path, o.text, o.mtimeMs, o.overReadOnly, before, o.overFile);
    if (saved.ok) this.remember(windowId, o.path);
    return saved;
  }

  private remember(windowId: number, path: string): void {
    const paths = this.byWindow.get(windowId);
    try {
      const file = realpathSync(path);
      const mode = statSync(file).mode & 0o7777;
      const now = {
        text: utf8Text(file),
        mode,
        tags: finderTags(file),
        file,
        folder: folderOf(path),
        handle: watchHandle(file),
      };
      release(paths?.get(path));
      paths?.set(path, now);
    } catch {
      // Gone again already: what the file last held still stands.
    }
  }

  closed(windowId: number): void {
    for (const known of this.byWindow.get(windowId)?.values() ?? []) release(known);
    this.byWindow.delete(windowId);
  }
}

/** A document's file as a window last knew it, with a handle on it that outlives its deletion (watchHandle). */
interface Watched extends OnDisk {
  handle?: number;
}

/** macOS's O_EVTONLY: a handle that says how a file is, but reads nothing and never keeps a disk from ejecting. */
const EVENTS_ONLY = 0x8000;

/** A handle on a file, by which its permissions can still be asked once it is deleted; undefined without one. */
function watchHandle(file: string): number | undefined {
  try {
    return openSync(file, process.platform === 'darwin' ? EVENTS_ONLY : constants.O_RDONLY);
  } catch {
    return undefined;
  }
}

/** A file's permissions now, or as they were when it went: they may have changed since the window read it. */
function lastMode(known: Watched): number {
  try {
    return known.handle === undefined ? known.mode : fstatSync(known.handle).mode & 0o7777;
  } catch {
    return known.mode;
  }
}

function release(known: Watched | undefined): void {
  if (known?.handle === undefined) return;
  try {
    closeSync(known.handle);
  } catch {}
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
    if (!stat.isFile()) return { ok: false, error: `${nameInOneLine(path)} is not a file.` };
    if (stat.size > MAX_DOCUMENT_BYTES)
      return {
        ok: false,
        error: `${nameInOneLine(basename(path))} is too big to open (over ${MAX_DOCUMENT_BYTES >> 20} MB).`,
      };
    try {
      return { ok: true, text: pageText(utf8Text(path)), mtimeMs: stat.mtimeMs };
    } catch (e) {
      if (e instanceof TypeError)
        return {
          ok: false,
          error: `${nameInOneLine(basename(path))} is not UTF-8 text, and saving it here would damage its accented characters. Open it in another editor, or convert it to UTF-8 first.`,
        };
      throw e;
    }
  } catch (e) {
    return { ok: false, error: `Quail could not read ${nameInOneLine(path)}: ${reason(e)}` };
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
  /** The folder it was opened in, with every link followed: another one than `file`'s when it was opened by a link. */
  folder: string;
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

/**
 * UTF-16 without a byte-order mark, read as UTF-8: Latin letters in it are valid UTF-8, each with a NUL beside it. Seen
 * by its first letter or by a line's end; a NUL anywhere else is a letter of the text.
 */
const UTF_16 = /^.?\0|[\r\n]\0|\0[\r\n]/s;

/** A file's text with its byte-order mark, or a TypeError when it isn't UTF-8. */
function utf8Text(path: string): string {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  if (UTF_16.test(text)) throw new TypeError('UTF-16 text');
  return text;
}

/**
 * Saves a document. It refuses, for the page to ask, when the file's modification time is no longer `mtimeMs` (another
 * app saved it since this window read it), so neither side's changes vanish unseen: the refusal names the time on disk
 * now, and saving with that one replaces that version and no later one. A read-only file is asked about too, unless
 * `overReadOnly`, and stays read-only. The text takes the form the file has on disk (electron/textform.ts), or the form
 * it had `before` when it is no longer UTF-8 or is gone; one that is gone gets its permissions and Finder tags back
 * too. The text goes to a temporary file beside the real one (through a symlink, to its target) that then takes its
 * name, with the old mode, so a crash mid-save leaves the old file whole. Where the file is gone it is written anew,
 * only while nothing else has its name (writeBack), and a file another program put there is asked about.
 *
 * A path that leads to another file than `before` is asked about too, whatever that file's time. After a yes, which
 * names it (`overFile`), the document takes the place of the link, and the other file keeps its text. Where it is a
 * folder on the way that leads elsewhere now, nothing is written.
 */
export function saveDocument(
  path: string,
  text: string,
  mtimeMs: number | undefined,
  overReadOnly = false,
  before?: OnDisk,
  overFile?: string,
): DocumentSaved {
  const changed = (now: number, file?: string): DocumentSaved => ({
    ok: false,
    ask: { kind: 'changed', mtimeMs: now, ...(file === undefined ? {} : { file }) },
    error: `${nameInOneLine(basename(path))} changed on disk since you opened it.`,
  });
  let target = path;
  let mode = before?.mode;
  let body = before ? fileText(text, before.text) : text;
  let gone = false;
  /** The file to copy first, for what it has besides its text. */
  let original: string | undefined;
  try {
    target = realpathSync(path);
    const stat = statSync(target);
    // Reading or copying a named pipe waits for a writer, which here would freeze the app.
    if (!stat.isFile()) return { ok: false, error: `${nameInOneLine(path)} is not a file.` };
    const other = before && target !== before.file ? target : undefined;
    if (other !== overFile || (mtimeMs !== undefined && stat.mtimeMs !== mtimeMs)) return changed(stat.mtimeMs, other);
    if (other) {
      if (before && folderOf(path) !== before.folder) return folderMoved(path);
      target = join(folderOf(path), basename(path));
    } else {
      const guard = writeGuard(target);
      if (guard === 'locked')
        return {
          ok: false,
          error: `${nameInOneLine(basename(path))} is locked. In Finder, choose File ▸ Get Info and turn off Locked, then save again.`,
        };
      if (guard === 'readOnly' && !overReadOnly)
        return {
          ok: false,
          ask: { kind: 'readOnly', mtimeMs: stat.mtimeMs },
          error: `${nameInOneLine(basename(path))} is read-only.`,
        };
      mode = stat.mode & 0o7777;
      // A file too big to open is not copied: it is written afresh, without its attributes.
      if (stat.size <= MAX_DOCUMENT_BYTES) {
        original = target;
        body = fileText(text, utf8Text(target));
      }
    }
  } catch (e) {
    if (errorCode(e) === 'ELOOP')
      return {
        ok: false,
        error: `Quail could not save ${nameInOneLine(path)}: it is a link that leads back to itself.`,
      };
    // A file deleted since it was read is written afresh, and one that isn't UTF-8 any more has no form to keep.
    if (errorCode(e) === 'ENOENT') {
      gone = true;
      if (before && linkTarget(path) === before.file) target = before.file;
      else if (before && existsSync(dirname(path)) && folderOf(path) !== before.folder) return folderMoved(path);
    }
  }
  if (gone) return writeBack(path, target, { body, mode, tags: before?.tags }, changed);
  // A name nobody can foresee: a link waiting under it would lead the copy and the new text to another file.
  const temp = join(dirname(target), `.${basename(target)}.quail-${randomBytes(4).toString('hex')}.tmp`);
  let written = false;
  try {
    // Copying the old file first carries its extended attributes (Finder tags and comments) to the new one; if the
    // copy fails the save goes on without them rather than not at all.
    const copied = original !== undefined && copyWithAttributes(original, temp);
    // The copy has the original's mode, and a read-only file's copy could not be written to.
    if (copied && mode !== undefined) chmodSync(temp, mode | 0o200);
    writeFileSync(temp, body, mode === undefined || copied ? undefined : { mode: mode | 0o200 });
    if (!original && before?.tags) setFinderTags(temp, before.tags);
    if (mode !== undefined) chmodSync(temp, mode);
    written = true;
    renameSync(temp, target);
    return { ok: true, mtimeMs: statSync(target).mtimeMs };
  } catch (e) {
    const forbiddenBy = discard(temp);
    return {
      ok: false,
      error: `Quail could not save ${nameInOneLine(path)}: ${saveFailure(e, target, written, forbiddenBy)}`,
    };
  }
}

/**
 * Writes a document that was deleted, under its own name and only while nothing else has it: when another program has
 * made a file of that name since, the page is to ask (`changed`). There is no old file to keep whole, so it needs no
 * hidden copy, whose removal a folder's access list can forbid. A link that leads nowhere is no such file (linkTarget).
 */
function writeBack(
  path: string,
  target: string,
  o: { body: string; mode?: number; tags?: string },
  changed: (now: number) => DocumentSaved,
): DocumentSaved {
  const failed = (e: unknown): DocumentSaved => ({
    ok: false,
    error: `Quail could not save ${nameInOneLine(path)}: ${saveFailure(e, target, false)}`,
  });
  let file: number;
  try {
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(target);
    file = openSync(target, 'wx', o.mode === undefined ? 0o666 : o.mode | 0o200);
  } catch (e) {
    // Asked of the name itself: a link that was made there only now may lead to no file, which has no time.
    const taken = errorCode(e) === 'EEXIST' ? lstatSync(target, { throwIfNoEntry: false }) : undefined;
    return taken ? changed(taken.mtimeMs) : failed(e);
  }
  try {
    writeFileSync(file, o.body);
    if (o.tags) setFinderTags(target, o.tags);
    if (o.mode !== undefined) fchmodSync(file, o.mode);
    return { ok: true, mtimeMs: fstatSync(file).mtimeMs };
  } catch (e) {
    discard(target);
    return failed(e);
  } finally {
    closeSync(file);
  }
}

/** The folder a path names, with every link followed. */
const folderOf = (path: string): string => realpathSync(dirname(path));

/**
 * The refusal when a folder on the way to the document has become a link, or another folder, since it was opened. The
 * document's place is gone, and the one the path names now is not the owner's choice: a command that may write in the
 * project and nowhere else can make such a link, and a save that followed it would write outside for it.
 */
const folderMoved = (path: string): DocumentSaved => ({
  ok: false,
  error: `Quail could not save ${nameInOneLine(path)}: its folder leads to another place than when you opened it. Copy your text, or put the folder back and save again.`,
});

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

/**
 * Deletes a temporary copy, also where an access list forbids it, and says whose list that was: the file's, which the
 * copy took over, or its folder's, which a right given on the copy itself outweighs.
 */
function discard(temp: string): 'file' | 'folder' | undefined {
  const deleted = (change?: string[]) => {
    try {
      if (change) execFileSync('/bin/chmod', [...change, temp], { stdio: 'ignore' });
      unlinkSync(temp);
      return true;
    } catch (e) {
      return errorCode(e) === 'ENOENT';
    }
  };
  if (deleted()) return undefined;
  if (deleted(['-N'])) return 'file';
  deleted(['+a', 'everyone allow delete']);
  return 'folder';
}

/** How to remove the access list of `folder`: with its name to copy, unless it holds what would show as an escape. */
export function removeListAdvice(folder: string): string {
  const named = nameInOneLine(folder) === folder ? shellQuote(folder) : 'on that folder';
  return `Run chmod -N ${named} in a terminal to remove that list`;
}

/**
 * Why a save failed; `written` when the new text was, and could not take the old file's place, which the access
 * list of the file or of its folder forbids (`forbiddenBy`, from discard).
 */
function saveFailure(e: unknown, target: string, written: boolean, forbiddenBy?: 'file' | 'folder'): string {
  const code = errorCode(e);
  if (code === 'ENOENT') return `the folder ${nameInOneLine(dirname(target))} does not exist.`;
  if (written && code === 'EACCES')
    return forbiddenBy === 'folder'
      ? `an access list on its folder forbids replacing it. ${removeListAdvice(dirname(target))}, then save again.`
      : 'an access list forbids replacing it. Run chmod -N on it in a terminal to remove its list, then save again.';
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
  overFile?: string;
}

/** What a page sent to save, or undefined when it isn't that shape. */
export function asSaveRequest(value: unknown): SaveRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { path, text, mtimeMs, overReadOnly, overFile } = value as Record<string, unknown>;
  if (typeof path !== 'string' || typeof text !== 'string') return undefined;
  if (mtimeMs !== undefined && (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs))) return undefined;
  if (overFile !== undefined && typeof overFile !== 'string') return undefined;
  return {
    path,
    text,
    ...(mtimeMs === undefined ? {} : { mtimeMs }),
    overReadOnly: overReadOnly === true,
    ...(overFile === undefined ? {} : { overFile }),
  };
}

function errorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

function reason(e: unknown): string {
  const code = errorCode(e);
  if (code === 'ENOENT') return 'it does not exist.';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied.';
  return nameInOneLine(e instanceof Error ? e.message : String(e));
}
