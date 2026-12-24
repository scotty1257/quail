import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import type { DocumentRead, DocumentSaved } from '../web/src/desktop';
import { routePath } from '../web/src/router';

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
 * Markdown file, and only to the window it opened in; closing the window drops its grants.
 */
export class DocumentGrants {
  private readonly byWindow = new Map<number, Set<string>>();

  grant(windowId: number, path: string): void {
    if (!isMarkdownFile(path)) return;
    const paths = this.byWindow.get(windowId) ?? new Set<string>();
    paths.add(path);
    this.byWindow.set(windowId, paths);
  }

  allows(windowId: number, path: string): boolean {
    return isMarkdownFile(path) && this.byWindow.get(windowId)?.has(path) === true;
  }

  /** A window the document was opened in, so opening it again brings that window forward. */
  windowShowing(path: string): number | undefined {
    for (const [id, paths] of this.byWindow) if (paths.has(path)) return id;
    return undefined;
  }

  closed(windowId: number): void {
    this.byWindow.delete(windowId);
  }
}

/**
 * Whether every line ending in `text` is CRLF. Such a file is shown with LF (what a textarea holds anyway, so opening
 * it is not an edit) and saved back as CRLF. A file mixing both is left as it is rather than guessed at.
 */
function usesCrlf(text: string): boolean {
  return text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
}

/**
 * Reads a document as UTF-8, and refuses a file that is not valid UTF-8 (Latin-1, Windows-1252, UTF-16): decoding it
 * would replace every byte it can't read with U+FFFD, and saving would write that over the owner's file, accents in
 * lines they never touched included. A BOM is kept in the text, so a save writes it back.
 */
export function readDocument(path: string): DocumentRead {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return { ok: false, error: `${path} is not a file.` };
    if (stat.size > MAX_DOCUMENT_BYTES)
      return { ok: false, error: `${basename(path)} is too big to open (over ${MAX_DOCUMENT_BYTES >> 20} MB).` };
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
      return { ok: true, text: usesCrlf(text) ? text.replaceAll('\r\n', '\n') : text, mtimeMs: stat.mtimeMs };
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

/**
 * Saves a document. Unless `force`, it refuses when the file's modification time is no longer `mtimeMs` (another app
 * saved it since this window read it), so neither side's changes vanish unseen. The text goes to a temporary file
 * beside the real one (through a symlink, to its target) that is then renamed over it, keeping the old mode, so a
 * crash mid-save leaves the old file whole.
 */
export function saveDocument(path: string, text: string, mtimeMs: number | undefined, force: boolean): DocumentSaved {
  let target = path;
  let mode: number | undefined;
  let crlf = false;
  let copied = false;
  let big = false;
  try {
    target = realpathSync(path);
    const stat = statSync(target);
    // Reading or copying a named pipe waits for a writer, which here would freeze the app.
    if (!stat.isFile()) return { ok: false, error: `${path} is not a file.` };
    mode = stat.mode & 0o7777;
    if (!force && mtimeMs !== undefined && stat.mtimeMs !== mtimeMs)
      return { ok: false, changed: true, error: `${basename(path)} changed on disk since you opened it.` };
    big = stat.size > MAX_DOCUMENT_BYTES;
    crlf = !big && usesCrlf(readFileSync(target, 'utf8'));
  } catch {
    // A file deleted since it was read is written afresh.
  }
  const temp = join(dirname(target), `.${basename(target)}.quail-${process.pid}.tmp`);
  try {
    // Copying the old file first carries its extended attributes (Finder tags and comments) to the new one; if the
    // copy fails the save goes on without them rather than not at all.
    // A file too big to open is not copied: it takes the fresh-temp path below, without its attributes.
    if (mode !== undefined && !big) copied = copyWithAttributes(target, temp);
    // The copy has the original's mode, and a read-only file's copy could not be written to.
    if (copied && mode !== undefined) chmodSync(temp, mode | 0o200);
    const body = crlf ? text.replace(/\r?\n/g, '\r\n') : text;
    writeFileSync(temp, body, mode === undefined || copied ? undefined : { mode });
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, target);
    return { ok: true, mtimeMs: statSync(target).mtimeMs };
  } catch (e) {
    try {
      unlinkSync(temp);
    } catch {}
    return { ok: false, error: `Quail could not save ${path}: ${reason(e)}` };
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

/** What a page sent to save, or undefined when it isn't that shape. */
export function asSaveRequest(
  value: unknown,
): { path: string; text: string; mtimeMs?: number; force: boolean } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { path, text, mtimeMs, force } = value as Record<string, unknown>;
  if (typeof path !== 'string' || typeof text !== 'string') return undefined;
  if (mtimeMs !== undefined && (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs))) return undefined;
  return { path, text, ...(mtimeMs === undefined ? {} : { mtimeMs }), force: force === true };
}

function reason(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return 'it does not exist.';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied.';
  return e instanceof Error ? e.message : String(e);
}
