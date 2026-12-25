import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { access, chmod, link, mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import chalk from 'chalk';
import { structuredPatch } from 'diff';
import { z } from 'zod';
import { type Conflict, type FileSide, readSide, sameSide } from '../git/fileside';
import { diffLineKind } from '../interaction/changepreview';
import { realTarget, resolvePath } from '../pathutil';
import { countOf } from '../util/count';
import { textEncoding } from '../util/filetext';
import { type LineEnd, lineEnd } from '../util/lineend';
import { readPlainFile, SpecialFileError, specialFileNote } from '../util/plainfile';
import { headText, nameInOneLine } from '../util/text';
import { breaksBlocks } from './blocks';
import { READ_LIMIT, READ_MAX_CHARS, rel, splitLineSuffix, writeAskReason } from './fs';
import { notFoundHint } from './nearfiles';
import { newInPlace } from './places';
import { type Stub, stubsIn } from './pystub';
import { type AskedAbout, defineTool, type ToolContext, type ToolResult, traitsFor } from './registry';
import { readTaintReason } from './sensitive';

// ── reading and writing files ───────────────────────────────────────────────

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A file as the edit tools see it: its text (without a BOM, which goes back on write) and the exact bytes. */
type Loaded =
  | { state: 'missing' }
  | { state: 'text'; text: string; bom: boolean; bytes: Buffer }
  | { state: 'unusable'; error: string; summary: string };

/**
 * Read `abs` for editing. Binary and non-UTF-8 files come back unusable: decoding them as UTF-8 and writing the text
 * back would replace every byte it can't decode (a Latin-1 "é", say) with U+FFFD and corrupt the file.
 */
async function load(abs: string, path: string): Promise<Loaded> {
  try {
    return decoded(await readPlainFile(abs), path);
  } catch (e) {
    if (e instanceof SpecialFileError)
      return { state: 'unusable', error: specialFileNote(path, e.kind), summary: 'not a regular file' };
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return { state: 'missing' };
    if (err.code === 'EISDIR')
      return { state: 'unusable', error: `${path} is a directory.`, summary: 'is a directory' };
    return { state: 'unusable', error: `Couldn't read ${path}: ${err.message}`, summary: 'unreadable' };
  }
}

/** The bytes of a file as the edit tools see them (see load). */
function decoded(bytes: Buffer, path: string): Loaded {
  if (textEncoding(bytes) !== 'utf-8')
    return {
      state: 'unusable',
      error: `${path} is UTF-16 text, and changing it here would corrupt it. Leave it alone, or ask the user to convert it to UTF-8.`,
      summary: 'not UTF-8',
    };
  if (bytes.includes(0))
    return {
      state: 'unusable',
      error: `${path} contains NUL bytes, so it looks like a binary file, and changing it as text would corrupt it. Leave it alone, or ask the user.`,
      summary: 'binary file',
    };
  const bom = bytes.subarray(0, 3).equals(BOM);
  try {
    return { state: 'text', text: utf8.decode(bom ? bytes.subarray(3) : bytes), bom, bytes };
  } catch {
    return {
      state: 'unusable',
      error: `${path} isn't valid UTF-8 (it may be Latin-1 or another encoding), and changing it as text would corrupt it. Leave it alone, or ask the user to convert it to UTF-8.`,
      summary: 'not UTF-8',
    };
  }
}

/**
 * The bytes for `text`, with the BOM the file had put back. Always added, never checked against the text: the decoder
 * keeps a second BOM as part of the text (ignoreBOM), so a file that starts with two gets both back.
 */
const encode = (text: string, bom: boolean) => {
  const body = Buffer.from(text, 'utf8');
  return bom ? Buffer.concat([BOM, body]) : body;
};

/** `text` with each line end (a \n, or a \r\n already there) written as `eol`, so a CRLF is never doubled. */
const asLineEnds = (text: string, eol: LineEnd) => text.replace(/\r?\n/g, eol);

/** The path the edit tools read and write: the symlink-free one that writeAskReason checked. */
export const targetPath = (cwd: string, path: string) => {
  const abs = resolvePath(cwd, path);
  return realTarget(abs) ?? abs;
};

/** The errors that mean the folder or file can't be written to, as opposed to a full disk or a vanished folder. */
const DENIED = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * Fails when `dir` is no longer the real folder it was: a folder on the way was swapped for a symlink (or moved) after
 * the caller resolved the path. Every caller passes a real path (targetPath, an undo entry's path), so a difference
 * means the write would land somewhere nobody checked. A folder that can't be resolved fails too.
 */
function checkStillReal(dir: string): void {
  let real: string | undefined;
  try {
    real = realpathSync.native(dir);
  } catch {
    real = undefined;
  }
  if (real !== dir)
    throw new Error(`${dir} moved while quail was writing (a symlink in its place?), so nothing was written`);
}

/** The file is no longer the one that was read or compared: someone saved it in the instant before it was replaced. */
export class SavedMeanwhile extends Error {}

/** A `lastLook` that reads `abs` once more, and stops the write when what is there is no longer `known`. */
const stillThere = (abs: string, known: FileSide) => async () => {
  if (sameSide(await readSide(abs, Number.POSITIVE_INFINITY), known)) return;
  throw new SavedMeanwhile(`${nameInOneLine(basename(abs))} changed outside quail just now, so quail left it alone`);
};

/** The file a question about changing `path` is about to be asked for, for its preview and for the call once allowed. */
export async function fileAskedAbout(cwd: string, path: string): Promise<AskedAbout> {
  const abs = targetPath(cwd, path);
  // One that can't be read has no diff to show: whatever can be read there later is something else.
  const side = await readSide(abs, Number.POSITIVE_INFINITY).catch((): FileSide => ({ kind: 'other' }));
  return { named: resolvePath(cwd, path), abs, side };
}

/**
 * What was at `path`, now the real path `abs`, when the owner was asked. Undefined when nobody was, or about another
 * path (they changed it). A path that leads to another file by now (a link that was replaced) has nothing in common
 * with the one they were shown, so it is `other`, which no file is the same as.
 */
function sideAsked(ctx: ToolContext, path: string, abs: string): FileSide | undefined {
  const asked = ctx.askedAbout;
  if (asked?.abs === abs) return asked.side;
  return asked?.named === resolvePath(ctx.cwd, path) ? { kind: 'other' } : undefined;
}

/** The file a preview is made from: the one the call is held to afterwards, when there is one. */
async function loadShown(ctx: ToolContext, abs: string, path: string): Promise<Loaded> {
  const asked = sideAsked(ctx, path, abs);
  if (asked?.kind === 'missing') return { state: 'missing' };
  return asked?.kind === 'file' ? decoded(asked.bytes, path) : load(abs, path);
}

/** The answer to a call whose file isn't the one the owner was asked about: nothing is written, and both hear why. */
async function changedWhileAsked(abs: string, path: string): Promise<ToolResult> {
  const gone = (await readSide(abs, 0).catch(() => undefined))?.kind === 'missing';
  return {
    output: gone
      ? `${path} is gone: it was deleted while the user was asked about this call, so nothing was written. Don't create it again unless they want it.`
      : `${path} changed while the user was asked about this call, so nothing was written: they allowed a change to the file as it was. Read it again, then change what is there now.`,
    isError: true,
    summary: gone ? 'deleted while you were asked' : 'changed while you were asked',
    ownerNotice: gone
      ? `Nothing was written: ${nameInOneLine(path)} was deleted while quail was asking you. The model was told so.`
      : `Nothing was written: ${nameInOneLine(path)} changed while quail was asking you. The model was told to read it again.`,
  };
}

/** What writeAtomic did. `otherNames`: how many more hard links the file had, which still have its old content. */
type Written = { exists: true } | { exists: false; otherNames: number };

/** How writeAtomic replaces a file: `exclusive`, or after a `lastLook` at the file there, which throws to stop it. */
interface WriteRules {
  exclusive?: boolean;
  lastLook?: () => Promise<void>;
}

/**
 * Replace `abs` with `data` so that a crash leaves either the old file or the new one, never a truncated one: write a
 * temp file in the same folder, flush it, and rename it over. Keeps the file's permissions, and on a Mac its extended
 * attributes (openCopy). When the folder won't take a new file but the file itself is writable (a sealed folder, a
 * file the user may edit in a folder they don't own), it writes the file in place instead, as an editor would.
 *
 * `abs` must be a real path. Its folder is checked to still be that real folder after it is made and again just
 * before the file goes in, so a symlink swapped in after the caller's check can't send the write elsewhere. With
 * `exclusive` the file must not exist: the temp file is hard-linked into place, which fails rather than replace a
 * file that appeared meanwhile, and `exists` comes back with nothing written. `lastLook` runs once the new content is
 * ready, just before it goes in.
 *
 * A file with more hard links leaves them behind with the old content, and says so in the result. Writing to all of
 * them in place would reach files nobody checked: a package manager's store, a backup, a name outside the project.
 */
async function writeAtomic(abs: string, data: Buffer, { exclusive, lastLook }: WriteRules = {}): Promise<Written> {
  const dir = dirname(abs);
  await mkdir(dir, { recursive: true });
  checkStillReal(dir);
  const now = exclusive ? undefined : await stat(abs).catch(() => undefined);
  const mode = now?.mode;
  // Renaming over a read-only file would succeed where writing to it fails: keep read-only meaning read-only.
  if (mode !== undefined) await access(abs, constants.W_OK);
  const tmp = join(dir, `.${basename(abs)}.${randomBytes(4).toString('hex')}.quail-tmp`);
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    const copy = now?.isFile() ? await openCopy(abs, tmp, now.mode) : undefined;
    fh = copy ?? (await open(tmp, 'wx', mode === undefined ? 0o666 : mode & 0o777));
  } catch (e) {
    if (mode === undefined || !DENIED.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
    checkStillReal(dir);
    await lastLook?.();
    await writeInPlace(abs, data);
    return { exists: false, otherNames: 0 };
  }
  try {
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (mode !== undefined) await chmod(tmp, mode & 0o777); // open's mode is filtered by the umask
    if (!exclusive) {
      await lastLook?.();
      checkStillReal(dir);
      await rename(tmp, abs);
      return { exists: false, otherNames: (now?.nlink ?? 1) - 1 };
    }
    try {
      checkStillReal(dir);
      await link(tmp, abs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { exists: true };
      throw e;
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return { exists: false, otherNames: 0 };
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

const run = promisify(execFile);

/** How long openCopy waits for a copy, which takes milliseconds: never forever, whatever is at the path by then. */
const COPY_TIMEOUT_MS = 10_000;

/**
 * `tmp` made as an emptied copy of the file at `abs` and opened for writing, so the file that replaces it keeps the
 * extended attributes a Mac stores with a file: its Finder tags and comments (#376, #297). Node's own copy drops
 * them; `cp -p` keeps them, and -c clones rather than copies the content. Undefined where there are none to keep, or
 * when the copy failed: an edit without the tags is better than no edit.
 */
async function openCopy(abs: string, tmp: string, mode: number) {
  if (process.platform !== 'darwin') return;
  try {
    await run('/bin/cp', ['-cp', abs, tmp], { timeout: COPY_TIMEOUT_MS });
    await chmod(tmp, (mode & 0o777) | 0o200); // a file writable only by its group is copied as one we can't write to
    return await open(tmp, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
  } catch {
    await unlink(tmp).catch(() => {});
  }
}

/** The in-place write failed and so did putting the old bytes back: the file on disk may be cut short. */
class DamagedFile extends Error {}

/**
 * Rewrite `abs` in place (the same inode, so its mode and owner stay). This can't be atomic, so when it fails partway
 * it puts the old bytes back, keeping the promise that a failed write leaves the old file; if that fails too, it
 * throws DamagedFile.
 */
async function writeInPlace(abs: string, data: Buffer): Promise<void> {
  const old = await readPlainFile(abs);
  try {
    await writeFile(abs, data);
  } catch (e) {
    try {
      await writeFile(abs, old);
    } catch {
      throw new DamagedFile((e as Error).message);
    }
    throw e;
  }
}

/** A failed write as a tool result the model can act on, rather than an exception that ends the turn. */
function writeFailure(path: string, e: unknown) {
  const err = e as NodeJS.ErrnoException;
  if (e instanceof SavedMeanwhile)
    return {
      output: `${path} changed outside quail just now, so quail left it alone: writing it would overwrite that change. Read it again, then change what is there now.`,
      isError: true,
      summary: 'changed outside quail',
    };
  if (e instanceof DamagedFile)
    return {
      output: `${path} may be damaged: writing it failed partway (${err.message}) and putting the old content back failed too. Don't edit it again; tell the user to check it (git diff ${path}).`,
      isError: true,
      summary: 'file may be damaged',
    };
  if (DENIED.has(err.code ?? ''))
    return {
      output: `${path} is read-only (or its folder is), so quail left it unchanged. Don't retry; tell the user, who can make it writable (chmod u+w ${path}) if it should change.`,
      isError: true,
      summary: 'read-only',
    };
  return { output: `Couldn't write ${path}: ${err.message}`, isError: true, summary: 'write failed' };
}

// ── undo stack ──────────────────────────────────────────────────────────────

/** One change quail made: the bytes before it (null when it created the file) and the bytes it wrote. */
export interface UndoEntry {
  /** The conversation that made it (ToolContext.conversation): only /undo typed there reverts it. */
  conversation: string;
  path: string;
  before: Buffer | null;
  after: Buffer;
  /** Counts up with every change quail makes, so one that goes back on the stack goes in its old place. */
  order: number;
}

/**
 * Each conversation's changes, newest last. One process runs many conversations (quail web, the desktop app), and
 * /clear and /resume change which one the terminal is in, so a single list would let /undo revert another one's
 * file, perhaps in another project (#223).
 */
const undoStacks = new Map<string, UndoEntry[]>();

function undoStack(conversation: string): UndoEntry[] {
  const stack = undoStacks.get(conversation) ?? [];
  undoStacks.set(conversation, stack);
  return stack;
}

/**
 * Hand a conversation's /undo stack and its record of what quail wrote to another key. For /clear in a client, where
 * the session keeps its id and the cleared conversation is saved under a new one: the key follows the conversation,
 * so the live id starts with nothing to undo, and the cleared conversation, resumed, still has its edits to undo.
 * Keyed by the id on both sides, a conversation reopened from its saved row finds exactly its own.
 */
export function renameConversation(from: string, to: string): void {
  const stack = undoStacks.get(from);
  undoStacks.delete(from);
  if (stack)
    undoStacks.set(
      to,
      stack.map((entry) => ({ ...entry, conversation: to })),
    );
  const prefix = `${from}\0`;
  for (const [key, made] of [...madeEdits]) {
    if (!key.startsWith(prefix)) continue;
    madeEdits.delete(key);
    madeEdits.set(`${to}\0${key.slice(prefix.length)}`, made);
  }
}

/** Changes quail has made so far, in every conversation. */
let changesMade = 0;

/**
 * Keep `change` for a later /undo in its conversation: a new one, or one that could not be undone yet. A turn may have
 * made changes since the latter was taken off; they are newer, so they stay above it and are undone first.
 */
function remember(change: UndoEntry): void {
  const stack = undoStack(change.conversation);
  const newer = stack.findIndex((entry) => entry.order > change.order);
  stack.splice(newer === -1 ? stack.length : newer, 0, change);
}

/** An edit_file change that was made: its strings, and new_string as it went in the file (Match.written). */
type MadeEdit = { old_string: string; new_string: string; written: string };

/**
 * The changes quail has made in each file, per conversation. A miss answers "already applied" only for a text that is
 * in here, because the same line elsewhere in the file (DEBUG = True in another class) says nothing about this edit
 * having been made (#249).
 */
const madeEdits = new Map<string, MadeEdit[]>();

/** How many files' records are kept, and how many changes per file: the oldest go first. */
const MADE_FILES = 200;
const MADE_PER_FILE = 50;

const madeKey = (conversation: string | undefined, abs: string) => `${conversation ?? ''}\0${abs}`;
const isSameChange = (a: Change, b: Change) => a.old_string === b.old_string && a.new_string === b.new_string;

function noteMade(conversation: string | undefined, abs: string, edits: MadeEdit[]): void {
  const key = madeKey(conversation, abs);
  const before = (madeEdits.get(key) ?? []).filter((m) => !edits.some((e) => isSameChange(e, m)));
  madeEdits.delete(key); // re-inserted last, so Map order is least recently used first
  madeEdits.set(key, [...before, ...edits].slice(-MADE_PER_FILE));
  if (madeEdits.size > MADE_FILES) madeEdits.delete(madeEdits.keys().next().value as string);
}

/** What quail has made in one file during a conversation. */
const madeIn = (conversation: string | undefined, abs: string): MadeEdit[] =>
  madeEdits.get(madeKey(conversation, abs)) ?? [];

/** Whether one of the changes in `made` wrote `newStr`, whitespace aside. */
function wasWritten(made: MadeEdit[], newStr: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
  return made.some((m) => squash(m.new_string) === squash(newStr));
}

/**
 * The last change can't be undone cleanly because the file changed after quail wrote it: what is there now, what
 * undoing would write, and the change itself, which undoOverwrite needs when the user chooses to overwrite.
 */
export interface UndoConflict extends Conflict {
  readonly change: UndoEntry;
}

export type UndoResult =
  | { ok: true; path: string }
  | { ok: false; path: string; reason: string; conflict?: UndoConflict };

const sideOf = (bytes: Buffer | null): FileSide => (bytes === null ? { kind: 'missing' } : { kind: 'file', bytes });

/**
 * Revert the last change this conversation (its subagents included) made to a file. When the file has changed since
 * (saved from the user's editor, restored by /rewind, deleted, or replaced by a link), undoing would throw those
 * changes away, so it writes nothing and returns the conflict for the user to look at; only undoOverwrite writes over
 * it. A directory in the file's place is refused outright. The refused change is dropped, so the next /undo goes on to
 * the one before it.
 */
export async function undoLast(conversation: string): Promise<UndoResult | undefined> {
  const stack = undoStack(conversation);
  const last = stack.pop();
  if (!last) return;
  let now: FileSide;
  try {
    now = await readSide(last.path, Number.POSITIVE_INFINITY); // the stack holds both versions in memory anyway
  } catch (e) {
    remember(last);
    return {
      ok: false,
      path: last.path,
      reason: `quail couldn't read it (${(e as Error).message}), so it left it alone. /undo tries again once it's readable.`,
    };
  }
  const restored = sideOf(last.before);
  if (sameSide(now, restored)) return { ok: true, path: last.path }; // already undone
  // Saved since quail compared it: look again, and ask.
  if (sameSide(now, { kind: 'file', bytes: last.after })) return (await writeBack(last, now)) ?? undoLast(conversation);
  const did = last.before === null ? 'created' : 'edited';
  const more = stack.length ? ' /undo again reverts the change before it.' : '';
  if (now.kind === 'directory' || now.kind === 'other')
    return {
      ok: false,
      path: last.path,
      reason: `it's ${now.kind === 'directory' ? 'a directory' : 'no longer a regular file'} now, so quail left it alone.${more}`,
    };
  return {
    ok: false,
    path: last.path,
    reason:
      now.kind === 'missing'
        ? `it was deleted after quail ${did} it, so nothing was restored.${more}`
        : `it changed after quail ${did} it (saved from your editor?), and undoing would throw those changes away. It was left as it is.${more}`,
    conflict: { path: last.path, now, restored, change: last },
  };
}

/**
 * Undo a change over the later edits undoLast found, once the user has seen them and chosen to overwrite. Fails
 * closed: when the file changed again while the dialog was open, it writes nothing and puts the change back, so the
 * next /undo shows what is there now.
 */
export async function undoOverwrite(c: UndoConflict): Promise<UndoResult> {
  const last = c.change;
  const now = await readSide(last.path, Number.POSITIVE_INFINITY).catch(() => undefined);
  if (now && sameSide(now, c.now) && now.kind !== 'directory' && now.kind !== 'other') {
    const done = await writeBack(last, now);
    if (done) return done;
  } else remember(last);
  return {
    ok: false,
    path: last.path,
    reason: 'it changed again while you were deciding, so quail left it alone. /undo shows what is there now.',
  };
}

/** Put back a change undoLast took off the stack and nobody undid, so /undo asks about it again. */
export function keepForUndo(c: UndoConflict): void {
  remember(c.change);
}

/**
 * Put back the bytes from before `last`, or delete the file quail created; a failed write keeps it to try again.
 * `now` is what was compared a moment ago. The file is read once more right before it goes: when it has been saved
 * since, nothing is written, the change is kept and undefined comes back, for the caller to look at it again.
 */
async function writeBack(last: UndoEntry, now: FileSide): Promise<UndoResult | undefined> {
  const lastLook = stillThere(last.path, now);
  try {
    if (last.before === null) {
      await lastLook();
      // Already gone is fine; a folder that won't let the file go is a failure, not "reverted".
      await unlink(last.path).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
      });
    } else await writeAtomic(last.path, last.before, { lastLook });
  } catch (e) {
    remember(last); // nothing changed (or the user should look first), so /undo can try again
    if (e instanceof SavedMeanwhile) return undefined;
    const damaged = e instanceof DamagedFile ? ' The file may be damaged: check it before editing it again.' : '';
    const what = last.before === null ? 'delete the file it created' : 'write it back';
    return {
      ok: false,
      path: last.path,
      reason: `quail couldn't ${what} (${(e as Error).message}).${damaged} /undo tries again once the file or its folder is writable.`,
    };
  }
  return { ok: true, path: last.path };
}

/**
 * Write the change and remember it for /undo, unless the file is no longer the `before` it was made from: the user may
 * have saved it since the tool read it. A failed write comes back as a tool result naming `path`; a good one as
 * a note to put after the tool's answer, empty unless the file had other hard links, and ToolResult.wrote.
 */
async function commit(ctx: ToolContext, abs: string, path: string, before: Buffer | null, after: Buffer) {
  let written: Written;
  try {
    written = await writeAtomic(abs, after, { lastLook: stillThere(abs, sideOf(before)) });
  } catch (e) {
    return { failed: writeFailure(path, e) };
  }
  remember({ conversation: ctx.conversation ?? '', path: abs, before, after, order: ++changesMade });
  return {
    note: written.exists ? '' : hardLinkNote(path, written.otherNames),
    wrote: { path: abs, was: before ? contentHash(before) : '', is: contentHash(after) },
  };
}

const contentHash = (bytes: Buffer) => createHash('sha1').update(bytes).digest('hex');

/** What the model should know when the file it changed had more hard links (writeAtomic). */
function hardLinkNote(path: string, otherNames: number): string {
  if (otherNames === 0) return '';
  const links = otherNames === 1 ? '(a hard link), which still has' : '(hard links), which still have';
  return `\n${path} had ${countOf(otherNames, 'other name')} ${links} the old content. Tell the user, in case that should change too.`;
}

/**
 * Writes bytes the owner chose to write (a kept mockup) and records the change for /undo in `conversation`, as
 * write_file's commit does. `abs` must already be the checked real target (realTarget after writeAskReason); the
 * write fails if a folder on the way stops being that real folder (writeAtomic). The file there now is read without
 * following a symlink and without waiting on a fifo, and must be a regular file. An existing file is only replaced
 * when it is still the one the owner agreed to replace: `replaces` is the hash that came back with `exists` when they
 * were asked. Without it nothing is written over a file, even one that appears after this looked.
 * Throws when the file can't be read or written, or was saved again meanwhile, with nothing recorded.
 */
export async function writeOwnerFile(
  conversation: string,
  abs: string,
  data: Buffer,
  { replaces }: { replaces?: string } = {},
): Promise<{ created: boolean } | { exists: string | undefined }> {
  const before = await readRegularFile(abs);
  if (before !== null && replaces === undefined) return { exists: contentHash(before) };
  if (before?.equals(data)) return { created: false }; // nothing to write, and nothing for /undo to put back
  if (replaces !== undefined && (before === null || contentHash(before) !== replaces))
    throw new SavedMeanwhile(
      `${nameInOneLine(basename(abs))} was ${before ? 'changed' : 'deleted'} after quail asked about it, so nothing was saved`,
    );
  const lastLook = stillThere(abs, sideOf(before));
  if ((await writeAtomic(abs, data, { exclusive: before === null, lastLook })).exists) return { exists: undefined };
  remember({ conversation, path: abs, before, after: data, order: ++changesMade });
  return { created: before === null };
}

/**
 * The bytes of the regular file at `abs`, or null when there is none. Opened without following a symlink and without
 * blocking, so a link or a fifo swapped in can't redirect or hang the read; anything but a regular file throws.
 */
async function readRegularFile(abs: string): Promise<Buffer | null> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new Error(`${basename(abs)} is a symlink, so quail left it alone`);
    throw e;
  }
  try {
    if (!(await fh.stat()).isFile()) throw new Error(`${basename(abs)} isn't a regular file`);
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

// ── diff rendering ──────────────────────────────────────────────────────────

/** The lines a change takes out and puts in, each with its sign, in order. */
const changedOnly = (before: string, after: string): string[] =>
  structuredPatch('', '', before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'), '', '', { context: 0 })
    .hunks.flatMap((hunk) => hunk.lines)
    .filter((line) => /^[+-]/.test(line));

/** A change as its numbered lines, each with its sign, at most `maxLines` of them; how many it adds and removes. */
function numberedDiff(
  path: string,
  before: string,
  after: string,
  maxLines: number,
): { lines: string[]; added: number; removed: number } {
  // Shown with LF: a CRLF file's \r would otherwise end every line of the diff.
  const patch = structuredPatch(path, path, before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'), '', '', {
    context: 2,
  });
  const out: string[] = [];
  let added = 0;
  let removed = 0;
  for (const h of patch.hunks) {
    let oldN = h.oldStart;
    let newN = h.newStart;
    if (out.length) out.push('   ⋮');
    for (const line of h.lines) {
      const body = line.slice(1);
      if (line[0] === '+') {
        added++;
        out.push(`${String(newN++).padStart(4)} + ${body}`);
      } else if (line[0] === '-') {
        removed++;
        out.push(`${String(oldN++).padStart(4)} - ${body}`);
      } else if (line[0] === ' ') {
        out.push(`${String(newN).padStart(4)}   ${body}`);
        oldN++;
        newN++;
      }
    }
  }
  if (out.length > maxLines) {
    const hidden = out.length - maxLines;
    out.length = maxLines;
    out.push(`   … ${hidden} more diff lines`);
  }
  return { lines: out, added, removed };
}

/** A line of a numbered diff in the terminal's colours, by its sign. */
export function colourDiffLine(line: string): string {
  const kind = diffLineKind(line);
  if (kind === 'add') return chalk.bgHex('#16301f').hex('#9be9a8')(line);
  if (kind === 'del') return chalk.bgHex('#3a1a1d').hex('#ffa198')(line);
  return chalk.dim(line);
}

/** A finished change as the terminal's transcript shows it: the numbered diff in colour. */
export function renderDiff(
  path: string,
  before: string,
  after: string,
  maxLines = 60,
): { text: string; added: number; removed: number } {
  const { lines, added, removed } = numberedDiff(path, before, after, maxLines);
  return { text: lines.map(colourDiffLine).join('\n'), added, removed };
}

/**
 * A change as an approval shows it before it is made: the numbered diff with no colour. The client writes out what
 * can't be seen in it (shownPreview), colour codes too, and then colours the lines by their signs.
 */
const previewDiff = (path: string, before: string, after: string, maxLines = 60): string =>
  numberedDiff(path, before, after, maxLines).lines.join('\n');

// ── matching ────────────────────────────────────────────────────────────────

type Match =
  /** `written`: new_string as it went in the file, which has other indents when the match ignored whitespace. */
  | { ok: true; result: string; fuzzy: boolean; count: number; written: string }
  /** `recopy`: old_string isn't what the file has, so the answer shows the lines to copy it from. */
  | { ok: false; error: string; recopy?: boolean };

/** Where a piece of the file's text starts and ends. */
type Span = { from: number; to: number };

/** Where each copy of `part` is in `text`, one after the other. An empty part is nowhere. */
function placesOf(text: string, part: string): Span[] {
  const places: Span[] = [];
  if (part === '') return places;
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length))
    places.push({ from: at, to: at + part.length });
  return places;
}

/**
 * Where each copy of `oldStr` is, whichever line ends the file has there: the model writes \n, while a file can hold
 * \r\n (#300), a mix of the two (#320), or a \r on its own, which the model is shown as a line end too. Both texts are
 * searched with \n, and the places are mapped back to the file's own text. (One regex with \r?\n for each line end
 * overflows V8's stack at about 800 lines.)
 */
function copiesOf(text: string, oldStr: string): Span[] {
  const lineEnds = LONE_CR.test(oldStr) ? /\r\n/g : /\r\n?/g; // one that has a \r on its own means just that
  const found = placesOf(text.replace(lineEnds, '\n'), oldStr.replace(/\r\n/g, '\n'));
  // An old_string that ends in a \r on its own is only in the file's own text.
  if (!found.length) return placesOf(text, oldStr);
  // Where each \r that was taken out would be in the searched text.
  const dropped = [...text.matchAll(/\r\n/g)].map((m, before) => m.index - before);
  let passed = 0;
  const inFile = (at: number) => {
    while (passed < dropped.length && dropped[passed] < at) passed++;
    return at + passed;
  };
  return found.map(({ from, to }) => ({ from: inFile(from), to: inFile(to) }));
}

/** Whether the place `at` in `text` is inside a word. */
const isInWord = (text: string, at: number) => /^\w\w$/.test(text.slice(Math.max(0, at - 1), at + 1));

/** The copies of `part` that are not cut out of a longer word: "mode = 2" isn't in "mode = 20". */
const wholeCopies = (text: string, part: string): Span[] =>
  copiesOf(text, part).filter(({ from, to }) => !isInWord(text, from) && !isInWord(text, to));

/** The line end at `at` in `text`, or '' when the text goes on (or stops) there. */
const lineEndAt = (text: string, at: number): LineEnd | '' =>
  text.startsWith('\r\n', at) ? '\r\n' : text[at] === '\n' ? '\n' : '';

/** A carriage return that doesn't end a line. Shown to the model, it looks like a line end. */
const LONE_CR = /\r(?!\n)/;

/** The `count` line ends in a copy of old_string. With fewer, it was found with a \r on its own as one (copiesOf). */
function lineEndsIn(copy: string, count: number): string[] {
  const ends = copy.match(/\r?\n/g) ?? [];
  return ends.length === count ? ends : (copy.match(/\r\n?|\n/g) ?? []);
}

/** Text split at its line ends, whichever they are. */
const linesOf = (text: string) => text.split(/\r?\n/);

/** How many of `newLines` repeat `oldLines` from the start and from the end: the context a model copies into both. */
function repeatedLines(oldLines: string[], newLines: string[]): { head: number; tail: number } {
  const shorter = Math.min(oldLines.length, newLines.length);
  let head = 0;
  while (head < shorter && oldLines[head] === newLines[head]) head++;
  let tail = 0;
  while (tail < shorter - head && oldLines.at(-1 - tail) === newLines.at(-1 - tail)) tail++;
  return { head, tail };
}

/**
 * The line end for each of `newLines`, which replace `oldLines`. `ends` are the ones `oldLines` have in the file, the
 * last being what follows the match ('' when it stops inside a line or at the end of the file).
 *
 * The lines repeated from the start and end of `oldLines` are context the model copied, so they keep the ends they
 * have; every other line gets `eol`, the file's own, except that a \r stays when each line is replaced by one: it can
 * be inside a quoted cell. The last line of a change keeps what followed the match, unless that went with a repeated
 * line and only new lines come after it.
 */
function lineEndsFor(oldLines: string[], ends: string[], newLines: string[], eol: string): string[] {
  const { head, tail } = repeatedLines(oldLines, newLines);
  const after = ends.at(-1) ?? '';
  return newLines.map((_, j) => {
    const fromEnd = newLines.length - j;
    const isKept = j < head || (ends[j] === '\r' && newLines.length === oldLines.length);
    const own = isKept ? ends[j] : fromEnd <= tail ? ends.at(-fromEnd) : undefined;
    if (fromEnd > 1) return own || eol;
    if (!after) return '';
    return own ?? (head === oldLines.length ? eol : after);
  });
}

/**
 * `text` with `newLines` in place of each of `copies` of `oldLines`, each line with its end from lineEndsFor.
 * `written` is what goes in the file for `newLines` when that isn't the same text: the lines with a new indent.
 */
function replaceCopies(
  text: string,
  copies: Span[],
  oldLines: string[],
  newLines: string[],
  written = newLines,
): string {
  const eol = !text.includes('\n') && LONE_CR.test(text) ? '\r' : lineEnd(text);
  let out = '';
  let at = 0;
  for (const [n, { from, to }] of copies.entries()) {
    const inside = lineEndsIn(text.slice(from, to), oldLines.length - 1);
    // The line end after the match is replaced with it, except where the next copy starts with that line end.
    const after = copies[n + 1]?.from === to ? '' : lineEndAt(text, to);
    const ends = lineEndsFor(oldLines, [...inside, after], newLines, eol);
    out += text.slice(at, from) + written.map((line, j) => line + ends[j]).join('');
    at = to + after.length;
  }
  return out + text.slice(at);
}

/** Whether a file is Python, where an indent says which block a line is in and `...` can be a whole body. */
const isPython = (path: string) => /\.pyi?$/i.test(path);

/**
 * Exact match first; then a whitespace-tolerant line match (small models drift on indentation). `path` says whether
 * the text is Python: there a change that was moved to the file's indents must leave every block whole.
 */
export function applyEdit(text: string, oldStr: string, newStr: string, replaceAll = false, path = ''): Match {
  if (oldStr === '') return { ok: false, error: 'old_string is empty. Use write_file to create a file.' };
  const copies = copiesOf(text, oldStr);
  const count = copies.length;
  if (count === 1 || (count > 1 && replaceAll)) {
    const result = replaceExact(text, copies, oldStr, newStr, path);
    if (result !== undefined) return { ok: true, result, fuzzy: false, count, written: newStr };
    // Only the first line of new_string can be given each copy's own indent.
    const advice = newStr.includes('\n')
      ? 'Change each place on its own.'
      : 'Leave the indent out of the first line of new_string, or change each place on its own.';
    return {
      ok: false,
      error: `old_string is in the file ${count} times, at different indents, and new_string starts with the indent of only some of them. Nothing was changed. ${advice}`,
    };
  }
  if (count > 1)
    return {
      ok: false,
      error: `old_string appears ${count} times. Include more surrounding lines to make it unique, or set replace_all.`,
    };

  const hits = looseCopies(text, oldStr);
  if (hits.length === 0)
    return {
      ok: false,
      error: 'old_string not found. Re-read the file and copy the exact lines (including indentation).',
      recopy: true,
    };
  if (hits.length > 1)
    return {
      ok: false,
      error: `old_string matches ${hits.length} places when ignoring whitespace. Include more context.`,
    };
  const [at] = hits;
  // An empty new_string deletes the lines: "".split('\n') is one blank line, which would be re-indented into the file.
  const body = newStr.replace(/\r?\n$/, '');
  if (body === '') return { ok: true, result: withoutLines(text, at), fuzzy: true, count: 1, written: '' };
  const oldLines = linesOf(oldStr.replace(/\r?\n$/, ''));
  const newLines = linesOf(body);
  const fileLines = linesOf(text.slice(at.from, at.to));
  const indented = fitIndents(oldLines, fileLines, newLines);
  const result = indented && replaceCopies(text, [at], oldLines, newLines, indented);
  const moved = oldLines.some((l, k) => l.trim() && indentOf(l) !== indentOf(fileLines[k]));
  if (!indented || result === undefined || (moved && isPython(path) && breaksBlocks(text, result)))
    return {
      ok: false,
      error:
        "old_string matches only when ignoring whitespace, and its lines are not indented like the file's, so quail can't tell how far to indent the new ones. Nothing was changed.",
      recopy: true,
    };
  return { ok: true, result, fuzzy: true, count: 1, written: indented.join('\n') };
}

/**
 * `text` with `newStr` in place of the exact `copies` of `oldStr`. A copy can start after its line's indent, which a
 * model leaves out of the text it looks for and writes in the text it wants: that indent is then replaced too, or the
 * line would have it twice. It stays when the lines are meant to go deeper, and in Python when that alone gives whole
 * blocks. Undefined when only some of the copies have that indent: the others would move to another block.
 */
function replaceExact(text: string, copies: Span[], oldStr: string, newStr: string, path: string): string | undefined {
  const [oldLines, newLines] = [linesOf(oldStr), linesOf(newStr)];
  const added = replaceCopies(text, copies, oldLines, newLines);
  const places = copies.map((at, n) => {
    const whole = fromLineStart(text, at);
    // Copies can touch, as a line end and an indent do on blank lines: the indent is then part of the copy before.
    const isFree = n === 0 || whole.from >= copies[n - 1].to;
    return isFree && hasOwnIndent(text, at, oldLines, newLines) ? whole : at;
  });
  if (places.every((at, n) => at === copies[n])) return added;
  const isDeeper = goesDeeper(oldLines, newLines);
  const startsLine = (at: Span) => !text.slice(fromLineStart(text, at).from, at.from).trim();
  if (places.some((at, n) => at === copies[n] && startsLine(at))) return isDeeper ? added : undefined;
  const once = replaceCopies(text, places, oldLines, newLines);
  const [meant, other] = isDeeper ? [added, once] : [once, added];
  return isPython(path) && other !== text && breaksBlocks(other, meant) ? other : meant;
}

/** `at`, and what is before it on its line. */
const fromLineStart = (text: string, at: Span): Span => ({
  from: text.slice(0, at.from).lastIndexOf('\n') + 1,
  to: at.to,
});

/** Whether `newLines` start with the indent the file has there, though `oldLines` match `at` after some of it. */
function hasOwnIndent(text: string, at: Span, oldLines: string[], newLines: string[]): boolean {
  const leftOut = text.slice(fromLineStart(text, at).from, at.from);
  if (!/^[ \t]+$/.test(leftOut)) return false;
  // Only the first old line can lack some of its indent. The new ones may start with another, when that one is removed.
  const k = counterparts(oldLines, newLines)[0] ?? 0;
  return indentOf(newLines[0]) === (k === 0 ? leftOut : '') + indentOf(oldLines[k]);
}

/**
 * Whether `newLines` are `oldLines` with more indent: every line has at least what the first one gained, and each that
 * is in both gained just that.
 */
function goesDeeper(oldLines: string[], newLines: string[]): boolean {
  const standsFor = counterparts(oldLines, newLines);
  if (standsFor[0]) return false;
  const more = indentOf(newLines[0]).slice(indentOf(oldLines[0]).length);
  if (newLines.some((l) => l.trim() && !l.startsWith(more))) return false;
  const others = standsFor.flatMap((k, j) => (k && j ? [indentOf(newLines[j]) === more + indentOf(oldLines[k])] : []));
  if (others.length) return others.every(Boolean);
  return newLines.length === oldLines.length && newLines.every((l, j) => l.trim() === oldLines[j].trim());
}

/** The whole lines of `text` that are `oldStr` when spaces around a line are ignored, without the last one's line end. */
function looseCopies(text: string, oldStr: string): Span[] {
  const lines = text.split('\n');
  const want = oldStr
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => l.trim());
  const found: Span[] = [];
  let from = 0;
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (want.every((w, j) => lines[i + j].trim() === w)) {
      const block = lines.slice(i, i + want.length).join('\n');
      found.push({ from, to: from + block.replace(/\r$/, '').length });
    }
    from += lines[i].length + 1;
  }
  return found;
}

/**
 * The line of a change that was made before, when `oldStr` is in the file only inside what that change wrote: the
 * same change sent again, which would indent its lines once more, or add them twice (#445).
 */
function madeAt(text: string, oldStr: string, written: string): number | undefined {
  const own = copiesOf(text, written);
  const exact = copiesOf(text, oldStr);
  // A line that was changed from its first word on was written without its indent.
  const withoutIndent = ({ from, to }: Span) => ({ from: from + indentOf(text.slice(from, to)).length, to });
  const found = exact.length ? exact : looseCopies(text, oldStr).map(withoutIndent);
  const isOwn = (at: Span) => own.some(({ from, to }) => from <= at.from && at.to <= to);
  return found.length > 0 && found.every(isOwn) ? text.slice(0, own[0].from).split('\n').length : undefined;
}

/**
 * The line where `written` has become part of a longer word since ("v = 10" where the file now says "v = 100"), or
 * undefined when the file still has it whole.
 */
function changedSince(text: string, written: string): { line: number; now: string } | undefined {
  if (wholeCopies(text, written).length > 0) return;
  const { from, to } = copiesOf(text, written)[0];
  const line = text.slice(0, isInWord(text, to) ? to : from).split('\n').length;
  return { line, now: headText(text.split('\n')[line - 1].trim(), 200) };
}

/** `text` without the whole lines at `span`: their line end goes too, or the one before them at the end of the file. */
function withoutLines(text: string, { from, to }: Span): string {
  const end = lineEndAt(text, to);
  const before = text.slice(0, from);
  return end ? before + text.slice(to + end.length) : before.replace(/\r?\n$/, '');
}

/** The leading spaces and tabs of a line. */
const indentOf = (l: string) => l.match(/^[ \t]*/)![0];

/** The indent a line of old_string was sent with, and the one it has in the file. */
type Indent = { sent: string; real: string };

/**
 * `newLines` with the indents they need in the file, for an `oldLines` that matched `fileLines` only ignoring
 * whitespace. A line repeated from the start or end of `oldLines` stays exactly as the file has it. Undefined when
 * there is no telling where a line goes: Python reads a wrong guess as an error, or as other code (#364).
 */
function fitIndents(oldLines: string[], fileLines: string[], newLines: string[]): string[] | undefined {
  const { head, tail } = repeatedLines(oldLines, newLines);
  const placed = placeLines(oldLines, fileLines, newLines);
  const fitted: string[] = [];
  for (const [j, line] of placed.entries()) {
    const fromEnd = newLines.length - j;
    const kept = j < head ? fileLines[j] : fromEnd <= tail ? fileLines.at(-fromEnd) : undefined;
    const fit = kept ?? line;
    if (fit === undefined) return;
    fitted.push(fit);
  }
  return fitted;
}

/** Each of `newLines` moved to its indent in the file, or undefined for one whose place can't be told. */
function placeLines(oldLines: string[], fileLines: string[], newLines: string[]): (string | undefined)[] {
  const inString = literalLines(oldLines) ?? [];
  const isCode = (k: number) => !inString[k] && oldLines[k].trim() !== '';
  const code: Indent[] = oldLines.flatMap((l, k) =>
    isCode(k) ? [{ sent: indentOf(l), real: indentOf(fileLines[k]) }] : [],
  );
  const asSent = moveLines(newLines, (indent) => indent);
  if (code.every((c) => c.sent === c.real)) return asSent;
  const indents = whoseIndents(oldLines, fileLines, newLines);
  if (indents === 'file') return asSent;
  const likeOld = placeLikeOld(code, isCode, oldLines, fileLines, newLines);
  return indents === 'old' ? likeOld : likeOld.map((l, j) => (l === asSent[j] ? l : undefined));
}

/**
 * Whether the model indented `newLines` as the file is or as it sent `oldLines`, when those differ: it often drops
 * the indents of the text it looks for and writes the right ones in the text it wants. The first new line tells, by the
 * old one it stands for, or else by the first one; when it doesn't, the other lines do if they agree.
 */
function whoseIndents(oldLines: string[], fileLines: string[], newLines: string[]): 'file' | 'old' | undefined {
  const isText = (l: string) => l.trim() !== '';
  const [sent, real, now] = [oldLines, fileLines, newLines].map((lines) => lines.map(indentOf));
  const vote = (k: number | undefined, j: number) => {
    if (k === undefined || sent[k] === real[k]) return undefined;
    return now[j] === real[k] ? 'file' : now[j] === sent[k] ? 'old' : undefined;
  };
  const standsFor = counterparts(oldLines, newLines);
  const first = newLines.findIndex(isText);
  // A new line at an indent that some old line was sent with and another has in the file could be either's.
  const has = (indents: string[]) => indents.some((indent, k) => isText(oldLines[k]) && indent === now[first]);
  const start = has(sent) && has(real) ? undefined : oldLines.findIndex(isText);
  const byFirst = vote(standsFor[first] ?? start, first);
  if (byFirst) return byFirst;
  const votes = new Set(standsFor.map(vote).filter((v) => v !== undefined));
  return votes.size === 1 ? [...votes][0] : undefined;
}

/** The old line each new one stands for: the same text, found once in both, or the line it replaces. */
function counterparts(oldLines: string[], newLines: string[]): (number | undefined)[] {
  const [old, now] = [oldLines, newLines].map((lines) => lines.map((l) => l.trim()));
  const oneForOne = isLineForLine(oldLines, newLines);
  return now.map((l, j) => {
    if (l === '') return undefined;
    if (oneForOne) return j;
    const k = old.indexOf(l);
    return k >= 0 && old.lastIndexOf(l) === k && now.indexOf(l) === now.lastIndexOf(l) ? k : undefined;
  });
}

/** placeLines for `newLines` indented as `oldLines` were sent. */
function placeLikeOld(
  code: Indent[],
  isCode: (k: number) => boolean,
  oldLines: string[],
  fileLines: string[],
  newLines: string[],
): (string | undefined)[] {
  const shift = evenShift(code);
  if (shift) return moveLines(newLines, shift);
  // The model's spaces for the file's tabs: right for the new lines when it gives the old ones their real indents.
  const inTabs = (lines: string[], others: string[]) => indentLines(code[0].real, code[0].sent, others, lines);
  if (inTabs(oldLines, newLines).every((l, k) => !isCode(k) || indentOf(l) === indentOf(fileLines[k])))
    return inTabs(newLines, oldLines);
  // A copy that starts at the first word loses that line's indent only; the other lines still tell the rest.
  const shiftOfRest = code[0].sent === code[0].real ? undefined : evenShift(code.slice(1));
  const oneForOne = isLineForLine(oldLines, newLines);
  return moveLines(newLines, (indent, j) => {
    // A line sent like the one it replaces belongs where that one is, even if every line lost its indent.
    if (oneForOne && isCode(j) && indentOf(oldLines[j]) === indent) return indentOf(fileLines[j]);
    const real = new Set(code.filter((c) => c.sent === indent).map((c) => c.real));
    if (real.size === 1) return [...real][0];
    return real.size === 0 ? shiftOfRest?.(indent) : undefined;
  });
}

/** Whether each new line stands in for the old one at its place: as many lines, and none of the old ones moved. */
function isLineForLine(oldLines: string[], newLines: string[]): boolean {
  const old = new Set(oldLines.map((l) => l.trim()));
  return (
    newLines.length === oldLines.length &&
    newLines.every((l, j) => l.trim() === oldLines[j].trim() || !old.has(l.trim()))
  );
}

/** How far a block was moved as a whole when it was sent: the same indent taken off, or put on, every line. */
function evenShift(code: Indent[]): ((indent: string) => string) | undefined {
  const [first = { sent: '', real: '' }] = code;
  const lost = first.real.endsWith(first.sent) ? first.real.slice(0, first.real.length - first.sent.length) : undefined;
  if (lost !== undefined && code.every((c) => c.real === lost + c.sent)) return (indent) => lost + indent;
  const added = first.sent.endsWith(first.real)
    ? first.sent.slice(0, first.sent.length - first.real.length)
    : undefined;
  if (added !== undefined && code.every((c) => c.sent === added + c.real))
    return (indent) => indent.slice(added.length);
}

/**
 * `lines` with each indent replaced by what `place` gives for it. Blank lines come out empty, and lines inside a
 * multi-line string stay as they are: see indentLines.
 */
function moveLines(lines: string[], place: (indent: string, j: number) => string | undefined): (string | undefined)[] {
  const inString = literalLines(lines) ?? [];
  return lines.map((l, j) => {
    if (/^[ \t]*$/.test(l)) return '';
    if (inString[j]) return l;
    const indent = place(indentOf(l), j);
    return indent === undefined ? undefined : indent + l.slice(indentOf(l).length);
  });
}

/**
 * The lines that start inside a multi-line string: an unterminated backtick (Go raw strings, JS templates), a
 * triple quote (Python) or a heredoc body (`<<EOF` in a Makefile or shell script). Their spaces are the text's own.
 * When in doubt a line counts as inside, which only means it is left alone.
 */
function literalLines(lines: string[]): boolean[] | undefined {
  const inside: boolean[] = [];
  // What ends the region: the same quote token, or the heredoc's tag alone on a line.
  let open: string | undefined;
  for (const [i, l] of lines.entries()) {
    inside.push(open !== undefined);
    if (open !== undefined && !QUOTES.includes(open)) {
      if (l.trim() === open) open = undefined;
      continue;
    }
    for (const m of l.matchAll(/`|"""|'''|<<-?\s*['"]?([A-Za-z_]\w*)/g)) {
      if (open === undefined) {
        // `1 << shift` and `cout << x` look like heredocs: only a tag that is closed later in the block is one.
        if (m[1] && !lines.slice(i + 1).some((x) => x.trim() === m[1])) continue;
        open = m[1] ?? m[0];
        if (m[1]) break; // a heredoc body starts on the next line
      } else if (m[0] === open) open = undefined;
    }
  }
  // A quote left open (a lone backtick in a comment, say) means no line can be trusted to be string or code.
  return open === undefined ? inside : undefined;
}

const QUOTES = ['`', '"""', "'''"];

/**
 * Re-indents the model's replacement lines to fit a file that indents with other characters than the model did (for
 * the same ones, evenShift says how far the whole block goes); blank lines stay empty (indented like the rest they would
 * be lines of spaces, which the model can't see in read_file and a formatter or linter then fails the edit for; blank
 * means spaces and tabs only, since a form feed or a no-break space is something the model wrote).
 *
 * In a tab-indented file the model's spaces become tabs at every level, not only on the first line: a level is the
 * smallest space step in what it sent, so 4 spaces more than the first line is one more tab. A mix of tabs and spaces
 * is what Python refuses (TabError) and linters flag (#253). That is done only when the whole block is consistent
 * (every indent a pure run of spaces and a whole number of steps), and never for lines inside a multi-line string,
 * whose spaces are data. Anything else keeps the model's spaces after the file's first-line indent, as a space-indented
 * file does.
 */
function indentLines(actualIndent: string, givenIndent: string, oldLines: string[], newLines: string[]): string[] {
  const plain = (l: string) => (l.startsWith(givenIndent) ? actualIndent + l.slice(givenIndent.length) : l);
  const base = givenIndent.startsWith(' ') ? givenIndent.length : 0;
  const tabFile = /^\t+$/.test(actualIndent) && base > 0;
  const skip = literalLines(newLines);
  if (!skip) return newLines.map((l) => (/^[ \t]*$/.test(l) ? '' : plain(l)));
  const oldSkip = literalLines(oldLines) ?? [];
  const code = newLines.filter((l, i) => !skip[i] && l.trim() !== '');
  const oldCode = oldLines.filter((l, i) => !oldSkip[i] && l.trim() !== '');
  // The model's step: the smallest distance between a line's space indent and the first line's.
  const gaps = [...oldCode, ...code]
    .filter((l) => /^ +\S/.test(l))
    .map((l) => Math.abs(indentOf(l).length - base))
    .filter((w) => w > 0);
  const step = gaps.length ? Math.min(...gaps) : 4;
  const spacesOnly = (lead: string) => /^ *$/.test(lead);
  const consistent =
    tabFile &&
    code.every((l) => {
      const lead = indentOf(l);
      if (!spacesOnly(lead)) return false;
      if (l.startsWith(givenIndent)) return (lead.length - base) % step === 0;
      return lead.length < base && (base - lead.length) % step === 0;
    });
  return newLines.map((l, i) => {
    if (/^[ \t]*$/.test(l)) return '';
    if (skip[i]) return l; // a string's own text, whatever the first line's indent was
    if (!consistent) return plain(l);
    const lead = indentOf(l);
    if (l.startsWith(givenIndent))
      return actualIndent + '\t'.repeat((lead.length - base) / step) + l.slice(lead.length);
    const up = (base - lead.length) / step;
    return actualIndent.slice(0, Math.max(0, actualIndent.length - up)) + l.slice(lead.length);
  });
}

// ── guard rails for small models ────────────────────────────────────────────

const words = (l: string) =>
  new Set(
    l
      .trim()
      .split(/[^\w$]+/)
      .filter(Boolean),
  );
function lineSimilarity(a: string, b: string): number {
  if (a.trim() === b.trim()) return 1;
  const wa = words(a);
  const wb = words(b);
  if (!wa.size && !wb.size) return 1;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return (2 * common) / (wa.size + wb.size || 1);
}

/** The part of the file that looks most like `oldStr`, with line numbers — so a failed edit can be fixed without re-reading. */
export function closestRegion(text: string, oldStr: string): string | undefined {
  const lines = text.split('\n');
  const want = oldStr.replace(/\n$/, '').split('\n');
  if (!want.length || lines.length > 50000) return;
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i + want.length <= lines.length || (i === 0 && lines.length < want.length); i++) {
    let score = 0;
    for (let j = 0; j < want.length && i + j < lines.length; j++) score += lineSimilarity(lines[i + j], want[j]);
    score /= want.length;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0 || bestScore < 0.4) return;
  // The lines around the match are only there to place it, so one too long to show is left out.
  const placesIt = (i: number) => lines[i] !== undefined && lines[i].length <= LONG_LINE_CHARS;
  const from = placesIt(best - 1) ? best - 1 : best;
  const to = best + want.length + (placesIt(best + want.length) ? 1 : 0);
  return lines
    .slice(from, to)
    .map((l, k) => `${String(from + k + 1).padStart(5)}  ${l}`)
    .join('\n');
}

/**
 * Files up to this many lines are shown whole when old_string isn't found. In a live run, nemotron and gpt-oss:20b
 * sent the old_string of an edit that had already worked 8 more times against an 8-line file: "the closest text"
 * didn't make them see that the file had changed, and rewriting a file this short is the reliable way out.
 */
const SHORT_FILE_LINES = 30;

/** The most characters such a file has: a data file can be one line of megabytes (#446). */
const SHORT_FILE_CHARS = 8000;

/**
 * The longest line that a result of several lines is sure to show whole. The cap on a tool's output cuts a long result
 * in the middle, and a line over about 6,600 characters is then cut with it, however often the model asks again.
 */
const LONG_LINE_CHARS = 4000;

/** A short file whole, with line numbers; undefined for a longer one, and for one that can't be shown as it is. */
function shortFile(text: string): string | undefined {
  if (LONE_CR.test(text)) return;
  const lines = text.replace(/\n$/, '').split('\n');
  if (lines.length > SHORT_FILE_LINES || text.length > SHORT_FILE_CHARS) return;
  return lines.map((l, k) => `${String(k + 1).padStart(5)}  ${l}`).join('\n');
}

/** What to copy old_string from after a miss: a short file whole (with write_file offered), else the closest lines. */
function whereToCopy(path: string, text: string, oldStr: string): string {
  const whole = shortFile(text);
  if (whole !== undefined)
    return `\nThe whole file is:\n${whole}\nCopy old_string exactly from these lines (without the line numbers), or, since the file is short, replace it all with write_file (path and the complete new content).`;
  const near = closestRegion(text, oldStr);
  // Old_string is a small part of a long line, so the two look alike to closestRegion only by luck.
  const tooLong = (near ?? text).split('\n').filter((l) => l.length > LONG_LINE_CHARS);
  if (tooLong.length) return printPartOfLine(path, tooLong, oldStr);
  return near
    ? `\nThe closest text in the file is:\n${near}\nCopy old_string exactly from these lines (without the line numbers).`
    : '';
}

/**
 * How to see the text when it is in one of `lines`, which are too long to show: a command that prints some characters
 * on each side of old_string's longest word. The grep tool cuts such a line, so what it shows may not hold the text.
 */
function printPartOfLine(path: string, lines: string[], oldStr: string): string {
  const found = (oldStr.match(/\w+/g) ?? []).filter((w) => lines.some((l) => l.includes(w)));
  const word = found.reduce((longest, w) => (w.length > longest.length ? w : longest), '').slice(0, 40);
  if (!word) return '';
  const file = /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
  return `\nThe text may be in a line too long to show here. Copy old_string from what this prints with run_command: grep -oE '.{0,40}${word}.{0,40}' ${file}`;
}

/** A comment marker at the start of a line, and the comment text after it, minus any closing marker. */
const COMMENT = /^\s*(?:\/\/|#|\/\*|<!--|--|;|')\s*(.*?)\s*(?:\*\/|-->)?\s*$/;

/**
 * Comment text that stands in for code the model left out. Short only: a comment that merely starts with "Keep" or
 * "existing" ("Keep this file small", "existing callers pass a file name") is real, so the phrase must also end on a
 * code word, or the text must start with the dots that mark an elision.
 */
function isElisionText(body: string): boolean {
  if (!body) return false;
  // Leading dots mark an elision at any length ("... rest of the existing implementation stays the same ...").
  if (/^(?:\.{3}|…)/.test(body))
    return /\b(?:existing|rest|unchanged|same|previous|remain|other|omitted|original|code|here)/i.test(body);
  if (body.split(/\s+/).length > 6) return false;
  return (
    /^(?:the\s+)?(?:rest of|existing|unchanged|remaining|keep)\b/i.test(body) &&
    /\b(?:code|implementation|methods?|file|unchanged|here|as before)\.?$/i.test(body)
  );
}

/** A line that is only dots, which stands for code left out unless it is a Python body (stubsIn). */
const DOTS = /^\s*(?:\.{3}|…)\s*$/;

function isPlaceholderLine(line: string): boolean {
  if (DOTS.test(line)) return true;
  const comment = COMMENT.exec(line);
  return comment !== null && isElisionText(comment[1]);
}

/** Whether the dots on line `at` are part of a doctest: Python's prompt after a `>>>`, or what a traceback leaves out. */
function isInDoctest(lines: string[], at: number): boolean {
  const start = lines.findLastIndex((l, i) => i < at && !/^\s*\.{3}(?:\s|$)/.test(l));
  return start >= 0 && /^\s*(?:>>> |Traceback \(most recent call last\):)/.test(lines[start]);
}

/** The numbers of the lines that are placeholders by what they say. */
const placeholdersIn = (lines: string[]) =>
  [...lines.keys()].filter((at) => isPlaceholderLine(lines[at]) && !isInDoctest(lines, at));

/** A line that stands for code the model left out, and the new name when it is the body of a renamed Python function. */
type LeftOut = { line: string; newName?: string };

/**
 * The "// ... existing code ..." lines the model wrote instead of the real code. One that stood in the same function or
 * class before is fine, and in a Python `path` a `...` can be a whole body.
 */
function leftOut(newText: string, oldText: string, path: string): LeftOut[] {
  const [lines, oldLines] = [newText, oldText].map((text) => text.split('\n'));
  const found = placeholdersIn(lines);
  const stubs = isPython(path) ? stubsIn(newText, oldText) : new Map<number, Stub>();
  const isNew = found.length ? newInPlace(lines, found, oldLines, placeholdersIn(oldLines)) : new Set<number>();
  const all = [...new Set([...found, ...stubs.keys()])].sort((a, b) => a - b);
  return all.flatMap((at) => {
    const stub = stubs.get(at);
    if (stub ? !stub.codeLost : !isNew.has(at)) return [];
    return [{ line: lines[at].trim(), newName: stub?.codeLost === 'other name' ? stub.name : undefined }];
  });
}

/** The first line of `newText` that stands for code left out (leftOut). */
export const lazyPlaceholder = (newText: string, oldText = '', path = ''): string | undefined =>
  leftOut(newText, oldText, path)[0]?.line;

/**
 * Why `newText` is refused when it leaves code out: `what` it is, and `advice` on what to write. A stub under a new
 * name can be meant, so then it says how to add one where code goes. Not when any other code is left out as well: the
 * same two edits would lose that.
 */
function placeholderError(what: string, advice: string, newText: string, oldText: string, path: string) {
  const all = leftOut(newText, oldText, path);
  if (!all.length) return undefined;
  // All of them are named: a yes for the first alone would also remove the code that another one stands for.
  const names = [...new Set(all.map((l) => `"${l.newName}"`))];
  const [areStubs, stubs] =
    names.length > 1 ? ['are all meant as new stubs', 'stubs'] : ['is meant as a new stub', 'stub'];
  const ifMeant = all.every((l) => l.newName)
    ? ` If ${names.join(', ')} ${areStubs} and the old code should go, make two separate edits: remove the old code first, then add the ${stubs}.`
    : '';
  return `${what} contains a placeholder ("${all[0].line}") instead of real code. ${advice}${ifMeant}`;
}

/** Show the edited region with line numbers, so the next edit can be made without another read. */
function echoRegion(result: string, written: string): string {
  if (!written.trim()) return '';
  // Compared and shown with LF, so a CRLF file's edit is found and no stray \r reaches the output.
  const text = result.replace(/\r\n/g, '\n');
  const wanted = written.replace(/\r\n/g, '\n');
  const at = text.indexOf(wanted);
  const lines = wanted.replace(/\n$/, '').split('\n');
  if (at < 0 || lines.length > 15) return '';
  const start = text.slice(0, at).split('\n').length - 1;
  const all = text.split('\n');
  const from = Math.max(0, start - 1);
  const to = Math.min(all.length, start + lines.length + 1);
  return `\nLines ${from + 1}-${to} now read:\n${all
    .slice(from, to)
    .map((l, k) => `${String(from + k + 1).padStart(5)}  ${l}`)
    .join('\n')}`;
}

// ── tools ───────────────────────────────────────────────────────────────────

const editSchema = z.object({ old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() });
type Change = z.infer<typeof editSchema>;

/** edit_file's arguments as they arrive: the advertised pair, or the unadvertised `edits` array. */
type EditArgs = { path: string; old_string?: string; new_string?: string; replace_all?: boolean; edits?: unknown };

/**
 * A string the schema shows as required but that validation lets through when it's missing or mistyped (it comes
 * back undefined). The model sees one flat shape, while a call that sends only an `edits` array still parses;
 * changesIn reports a missing field in words.
 */
const requiredInSchema = () => z.string().catch(undefined as unknown as string);

/** The text a model may already have put in: present (exactly or ignoring whitespace) once, at line N. */
function appliedAt(text: string, oldStr: string, newStr: string): number | undefined {
  // A new_string without a real name in it ("2", "}") or one that old_string contains (a deletion) says nothing.
  if (!/[A-Za-z_$][\w$]{2,}/.test(newStr)) return;
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (squash(oldStr).includes(squash(newStr))) return;
  const exact = wholeCopies(text, newStr);
  if (exact.length === 1) return text.slice(0, exact[0].from).split('\n').length;
  if (exact.length > 1) return;
  const lines = text.split('\n');
  const want = newStr
    .replace(/^\n+|\n+$/g, '')
    .split('\n')
    .map((l) => l.trim());
  const hits: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++)
    if (want.every((w, j) => lines[i + j].trim() === w)) hits.push(i);
  return hits.length === 1 ? hits[0] + 1 : undefined;
}

/**
 * The answer to an edit that has already been made, at `line` when it is known. Not an error: a model that repeats a
 * finished step isn't stuck, and an error is a strike that can hand the turn to the heavy model. When the edit `fits`
 * still, it may be meant a second time, so the answer says how to send that.
 */
const alreadyApplied = (path: string, line?: number, fits = false) => ({
  output: `This change is already in ${path}${line === undefined ? '' : ` (line ${line})`}. Don't send it again; continue with the next step.${fits ? ' If it should be there twice, put the text from that line in old_string.' : ''}`,
  summary: 'already applied',
});

/** The answer to an edit that was made at `line` and has been changed since: that line reads `now`. Not an error either. */
const madeAndChanged = (path: string, line: number, now: string) => ({
  output: `Nothing changed: line ${line} of ${path} now reads "${now}". To change it, copy old_string from there; otherwise continue with the next step.`,
  summary: 'already applied',
});

/** `s` parsed as JSON, or undefined (small models sometimes send an array as a JSON string). */
const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

/**
 * The changes a call asks for. Models in the live bench sent a partial `edits` array next to a correct top-level
 * pair; applying either one silently is a guess, so a call with both changes nothing.
 */
function changesIn(a: EditArgs): { ok: true; changes: Change[] } | { ok: false; error: string } {
  const pair = a.old_string !== undefined || a.new_string !== undefined;
  const listed = a.edits !== undefined && !(Array.isArray(a.edits) && a.edits.length === 0);
  if (pair && listed)
    return {
      ok: false,
      error: 'Send one change per call: old_string and new_string. (edits was also given; nothing was changed.)',
    };
  if (listed) {
    const edits = z.array(editSchema).safeParse(typeof a.edits === 'string' ? parseJson(a.edits) : a.edits);
    if (edits.success) return { ok: true, changes: edits.data };
    return { ok: false, error: 'Send one change per call: old_string and new_string.' };
  }
  if (a.old_string === undefined && typeof (a as { content?: unknown }).content === 'string')
    return {
      ok: false,
      error: 'edit_file has no content argument. To replace the whole file, call write_file with path and content.',
    };
  if (a.old_string === undefined)
    return { ok: false, error: 'Give old_string (the exact text to replace) and new_string (its replacement).' };
  if (a.new_string === undefined)
    return {
      ok: false,
      error:
        'new_string is missing, so nothing was changed. Send the replacement text; to delete old_string, send new_string: "".',
    };
  return { ok: true, changes: [{ old_string: a.old_string, new_string: a.new_string, replace_all: a.replace_all }] };
}

type Applied =
  | { ok: true; result: string; fuzzy: boolean; count: number; edits: MadeEdit[] }
  | { ok: 'already'; line: number; fits?: boolean; now?: string }
  | { ok: false; error: string };

/** Apply the call's changes in order (all or nothing), except one that `made` has and that is still there. */
function applyAll(text: string, a: EditArgs & { path: string }, made: MadeEdit[]): Applied {
  const asked = changesIn(a);
  if (!asked.ok) return asked;
  const edits = asked.changes;
  let cur = text;
  let fuzzy = false;
  let count = 0;
  const applied: MadeEdit[] = [];
  for (const [i, e] of edits.entries()) {
    const before = made.find((m) => isSameChange(m, e));
    const there = before && madeAt(cur, e.old_string, before.written);
    if (before && there !== undefined && edits.length === 1) {
      const fits = copiesOf(cur, e.old_string).length > 0;
      return { ok: 'already', line: there, fits, ...changedSince(cur, before.written) };
    }
    // Nothing to change, wherever it is, or changed before.
    if (there !== undefined || (e.old_string !== '' && e.old_string === e.new_string)) {
      applied.push({ ...e, written: before?.written ?? e.new_string });
      continue;
    }
    const advice = 'Never elide code: replace only the exact lines you are changing, and write them out in full.';
    const lazy = placeholderError('new_string', advice, e.new_string, e.old_string, a.path);
    if (lazy) return { ok: false, error: lazy };
    const m = applyEdit(cur, e.old_string, e.new_string, e.replace_all, a.path);
    if (!m.ok) {
      const missing = m.error.startsWith('old_string not found');
      // Small models re-send an edit that already worked; "not found, copy it exactly" sends them round again.
      const line =
        missing && edits.length === 1 && wasWritten(made, e.new_string)
          ? appliedAt(cur, e.old_string, e.new_string)
          : undefined;
      if (line !== undefined) return { ok: 'already', line };
      const which = edits.length > 1 ? `Edit ${i + 1} of ${edits.length}: ` : '';
      return {
        ok: false,
        error: `${which}${m.error}${m.recopy ? whereToCopy(a.path, cur, e.old_string) : ''}${edits.length > 1 ? '\nNo edits were applied.' : ''}`,
      };
    }
    cur = m.result;
    fuzzy ||= m.fuzzy;
    count += m.count;
    applied.push({ ...e, written: m.written });
  }
  return { ok: true, result: cur, fuzzy, count, edits: applied };
}

/** The lines an edit takes out of `file` and puts in, without where they are; undefined when it can't be made there. */
function editedLines(a: EditArgs & { path: string }, file: Loaded, made: MadeEdit[]): string[] | undefined {
  if (file.state !== 'text') return;
  const m = applyAll(file.text, a, made);
  return m.ok === true ? changedOnly(file.text, m.result) : undefined;
}

/**
 * Whether an edit of `file` is still the change the owner was shown. What they saved elsewhere in the file stays, so
 * only the lines the edit itself takes out and puts in have to be the same.
 */
function makesShownEdit(a: EditArgs & { path: string }, ctx: ToolContext, abs: string, file: Loaded): boolean {
  const asked = sideAsked(ctx, a.path, abs);
  if (!asked || isSide(file, asked)) return true;
  const made = madeIn(ctx.conversation, abs);
  const shown = asked.kind === 'file' ? editedLines(a, decoded(asked.bytes, a.path), made) : undefined;
  return isDeepStrictEqual(shown, editedLines(a, file, made));
}

/** Whether a file that was just read is what was at its path before. */
const isSide = (file: Loaded, side: FileSide): boolean =>
  file.state !== 'unusable' && sameSide(side, sideOf(file.state === 'text' ? file.bytes : null));

export const editFileTool = defineTool({
  name: 'edit_file',
  description:
    'Change an existing file: replace old_string with new_string. Copy old_string exactly from read_file, without the line numbers, with enough lines to match once. One change per call.',
  // Loose: an `edits` array (an older shape some models still send) reaches run() without being advertised.
  schema: z.looseObject({
    path: z.string().describe('File path'),
    old_string: requiredInSchema().describe('Exact text to replace, copied from read_file'),
    new_string: requiredInSchema().describe('Replacement text ("" deletes old_string)'),
    replace_all: z.boolean().optional().describe('Replace every occurrence'),
  }),
  risk: 'write',
  traits: traitsFor({
    showsPath: 'edited',
    underReadRules: true,
    writesPath: 'part',
    planMode: 'hidden',
    labelPath: true,
  }),
  label: (a) => rel(a.path) + (Array.isArray(a.edits) && a.edits.length ? ` (${countOf(a.edits.length, 'edit')})` : ''),
  alwaysAsk: (a, ctx) => writeAskReason(ctx.cwd, resolvePath(ctx.cwd, a.path)),
  async preview(a, ctx) {
    const abs = targetPath(ctx.cwd, a.path);
    const file = await loadShown(ctx, abs, a.path);
    if (file.state !== 'text') return;
    const m = applyAll(file.text, a, madeIn(ctx.conversation, abs));
    return m.ok === true ? previewDiff(a.path, file.text, m.result) : undefined;
  },
  async run(a, ctx) {
    const abs = targetPath(ctx.cwd, a.path);
    const file = await load(abs, a.path);
    if (!makesShownEdit(a, ctx, abs, file)) return changedWhileAsked(abs, a.path);
    if (file.state === 'missing') {
      const placed = await fileOfPlace(a.path, ctx);
      const next = placed
        ? ` That is a place in ${placed}: call edit_file with ${placed} as path.`
        : `${notFoundHint(a.path, ctx)} Use write_file to create it.`;
      return { output: `File not found: ${a.path}.${next}`, isError: true, summary: 'not found' };
    }
    if (file.state === 'unusable') return { output: file.error, isError: true, summary: file.summary };
    const before = file.text;
    const made = madeIn(ctx.conversation, abs);
    const m = applyAll(before, a, made);
    if (m.ok === 'already')
      return m.now === undefined ? alreadyApplied(a.path, m.line, m.fits) : madeAndChanged(a.path, m.line, m.now);
    if (!m.ok)
      return {
        output: m.error,
        isError: true,
        summary: /placeholder/.test(m.error) ? 'placeholder rejected' : 'no match',
      };
    // An edit that only changed whitespace still matches (ignoring whitespace) when it is sent again. The text has to be
    // there, though: quail may have written it and changed or undone it since.
    const last = m.edits.at(-1)!;
    if (m.result === before && wasWritten(made, last.new_string) && wholeCopies(before, last.written).length > 0)
      return alreadyApplied(a.path);
    if (m.result === before)
      return {
        output: `Nothing changed in ${a.path}: the edit leaves the text as it is. Send the text you want there as new_string, or continue with the next step if the file is already right.`,
        isError: true,
        summary: 'nothing changed',
      };
    const saved = await commit(ctx, abs, a.path, file.bytes, encode(m.result, file.bom));
    if (saved.failed) return saved.failed;
    noteMade(ctx.conversation, abs, m.edits);
    const d = renderDiff(a.path, before, m.result);
    return {
      output: `Edited ${a.path}${m.fuzzy ? ' (matched ignoring whitespace)' : ''}${m.count > 1 ? ` — ${m.count} replacements` : ''}.${echoRegion(m.result, last.written)}${saved.note}`,
      summary: changedLines(d),
      display: d.text,
      wrote: saved.wrote,
    };
  },
});

/** The answer to a write of what the file already holds: it isn't written, so /undo has no step that reverts nothing. */
const sameContent = (path: string) => ({
  output: `${path} already has exactly this content, so nothing changed.`,
  summary: 'already applied',
});

/** How many lines `text` holds: a final newline ends the last line rather than starting another. */
const lineCount = (text: string) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

/**
 * The file's text with `added` at the end, in the file's own line endings (a CRLF file stays CRLF). A file that
 * doesn't end with a line break gets one first: a model writing a file in parts sends whole lines, and gluing its next
 * part onto the last line would break the code there.
 */
function appended(before: string, added: string): string {
  if (before === '') return added; // a new file is written as given, as a plain write does
  const eol = lineEnd(before);
  return before + (before.endsWith('\n') ? '' : eol) + asLineEnds(added, eol);
}

/** Whether one answer of read_file shows `text` whole. */
const fitsAnswer = (text: string, ctx: ToolContext) =>
  text.length <= READ_MAX_CHARS * 0.9 && ctx.fits?.(text, 'answer') !== false; // the rest is for the line numbers

/** How many of `lines`, from the first on, one answer of read_file shows whole. */
function linesPerAnswer(lines: string[], ctx: ToolContext): number {
  const most = Math.min(lines.length, READ_LIMIT);
  let count = 1;
  while (count < most && fitsAnswer(lines.slice(0, count + 1).join('\n'), ctx)) count++;
  return count;
}

/**
 * Why no reading shows all of a file with these `lines`, or undefined when it does: a line is longer than an answer,
 * a carriage return is inside a line, or compaction takes the first parts out before the last is read (#508).
 */
function neverShownWhole(text: string, lines: string[], ctx: ToolContext): string | undefined {
  const size = (chars: number) => `(${chars.toLocaleString('en-US')} characters)`;
  const long = lines.findIndex((line) => !fitsAnswer(line, ctx));
  if (long >= 0) return `Line ${long + 1} is too long to show whole ${size(lines[long].length)}`;
  if (ctx.fits?.(text, 'context') === false) return `It is too long to show whole ${size(text.length)}`;
  return LONE_CR.test(text) ? 'It has carriage returns inside its lines, which reading it does not show' : undefined;
}

/** What to do about a file whose line `line` is the first the model hasn't been shown; `open` says what mayShow does. */
function howToRead(text: string, line: number, open: boolean, ctx: ToolContext): string {
  const lines = text.replace(/\n$/, '').split('\n');
  const never = neverShownWhole(text, lines, ctx);
  if (never) return `${never}: change it with edit_file or a command.`;
  const left = lines.slice(line - 1);
  const next = linesPerAnswer(left, ctx);
  let part = `lines ${line}-${line + next - 1} with read_file (offset ${line}, limit ${next})`;
  if (next === 1) part = `line ${line} by itself with read_file (offset ${line}, limit 1)`;
  if (next === left.length) part = `the rest with read_file (offset ${line})`;
  // Where the unseen part starts tells which lines before it the model has right, so not for a file it may not be shown.
  if (line === 1 ? next === left.length : !open && linesPerAnswer(lines, ctx) === lines.length)
    part = 'it with read_file';
  return `Read ${part} first, or change only the parts that need it with edit_file.`;
}

/**
 * Whether a refusal may show the file: never one that the deny or ask rules keep from read_file, or whose reading asks
 * the owner (secretPathReason) or counts for the egress guard; readTaintReason covers those last two. It goes by the
 * path as given, since a rule can name the link that leads to the file.
 */
function mayShow(path: string, ctx: ToolContext): boolean {
  const abs = resolvePath(ctx.cwd, path);
  return ctx.readBlocked?.('read_file', abs) === false && !readTaintReason(abs, ctx.cwd);
}

/** Whether two texts are the same but for their line endings. */
const isSameText = (a: string, b: string) => a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');

/**
 * Why write_file may not replace the file at `abs` that holds `text`, with what to do instead: the model has not been
 * shown all of it, so what it writes would drop the rest unnoticed (#446). A short file is shown right there, so the
 * next write can go ahead. Undefined when the model has seen it all, or when there is nothing to lose.
 */
function unseenProblem(path: string, abs: string, text: string, ctx: ToolContext): ToolResult | undefined {
  if (!text.trim()) return;
  // Without a conversation to ask, nothing is known to have been shown.
  const line = ctx.firstUnseenLine ? ctx.firstUnseenLine(abs, text) : 1;
  if (line === undefined) return;
  const open = mayShow(path, ctx);
  const whole = open ? shortFile(text) : undefined;
  const next =
    whole === undefined
      ? howToRead(text, line, open, ctx)
      : `The whole file is:\n${whole}\nChange only the parts that need it with edit_file, or, to replace all of it, call write_file again with the complete new content.`;
  return {
    output: `${path} already exists, and you have not been shown all of it, so replacing it would lose the rest. ${next}`,
    isError: true,
    summary: 'rewrite refused — not read whole',
  };
}

/** Why write_file may not replace a file with this many lines (edits.maxRewriteLines). */
function tooLongProblem(path: string, text: string, ctx: ToolContext): ToolResult | undefined {
  const limit = ctx.config.edits.maxRewriteLines;
  const lines = text.split('\n').length;
  if (limit <= 0 || lines <= limit) return;
  return {
    output: `${path} already exists (${lines} lines). Don't rewrite existing files — use edit_file with old_string and new_string to change just the parts that need changing.`,
    isError: true,
    summary: 'rewrite refused — use edit_file',
  };
}

/**
 * The file that is there under `path` without the line number at its end: `src/a.ts` for `src/a.ts:12`, a place as grep
 * and compilers print it. Undefined for any other path, and for a file that the model may not be shown (mayShow).
 */
async function fileOfPlace(path: string, ctx: ToolContext): Promise<string | undefined> {
  const file = splitLineSuffix({ path }).path;
  if (file === path || !mayShow(file, ctx)) return;
  const info = await stat(targetPath(ctx.cwd, file)).catch(() => undefined);
  return info?.isFile() ? file : undefined;
}

/** A file the edit tools can work with: one that isn't there yet, or text. */
type Usable = Exclude<Loaded, { state: 'unusable' }>;

/** What `file` holds after `content` was added to it. The model doesn't see a BOM, and mid-file it'd be a stray character. */
const withAppended = (file: Usable, content: string) =>
  file.state === 'text' ? appended(file.text, content.replace(/^\uFEFF/, '')) : content; // a new file is written as given

/** Why a write_file call can't go ahead with `file` at `abs` as it is now, or undefined when it can. */
function writeProblem(
  a: { path: string; content: string; append?: boolean },
  abs: string,
  file: Usable,
  ctx: ToolContext,
): ToolResult | undefined {
  if (file.state === 'text' && !a.append) {
    const tooLong = tooLongProblem(a.path, file.text, ctx);
    if (tooLong) return tooLong;
    // Writing what is there already loses nothing: the answer says that it is (sameContent).
    const unseen = isSameText(a.content, file.text) ? undefined : unseenProblem(a.path, abs, file.text, ctx);
    if (unseen) return unseen;
  }
  const before = file.state === 'text' ? file.text : '';
  // Judged in the file as it would be: a stub at the start of an append can belong to a function further up.
  const after = a.append ? withAppended(file, a.content) : a.content;
  const lazy = placeholderError('content', 'Write the complete content.', after, before, a.path);
  return lazy ? { output: lazy, isError: true, summary: 'placeholder rejected' } : undefined;
}

export const writeFileTool = defineTool({
  name: 'write_file',
  description:
    'Create a new file (or replace a very small one). To change an existing file use edit_file — rewriting whole files corrupts them. With append: true, adds content to the end, for writing a long new file in parts.',
  schema: z.object({
    path: z.string().describe('File path'),
    content: z.string().describe('Full file content'),
    append: z.boolean().optional().describe('Add content to the end of the file instead of replacing it'),
  }),
  risk: 'write',
  traits: traitsFor({ writesPath: 'whole', planMode: 'hidden', labelPath: true }),
  label: (a) => rel(a.path),
  // An append asks exactly as a plain write does: it changes the same file, so the same path rules apply.
  alwaysAsk: (a, ctx) => writeAskReason(ctx.cwd, resolvePath(ctx.cwd, a.path)),
  async preview(a, ctx) {
    const file = await loadShown(ctx, targetPath(ctx.cwd, a.path), a.path);
    if (file.state === 'unusable') return;
    const before = file.state === 'text' ? file.text : '';
    return previewDiff(a.path, before, a.append ? appended(before, a.content) : a.content, 40);
  },
  async refusal(a, ctx) {
    const abs = targetPath(ctx.cwd, a.path);
    const file = await load(abs, a.path);
    if (file.state === 'unusable') return { output: file.error, isError: true, summary: file.summary };
    // The content may be meant for that line alone, so this doesn't write to the file as read_file reads it.
    const placed = file.state === 'missing' ? await fileOfPlace(a.path, ctx) : undefined;
    if (placed)
      return {
        output: `${a.path} is a place in ${placed}, so no new file was made. Change ${placed} with edit_file, giving ${placed} as path.`,
        isError: true,
        summary: 'path names a line',
      };
    return writeProblem(a, abs, file, ctx);
  },
  async run(a, ctx) {
    const abs = targetPath(ctx.cwd, a.path);
    const file = await load(abs, a.path);
    const asked = sideAsked(ctx, a.path, abs);
    if (asked && !isSide(file, asked)) return changedWhileAsked(abs, a.path);
    if (file.state === 'unusable') return { output: file.error, isError: true, summary: file.summary };
    // The owner's yes to this write is not one to showing the file, which may have changed while they were asked.
    const refused = writeProblem(a, abs, file, { ...ctx, readBlocked: undefined });
    if (refused) return refused;
    if (a.append) return appendTo(ctx, abs, a.path, a.content, file);
    const before = file.state === 'text' ? file.text : null;
    // The model doesn't see the BOM, so one it writes at the start would end up doubled.
    const bomless = file.state === 'text' && file.bom ? a.content.replace(/^\uFEFF/, '') : a.content;
    // An existing CRLF file keeps its line endings; an LF or a new file is written as given.
    const content = before !== null && lineEnd(before) === '\r\n' ? asLineEnds(bomless, '\r\n') : bomless;
    const old = file.state === 'text' ? file.bytes : null;
    const bytes = encode(content, file.state === 'text' && file.bom);
    if (old?.equals(bytes)) return sameContent(a.path);
    const saved = await commit(ctx, abs, a.path, old, bytes);
    if (saved.failed) return saved.failed;
    const d = renderDiff(a.path, before ?? '', a.content, 40);
    const lines = a.content.split('\n').length;
    return {
      output: `${before === null ? 'Created' : 'Wrote'} ${a.path} (${lines} lines).${saved.note}`,
      // The diff's count, not `lines`, which counts one more for a file that ends in a newline: quail web's chip for
      // the file reads this, and it should agree with the Changes pane.
      summary: before === null ? `created, ${countOf(d.added, 'line')}` : changedLines(d),
      display: d.text,
      wrote: saved.wrote,
    };
  },
});

/**
 * An edit's summary: the lines it added and removed, a side with none left out ("+4", not "+4 -0"). Quail web reads
 * the counts back from it (editCounts in web/src/steps.ts).
 */
export function changedLines(d: { added: number; removed: number }): string {
  const sides = [d.added > 0 && chalk.green(`+${d.added}`), d.removed > 0 && chalk.red(`-${d.removed}`)];
  return sides.filter(Boolean).join(' ') || 'no lines changed';
}

/**
 * write_file with append: adds `content` to the end of the file, creating it when it is missing. Not held to
 * edits.maxRewriteLines, which guards against a rewrite losing what was there: an append keeps every existing line.
 */
async function appendTo(ctx: ToolContext, abs: string, path: string, content: string, file: Usable) {
  const before = file.state === 'text' ? file.text : '';
  const after = withAppended(file, content);
  const old = file.state === 'text' ? file.bytes : null;
  const bytes = encode(after, file.state === 'text' && file.bom);
  if (old?.equals(bytes)) return sameContent(path);
  const saved = await commit(ctx, abs, path, old, bytes);
  if (saved.failed) return saved.failed;
  const d = renderDiff(path, before, after, 40);
  const added = lineCount(after) - lineCount(before);
  const total = lineCount(after);
  return {
    output: `Appended ${added} line${added === 1 ? '' : 's'} to ${path} (now ${total} line${total === 1 ? '' : 's'}).${saved.note}`,
    summary: file.state === 'text' ? changedLines(d) : `created, ${countOf(d.added, 'line')}`,
    display: d.text,
    wrote: saved.wrote,
  };
}
