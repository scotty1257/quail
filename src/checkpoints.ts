import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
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
    if (!(await this.init())) return;
    try {
      await this.stage();
      // --allow-empty keeps one checkpoint per turn even when nothing changed.
      await this.git(['commit', '--quiet', '--allow-empty', '--no-verify', '-m', label.slice(0, 200)]);
      const { stdout } = await this.git(['rev-parse', 'HEAD']);
      const cp = { sha: stdout.trim(), label, messageCount, time: Date.now() };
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

  /** Restore the work tree to a checkpoint, including deleting files created since. */
  async restore(cp: Checkpoint): Promise<string[]> {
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
    await this.git(['reset', '--hard', '--quiet', cp.sha]);
    this.list = this.list.filter((c) => c.time <= cp.time);
    return changed;
  }
}
