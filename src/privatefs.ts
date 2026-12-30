import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { configDir, dataDir } from './paths';

/**
 * quail's own files (the database, history, telemetry, checkpoints, caches, pastes, credentials, config) hold the
 * user's conversations and keys, so only the user may read them: files are created 0600 and directories 0700.
 * The mode is passed when a file or directory is created, so it holds whatever the umask is: a umask only removes
 * bits, and 022 or 077 leave 0600 and 0700 as they are.
 */
export const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

/** The directories quail owns: its data directory and its config directory, read when called so tests can stub them. */
function quailRoots(): string[] {
  return [dataDir(), configDir()].map((d) => resolve(d));
}

const within = (path: string, root: string) => path === root || path.startsWith(root + sep);

/**
 * Create a directory 0700, with every missing directory between it and quail's root 0700 too. Directories above
 * the root (~/.local/share, say) are created with the usual mode: they aren't quail's to lock down.
 */
export function ensurePrivateDir(dir: string): void {
  const target = resolve(dir);
  const root = quailRoots().find((r) => within(target, r)) ?? target;
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(target, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/**
 * Write a file that only the user can read, creating its directory 0700. An existing file keeps its owner's bits only.
 * The data goes to a temp file beside the target, which is then renamed over it, so a crash or a full disk never
 * leaves a half-written config or credentials file. A symlink (a dotfiles-managed config.toml) is written through:
 * its target is replaced and the link stays. `flush` has the data on the disk itself before the rename, for a file that
 * must not be empty after a power cut; it costs some milliseconds.
 */
export function writePrivateFile(
  path: string,
  data: string | Buffer,
  { flush = false }: { flush?: boolean } = {},
): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  ensurePrivateDir(dirname(target));
  // The owner's bits of an existing file are kept (a hook script stays executable); group and other never are, so a
  // file that was loosened by a sync or a copy can't expose what is written to it now.
  const fileMode = existsSync(target) ? statSync(target).mode & 0o700 : PRIVATE_FILE_MODE;
  const tmp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, data, { mode: PRIVATE_FILE_MODE, flag: 'wx', flush });
    chmodSync(tmp, fileMode);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Append to a file that only the user can read, creating it 0600 and its directory 0700. */
export function appendPrivateFile(path: string, data: string): void {
  ensurePrivateDir(dirname(path));
  appendFileSync(path, data, { mode: PRIVATE_FILE_MODE });
}

/** Removes the group and other bits; keeps the user's own (a hook script stays executable). */
function tighten(path: string, isDir: boolean, mode: number): boolean {
  if ((mode & 0o077) === 0) return false;
  chmodSync(path, isDir ? PRIVATE_DIR_MODE : mode & 0o700);
  return true;
}

/**
 * Tighten one tree: directories to 0700, files to the user's bits only. Symlinks are never followed (their target
 * may be outside quail's directories) and entries someone else owns are left alone; an entry that can't be read or
 * changed is skipped, so a stray file never stops the rest.
 */
/**
 * Whether a root is safe to sweep. QUAIL_DATA_DIR and QUAIL_CONFIG_DIR can point anywhere, and a sweep of `~` or a
 * project folder would chmod the user's own files. So only a folder that is clearly quail's is swept: never `/`, the
 * home folder or one of its parents, and only one whose name says quail or that holds quail's database or config.
 */
export function isQuailRoot(root: string): boolean {
  const r = resolve(root);
  const home = resolve(homedir());
  if (r === sep || r === home || home.startsWith(r + sep)) return false;
  if (/quail/i.test(basename(r))) return true;
  return ['quail.db', 'config.toml', SWEPT_STAMP].some((f) => existsSync(join(r, f)));
}

function tightenTree(path: string, uid: number | undefined): number {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) return 0;
  let changed = 0;
  try {
    if (tighten(path, st.isDirectory(), st.mode & 0o7777)) changed++;
  } catch {}
  if (!st.isDirectory()) return changed;
  let names: string[] = [];
  try {
    names = readdirSync(path);
  } catch {}
  for (const name of names) changed += tightenTree(join(path, name), uid);
  return changed;
}

/** Marks the one-time sweep as done. Bump the suffix to sweep again after a change to what counts as private. */
const SWEPT_STAMP = '.permissions-v1';

/**
 * Tighten files and directories that an older quail (or a umask of 022) left readable by others. quail's roots are
 * checked on every start, which is cheap; the full walk of everything inside them runs once, then a stamp in the
 * data directory skips it. Nothing outside quail's roots is touched. Returns how many entries changed.
 */
export function tightenPermissions(roots = quailRoots()): number {
  const uid = process.getuid?.();
  let changed = 0;
  const [data] = roots;
  const stamp = join(data, SWEPT_STAMP);
  if (existsSync(stamp)) {
    for (const root of roots) {
      if (!isQuailRoot(root)) continue;
      try {
        const st = lstatSync(root);
        if (!st.isSymbolicLink() && (uid === undefined || st.uid === uid) && tighten(root, true, st.mode & 0o7777))
          changed++;
      } catch {}
    }
    return changed;
  }
  for (const root of roots) if (isQuailRoot(root)) changed += tightenTree(root, uid);
  try {
    if (existsSync(data)) writePrivateFile(stamp, String(Date.now()));
  } catch {}
  return changed;
}
