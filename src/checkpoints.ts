import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { type Conflict, type FileSide, readSide } from './fileside';
import { dataDir } from './paths';
import { ensurePrivateDir, writePrivateFile } from './privatefs';

const run = promisify(execFile);

/**
 * Checkpoints live in a private "shadow" git repository per project
 * (~/.local/share/quail/checkpoints/<hash>.git) with the project as its work tree.
 * The project's own .git, index and branches are never touched.
 */
export interface Checkpoint {
  sha: string;
  label: string;
  /** Number of conversation messages when the checkpoint was taken. */
  messageCount: number;
  time: number;
  /**
   * The work tree as the turn before this one left it (see settle). What differs between it and this snapshot was
   * changed outside quail between the two turns. Unset for the first turn, or when settling failed.
   */
  settled?: string;
}

const EXCLUDES = [
  'node_modules/',
  '.git/',
  'dist/',
  'build/',
  '.next/',
  'out/',
  'target/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.cache/',
  '.turbo/',
  'coverage/',
  '*.log',
  '.DS_Store',
  '*.sqlite',
  '*.db',
  '*.db-wal',
  '*.db-shm',
  // Archives, disk images, model weights and media: big, binary, and never what a rewind is for.
  '*.zip',
  '*.tar',
  '*.tar.*',
  '*.tgz',
  '*.gz',
  '*.dmg',
  '*.iso',
  '*.gguf',
  '*.safetensors',
  '*.mp4',
  '*.mov',
  '*.mkv',
  '*.mp3',
  '*.wav',
];

/** A new file bigger than this is left out of snapshots: one would bloat the shadow repository on every turn. */
export const MAX_SNAPSHOT_FILE_BYTES = 50 * 1024 * 1024;

/** A path as a gitignore line that matches only itself: anchored, with wildcard and comment characters escaped. */
function literalPattern(path: string): string {
  return `/${path.replace(/[\\*?[\]!#]/g, '\\$&').replace(/ $/, '\\ ')}`;
}

/**
 * The shadow repository still reads the user's global git config. Signing would make every snapshot commit fail
 * when the key is locked or missing (--no-verify skips hooks, not signing), and a snapshot needs no signature.
 */
const UNSIGNED = ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];

export class Checkpoints {
  private gitDir: string;
  private ready: boolean | undefined;
  private failed = false;
  /** The tree the last turn left behind (or the checkpoint a rewind restored); undefined while a turn runs. */
  private settled?: string;
  /** The background settle in progress, which every git step waits for. */
  private settling: Promise<void> = Promise.resolve();
  private warning?: string;
  list: Checkpoint[] = [];

  constructor(private cwd: string) {
    const id = createHash('sha1').update(cwd).digest('hex').slice(0, 16);
    this.gitDir = join(dataDir(), 'checkpoints', `${id}.git`);
  }

  private git(args: string[], timeout = 20000) {
    return run('git', [...UNSIGNED, `--git-dir=${this.gitDir}`, `--work-tree=${this.cwd}`, ...args], {
      cwd: this.cwd,
      timeout,
      maxBuffer: 50_000_000,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'quail',
        GIT_AUTHOR_EMAIL: 'quail@localhost',
        GIT_COMMITTER_NAME: 'quail',
        GIT_COMMITTER_EMAIL: 'quail@localhost',
      },
    });
  }

  /**
   * Refuse to snapshot directories that are obviously not projects: home, root, and folders directly under home that
   * aren't git repositories (~/Downloads, ~/Documents, ~/Desktop), where `git add -A` would copy everything every turn.
   * A repository directly under home, like ~/project, is fine.
   */
  get eligible() {
    const home = homedir();
    if (this.cwd === home || this.cwd === '/' || this.cwd.split('/').length <= 2) return false;
    return dirname(this.cwd) !== home || existsSync(join(this.cwd, '.git'));
  }

  private async init(): Promise<boolean> {
    if (this.ready !== undefined) return this.ready;
    if (!this.eligible) return (this.ready = false);
    try {
      // HEAD, not the directory: a failed first attempt can leave the directory without a repository in it.
      if (!existsSync(join(this.gitDir, 'HEAD'))) {
        ensurePrivateDir(this.gitDir);
        // 0600 overrides the umask for everything git writes here: snapshots hold the project's files.
        await this.git(['init', '--quiet', '--shared=0600']);
        await this.git(['config', 'core.autocrlf', 'false']);
        await this.git(['config', 'gc.auto', '0']);
      }
      this.writeExcludes([]);
      return (this.ready = true);
    } catch (e) {
      // Not cached: the user may fix the git error the notice shows, and the next turn should then snapshot.
      this.fail(e);
      return false;
    }
  }

  private writeExcludes(extra: string[]) {
    writePrivateFile(join(this.gitDir, 'info', 'exclude'), [...EXCLUDES, ...extra].join('\n') + '\n');
  }

  /**
   * `git add -A`, leaving out new files over MAX_SNAPSHOT_FILE_BYTES. They are found among the untracked files git
   * would add (so excluded folders like node_modules aren't walked) and written into the exclude file first.
   */
  private async stage() {
    const { stdout } = await this.git(['ls-files', '--others', '--exclude-standard', '-z']);
    const big = stdout
      .split('\0')
      .filter(Boolean)
      .filter((f) => {
        try {
          return statSync(join(this.cwd, f)).size > MAX_SNAPSHOT_FILE_BYTES;
        } catch {
          return false;
        }
      });
    this.writeExcludes(big.map(literalPattern));
    await this.git(['add', '-A', '--ignore-errors', '.']);
  }

  /** Note the first failure for the user: without snapshots, /rewind and /retry have nothing to restore. */
  private fail(e: unknown) {
    if (this.failed) return;
    this.failed = true;
    const err = e as { stderr?: string; message?: string };
    const why = (err.stderr || err.message || String(e)).trim().split('\n')[0];
    this.warning = `Couldn't save a checkpoint, so /rewind and /retry can't restore files (git: ${why}). Fix the git error, or set checkpoints = false to stop trying.`;
  }

  /** The first snapshot failure's warning, once per session; undefined after that and while snapshots work. */
  takeWarning(): string | undefined {
    const w = this.warning;
    this.warning = undefined;
    return w;
  }

  /** Snapshot the work tree. Returns the checkpoint, or undefined if unavailable. */
  async snapshot(label: string, messageCount: number): Promise<Checkpoint | undefined> {
    await this.settling;
    if (!(await this.init())) return;
    try {
      await this.stage();
      // --allow-empty keeps one checkpoint per turn even when nothing changed.
      await this.git(['commit', '--quiet', '--allow-empty', '--no-verify', '-m', label.slice(0, 200)]);
      const { stdout } = await this.git(['rev-parse', 'HEAD']);
      const cp: Checkpoint = { sha: stdout.trim(), label, messageCount, time: Date.now(), settled: this.settled };
      this.settled = undefined; // the turn starts: quail's edits are measured from this snapshot until it settles
      this.list.push(cp);
      return cp;
    } catch (e) {
      this.fail(e);
      return;
    }
  }

  /** Files that differ between a checkpoint and the current work tree. */
  async changedSince(cp: Checkpoint): Promise<string[]> {
    await this.stage();
    const { stdout } = await this.git(['diff', '--cached', '--name-status', cp.sha]);
    return stdout.trim().split('\n').filter(Boolean);
  }

  /** The patch from a checkpoint to the current work tree (new files included). */
  async diffSince(cp: Checkpoint): Promise<string> {
    await this.stage();
    const { stdout } = await this.git(['diff', '--cached', '--no-color', '--no-ext-diff', '--find-renames', cp.sha]);
    return stdout;
  }

  /**
   * Note the work tree as quail left it at the end of a turn. Whatever differs from this later was changed by someone
   * else (an editor, a formatter, git), and a rewind asks before overwriting it. Runs in the background; every other
   * git step here waits for it, so two never race for the shadow index.
   */
  settle(): Promise<void> {
    this.settling = this.settling.then(async () => {
      if (!this.ready) return;
      try {
        await this.stage();
        this.settled = (await this.git(['write-tree'])).stdout.trim();
      } catch {
        this.settled = undefined; // the next rewind compares with the last checkpoint instead: more to ask about, not less
      }
    });
    return this.settling;
  }

  /**
   * What rewinding to `cp` would change (as changedSince lists it) and which of those paths were changed outside
   * quail since: after a turn ended, or between turns (before a later checkpoint was taken). Those are the conflicts
   * the user must see before anything is overwritten. A git failure throws, so the caller restores nothing.
   */
  async planRestore(cp: Checkpoint): Promise<{ changed: string[]; conflicts: string[] }> {
    await this.settling;
    const changed = await this.changedSince(cp);
    const rewinding = await this.names(['diff', '--cached', cp.sha]);
    const later = this.list.slice(this.list.indexOf(cp) + 1);
    const outside: string[][] = [];
    for (const k of later) if (k.settled) outside.push(await this.names(['diff', k.settled, k.sha]));
    const baseline = this.settled ?? this.list.at(-1)?.sha;
    if (baseline) outside.push(await this.names(['diff', '--cached', baseline]));
    return { changed, conflicts: rewindConflicts(rewinding, outside) };
  }

  /** For each path, what is on disk now and what rewinding to `cp` would put there. */
  async conflicts(cp: Checkpoint, paths: string[]): Promise<Conflict[]> {
    await this.settling;
    const out: Conflict[] = [];
    for (const path of paths)
      out.push({ path, now: await readSide(join(this.cwd, path)), restored: await this.sideAt(cp, path) });
    return out;
  }

  /** What `cp` holds at `path`, read from the shadow repository by mode: a file's bytes, a link's target, a folder. */
  private async sideAt(cp: Checkpoint, path: string): Promise<FileSide> {
    const { stdout } = await this.git(['--literal-pathspecs', 'ls-tree', '-z', cp.sha, '--', path]);
    const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(stdout);
    if (!entry) return { kind: 'missing' };
    const [, mode, type, oid] = entry;
    if (type === 'tree') return { kind: 'directory' };
    if (type !== 'blob') return { kind: 'other' };
    const { stdout: bytes } = await run('git', [`--git-dir=${this.gitDir}`, 'cat-file', 'blob', oid], {
      encoding: 'buffer',
      maxBuffer: 100_000_000,
      timeout: 20000,
    });
    return mode === '120000' ? { kind: 'symlink', target: bytes.toString('utf8') } : { kind: 'file', bytes };
  }

  /** The paths a diff names, renames split into a delete and an add so each side can be compared on its own. */
  private async names(diff: string[]): Promise<string[]> {
    const { stdout } = await this.git([...diff, '--name-only', '--no-renames', '-z']);
    return stdout.split('\0').filter(Boolean);
  }

  /**
   * Restore the work tree to a checkpoint, including deleting files created since. Paths in `keep` (the conflicts
   * the user chose to skip) are left exactly as they are; everything else goes back to the checkpoint.
   */
  async restore(cp: Checkpoint, opts: { keep?: string[] } = {}): Promise<string[]> {
    await this.settling;
    const changed = await this.changedSince(cp);
    // Save the current state first so a rewind can itself be undone via the shadow repo's history.
    await this.git([
      'commit',
      '--quiet',
      '--allow-empty',
      '--no-verify',
      '-m',
      `before rewind to ${cp.sha.slice(0, 8)}`,
    ]);
    const keep = new Set(opts.keep ?? []);
    if (!keep.size) await this.git(['reset', '--hard', '--quiet', cp.sha]);
    else await this.restoreExcept(cp, keep);
    // Kept files differ from the checkpoint, so measuring later changes from it keeps them flagged for a later rewind.
    this.settled = cp.sha;
    this.list = this.list.filter((c) => c.time <= cp.time);
    return changed;
  }

  /** Put every changed path but `keep` back as `cp` has it: files created since are removed, the rest checked out. */
  private async restoreExcept(cp: Checkpoint, keep: Set<string>) {
    const { stdout } = await this.git(['diff', '--cached', '--name-status', '--no-renames', '-z', cp.sha]);
    const fields = stdout.split('\0').filter(Boolean);
    const added: string[] = [];
    const back: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [status, path] = [fields[i], fields[i + 1]];
      if (keep.has(path)) continue;
      (status === 'A' ? added : back).push(path);
    }
    // --literal-pathspecs: a file named `*.txt` is that file, not every .txt file.
    for (const chunk of chunks(added)) await this.git(['--literal-pathspecs', 'rm', '-q', '-f', '--', ...chunk]);
    for (const chunk of chunks(back)) await this.git(['--literal-pathspecs', 'checkout', cp.sha, '--', ...chunk]);
  }
}

/** Paths in batches small enough for one command line. */
function chunks(paths: string[], size = 200): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < paths.length; i += size) out.push(paths.slice(i, i + size));
  return out;
}

/**
 * The paths a rewind would change (`rewinding`) that were also changed outside quail in any of the `outside`
 * stretches: those are the changes a rewind would throw away without the user having seen them. Keeps git's order.
 */
export function rewindConflicts(rewinding: string[], outside: string[][]): string[] {
  const touched = new Set(outside.flat());
  return rewinding.filter((p) => touched.has(p));
}
