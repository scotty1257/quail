import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  type Stats,
  statSync,
  utimesSync,
} from 'node:fs';
import { copyFile, link, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { checkpointsDir } from '../paths';
import { ensurePrivateDir, writePrivateFile } from '../privatefs';
import { codeSpan } from '../util/mdtext';
import { nameInOneLine } from '../util/text';
import { askGit, askGitSync } from './ask';
import { type Conflict, type FileSide, isBinary, MAX_DIFF_BYTES, readSide, sameConflicts } from './fileside';
import { prepareStore, type Store, storeCommand } from './store';
import { hasAllWords, linesTakenOut, tookOneOf } from './words';

const run = promisify(execFile);

/**
 * Checkpoints live in a private "shadow" git repository per project
 * (~/.local/share/quail/checkpoints/<hash>.git) with the project as its work tree.
 * The project's own .git, index and branches are never touched.
 */
export interface Checkpoint {
  sha: string;
  label: string;
  /** A Session.position() when the checkpoint was taken: map it back with indexAt, since compaction shifts indices. */
  messageCount: number;
  time: number;
  /**
   * The work tree as the turn before this one left it (see settle). What differs between it and this snapshot was
   * changed outside quail between the two turns. Unset for the first turn, or when settling failed.
   */
  settled?: string;
  /**
   * What this snapshot did not take: what git could not add, as git named it, and files over the size limit (see
   * Checkpoints.leftOut and tooBig). They were on disk and are in no checkpoint. A rewind to here keeps whatever
   * stands under these names (#205).
   */
  leftOut?: string[];
  /**
   * The ignored files and folders on disk at this snapshot: the id of their list in the shadow repository (see
   * keepIgnored). They are in no checkpoint either, and a rewind to here keeps a new file under these names (#212).
   * Unset when git could not list them; a rewind then can't tell, and keeps every new file.
   */
  ignored?: string;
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

/** Build and dependency folders from EXCLUDES: regenerable, so deleting them loses nothing worth a rewind. */
const REGENERABLE_FOLDERS = EXCLUDES.filter((e) => e.endsWith('/') && e !== '.git/').map((e) => e.slice(0, -1));

/** The mode git gives a nested repository's entry in a tree or the index: its commit id, with none of its files. */
const GITLINK_MODE = '160000';

/** The id git gives an empty file. */
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** A new file bigger than this is left out of snapshots: one would bloat the shadow repository on every turn. */
const MAX_SNAPSHOT_FILE_BYTES = 50 * 1024 * 1024;
/** That limit as notices say it. */
const SIZE_LIMIT = '50 MB';

/**
 * How many of a project's checkpoints keep a record of the files they held (see keepHeldRecord). A record is a copy
 * of the shadow index, about 100 bytes a file; a rewind to an older checkpoint works without one, more cautiously.
 */
const HELD_RECORDS = 30;

/** How many lists of ignored paths a project keeps, those used last (see keepIgnored). Most turns share one. */
const IGNORED_LISTS = 100;

/** How many ignored files and folders are looked at before each tool call (see hiddenFiles). */
const MAX_HIDDEN_SEEN = 2000;

/** Of how many of those the text is kept in memory, and up to which size: notes and settings (see readHidden). */
const MAX_HIDDEN_TEXTS = 500;
const MAX_HIDDEN_TEXT_BYTES = 64 * 1024;

/** How often an ignored file may lose its text to a new one before quail takes it for a status file (see textsGone). */
const MAX_REWRITES = 3;

/** Up to which size a file in view is searched for the words of those. A bundle or a lock file is no place for them. */
const MAX_MERGED_BYTES = 1024 * 1024;

/**
 * How many nested repositories are asked at once, one git each. A rewind asks no more than these for uncommitted work,
 * and names the rest unasked.
 */
const MAX_REPOS_ASKED = 8;

/** A path as a gitignore line that matches only itself: anchored, with wildcard and comment characters escaped. */
function literalPattern(path: string): string {
  return `/${path.replace(/[\\*?[\]!#]/g, '\\$&').replace(/ $/, '\\ ')}`;
}

/** What beginTool hands to endTool about the project as it was before a tool call. */
interface ToolMark {
  /** The work tree as staged. */
  tree: string;
  /** When the call began (see Checkpoints.moment). */
  began: BigIntStats;
  /** What the staging before the call could not add (see Checkpoints.foundNotMade). */
  leftOut: string[];
  /** The files on disk that no snapshot has and quail did not make (see Checkpoints.hiddenFiles). */
  hidden: HiddenFiles;
  /** What the small ones of those say. */
  hiddenTexts: Map<string, HiddenText>;
}

/** From when to when a tool call ran (see Checkpoints.moment). */
interface ToolSpan {
  from: BigIntStats;
  until: BigIntStats;
}

/** Project paths of files that no snapshot has; `more` when there were too many to look at them all. */
interface HiddenFiles {
  paths: string[];
  more: boolean;
}

/** The text of an ignored file, and what tells whether it is the same still. */
interface HiddenText {
  version: string;
  text: string;
}

export class Checkpoints {
  private gitDir: string;
  private ready: boolean | undefined;
  private failed = false;
  /** The tree the last turn left behind (or the checkpoint a rewind restored); undefined while a turn runs. */
  private settled?: string;
  /**
   * While a turn runs: the work tree as quail's own tool calls left it, built from the turn's checkpoint one tool call
   * at a time (beginTool/endTool). settle() keeps this rather than the whole disk, so a file the user saved while the
   * turn ran counts as theirs and a rewind asks before overwriting it (#105).
   */
  private turnTree?: string;
  /**
   * Paths the user changed during the running turn, outside quail's tool calls (seen by beginTool). Their entries in
   * turnTree hold a marker blob no file has, so they stay conflicts at rewind time even if a later tool call edits the
   * same file: rewinding would also throw away the user's part.
   */
  private userTouched = new Set<string>();
  /**
   * Those of them that nobody but quail changed: endTool found the owner's words in them after an earlier call. When a
   * call deletes one, that is quail's doing, and the record says so.
   */
  private withOwnersWords = new Set<string>();
  /**
   * When quail's tool calls ran, in order: what was made in between is theirs (see madeByCalls). Of this session only:
   * what an earlier one made in an ignored folder reads as the owner's, which costs a question.
   */
  private calls: ToolSpan[] = [];
  /** The files those calls made that hold the owner's words all the same, by id (see madeByCalls, noteReplaced). */
  private editedOutside = new Set<string>();
  /** What the ignored files said before the last tool call (see readHidden). */
  private hiddenTexts = new Map<string, HiddenText>();
  /** How many tool calls in a row replaced the text of an ignored file, and what the last one left (see textsGone). */
  private rewrites = new Map<string, { times: number; left: string }>();
  /** Where hiddenFiles starts: the first ignored files and folders at the last snapshot, but for build folders. */
  private ignored: string[] = [];
  /**
   * Files the project's .gitignore covers that quail's file tools wrote (adoptIgnored), and which file each was before
   * that, if there was one (see identify). Snapshots carry them from then on, so /rewind brings them back; other
   * ignored files are never snapshotted (#49).
   */
  private adopted = new Map<string, string | undefined>();
  /** The files a file tool is about to replace, by path: which file each was (see recordOnDisk and noteWritten). */
  private replacing = new Map<string, string>();
  /** The files the owner wrote with /export, by project path: a hash of each as it was written (see noteExport). */
  private exports = new Map<string, string>();
  /**
   * The git work in progress. Every public step queues behind it: most of them stage (`git add -A`), and two at once
   * fight over the shadow index's lock. settle() runs in the background after a turn, so /diff or /rewind straight
   * after it would otherwise fail.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private warning?: string;
  /**
   * What the last staging could not add, as git named it: a file it can't read, a folder it can't open, a nested
   * repository with no commit or with a config it can't parse. No snapshot holds these, so canRestore answers false for
   * them.
   */
  private leftOut: string[] = [];
  /** The files the last staging left out for their size (see excludeBigFiles). In no snapshot, like `leftOut`. */
  private tooBig: string[] = [];
  /**
   * The folders the index holds as nested repositories (gitlinks), as last read from it (see noteNestedRepos). A
   * rewind names them as left alone.
   */
  private nested: string[] = [];
  /** Whether `nested` is what the index held when it was last asked; false after a reading that failed. */
  private nestedKnown = false;
  /** By kind of notice: the list the owner was last told about, and the notice waiting to be taken (see announce). */
  private told = new Map<string, string>();
  private notices = new Map<string, string>();
  /**
   * By checkpoint, the last plan of a rewind to it: the paths it would change, for the rewind touches no other
   * (restoreNow), and the last copies of the owner's files that it would leave behind.
   */
  private planned = new Map<string, { paths: Set<string>; lastCopies: LastCopies }>();
  list: Checkpoint[] = [];
  /**
   * The conversation's saved checkpoints that this folder's repository doesn't hold, as far as is known (see resume).
   * One that goes on in a worktree has the project's here, and the other way round: neither can restore the other's,
   * and saving must not lose them.
   */
  private elsewhere: Checkpoint[] = [];
  /** How many conversations this project's session has started with /clear; resume() compares it to drop a stale read. */
  private conversations = 0;

  constructor(private cwd: string) {
    const id = createHash('sha1').update(cwd).digest('hex').slice(0, 16);
    this.gitDir = join(checkpointsDir(), `${id}.git`);
  }

  private get store(): Store {
    return { gitDir: this.gitDir, project: this.cwd };
  }

  /**
   * git on the shadow repository, which starts nothing that the project or a repository in it names (see storeCommand).
   * `variables` are for this one command (a separate index for settlePath).
   */
  private async git(args: string[], timeout = 20000, variables: NodeJS.ProcessEnv = {}) {
    const { program, rest, env } = storeCommand(this.store, [`--work-tree=${this.cwd}`, ...args], {
      ...variables,
      GIT_AUTHOR_NAME: 'quail',
      GIT_AUTHOR_EMAIL: 'quail@localhost',
      GIT_COMMITTER_NAME: 'quail',
      GIT_COMMITTER_EMAIL: 'quail@localhost',
    });
    return run(program, rest, { cwd: this.cwd, timeout, maxBuffer: 50_000_000, env });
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

  /**
   * Why this folder gets no checkpoints at all and what to do about it, for the owner; undefined when it gets them
   * (see eligible). /rewind shows it in place of "No checkpoints yet", which would never stop being true here (#169).
   */
  get offReason(): string | undefined {
    if (this.eligible) return undefined;
    const underHome = dirname(this.cwd) === homedir();
    const elsewhere = this.cwd === homedir() ? 'it is your home folder' : 'it is at the top of the disk';
    const why = underHome ? 'it is directly under your home folder and is not a git repository' : elsewhere;
    const instead = underHome ? 'Run git init in it, or open a subfolder.' : 'Open a project folder instead.';
    return `Checkpoints are off in this folder: ${why}, so a snapshot would copy everything in it. /rewind and /retry can't restore files here. ${instead}`;
  }

  /** Run `f` once the git work queued before it is done; a failure is the caller's and doesn't stop the queue. */
  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    const result = this.queue.then(f);
    this.queue = result.catch(() => {});
    return result;
  }

  private async init(): Promise<boolean> {
    if (this.ready !== undefined) return this.ready;
    if (!this.eligible) return (this.ready = false);
    try {
      prepareStore(this.gitDir);
      // HEAD, not the directory: a failed first attempt can leave the directory without a repository in it.
      if (!existsSync(join(this.gitDir, 'HEAD'))) {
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
   * Bring the index up to date with the work tree. git gives up before it stages anything on a nested repository that is
   * none any more (its HEAD went, or what a linked worktree's `.git` leads to), and on one whose config it can't parse. The
   * whole project would have no checkpoints until someone repairs that one. So the rest is staged then. Of the first kind
   * the entry stays as it was. The second is left out (closedRepos), as git can't even compare its entry.
   *
   * `takesBroken` is for a snapshot and before a rewind: there the files of one that is no repository take the place of
   * its entry, as noteNestedRepos has it for one whose `.git` is gone. Around a tool call they must not. They would look
   * made in that call, and a rewind would delete what the owner had in there.
   */
  private async stage({ takesBroken = false } = {}) {
    if (takesBroken) await this.dropFilesOfRepaired();
    try {
      await this.stageAll();
    } catch (e) {
      if (!isDeath(e)) throw e;
      const nested = await this.gitlinks();
      // One that isn't there any more is no trouble to git. Below a link there is nothing left of it either, and git
      // takes no pathspec that leads through one.
      const below = nested.filter((path) => this.isBelowLink(path));
      await this.unstage(takesBroken ? nested : below);
      const held = takesBroken ? [] : nested.filter((path) => !below.includes(path) && this.onDisk(path));
      const closed = await this.closedRepos(held);
      if (!nested.length && !closed.length) throw e;
      await this.unstage(held.filter((path) => closed.includes(path)));
      await this.stageAll(
        held.filter((path) => !closed.includes(path)),
        closed,
      );
    }
  }

  /**
   * The nested repositories that stop every staging: those of the index (`held`) that git can't compare, and those that
   * it doesn't have and `git add` dies of. Each is tried by itself: git's message names one, but in words that the name
   * of a folder can forge.
   */
  private async closedRepos(held: string[]): Promise<string[]> {
    const list = ['ls-files', '--others', '--exclude-standard', '-z', ...allBut(held)];
    // Of an untracked folder git lists the files. It lists a folder, with a slash, when it is a repository.
    const others = (await this.git(list)).stdout.split('\0').filter((path) => path.endsWith('/'));
    const repos = others.map((path) => path.slice(0, -1));
    const dies = await mapLimit(repos, MAX_REPOS_ASKED, (repo) => this.addDiesOf(repo));
    return [...(await this.notComparable(held)), ...repos.filter((_, i) => dies[i])];
  }

  /**
   * Of these repositories that the index holds, those that git dies of when it compares them, wherever it was told to
   * look. `git add` also dies of one that lost its HEAD, but not when it is told to pass over it: that one can stay as
   * it is. All are asked about at once first, as one that stops git is out of the index from then on.
   */
  private async notComparable(held: string[]): Promise<string[]> {
    const compare = ['--literal-pathspecs', 'diff-files', '--ignore-submodules=dirty', '--name-only', '-z', '--'];
    const diesOf = (repos: string[]) => this.git([...compare, ...repos]).then(() => false, isDeath);
    const found: string[] = [];
    for (const repos of chunks(held)) {
      if (!(await diesOf(repos))) continue;
      const dies = await mapLimit(repos, MAX_REPOS_ASKED, (repo) => diesOf([repo]));
      found.push(...repos.filter((_, i) => dies[i]));
    }
    return found;
  }

  /**
   * Whether `git add` dies of this nested repository, which the index doesn't have. It is tried with a copy of the
   * index: a dry run locks that too.
   */
  private async addDiesOf(repo: string): Promise<boolean> {
    const index = join(this.gitDir, `closed-index-${randomUUID()}`);
    try {
      // There is none before the first staging. Without the files in it git would not look below a folder that is held by
      // its files and is a repository as well, and one in there would seem to be no trouble.
      await copyFile(join(this.gitDir, 'index'), index).catch(() => {});
      const add = ['--literal-pathspecs', 'add', '--dry-run', '--ignore-errors', '--', repo];
      await this.git(add, 20000, { GIT_INDEX_FILE: index });
      return false;
    } catch (e) {
      return isDeath(e);
    } finally {
      await rm(index, { force: true }).catch(() => {});
    }
  }

  /** The nested repositories that the index holds. */
  private async gitlinks(): Promise<string[]> {
    return gitlinkPaths((await this.git(['ls-files', '--stage', '-z'])).stdout);
  }

  /** What the index holds under these project paths. */
  private async heldUnder(paths: string[]): Promise<string[]> {
    const held: string[] = [];
    for (const chunk of chunks(paths)) {
      const { stdout } = await this.git(['--literal-pathspecs', 'ls-files', '-z', '--', ...chunk]);
      held.push(...stdout.split('\0').filter(Boolean));
    }
    return held;
  }

  /** Take these paths out of the index. */
  private async unstage(paths: string[]) {
    // update-index, not `rm --cached`: it touches the index alone and has no "staged content differs" refusal.
    for (const chunk of chunks(paths)) await this.git(['update-index', '--force-remove', '--', ...chunk]);
  }

  /**
   * The folders with a `.git` that the index holds by their files because git could not read the repository. The list is
   * kept beside the index, as another session goes on with both. None when it can't be read: then they stay as they are.
   */
  private readBroken(): string[] {
    try {
      const saved: unknown = JSON.parse(readFileSync(this.brokenFile, 'utf8'));
      return Array.isArray(saved) ? saved.filter((path) => typeof path === 'string') : [];
    } catch {
      return [];
    }
  }

  private get brokenFile(): string {
    return join(this.gitDir, 'broken.json');
  }

  /**
   * Note the broken repositories whose files are among these untracked ones, which the next add takes in. git lists the
   * files of a folder with a `.git` in two cases: it can't read that, or the index has files of the folder already. In
   * the second one it was a folder when they were taken in, and stays one here.
   */
  private async noteBroken(untracked: string[]) {
    const folders = new Set([...new Set(untracked.map((path) => dirname(path)))].flatMap(withParents));
    // The project's own.
    folders.delete('.');
    const known = this.readBroken();
    const found = [...folders].filter((path) => this.onDisk(`${path}/.git`) && !known.includes(path));
    if (!found.length) return;
    const held = await this.heldUnder(found);
    const taken = found.filter((folder) => !held.some((path) => path.startsWith(`${folder}/`)));
    if (taken.length) writePrivateFile(this.brokenFile, JSON.stringify([...known, ...taken]));
  }

  /**
   * Take the files of the broken repositories that were repaired out of the index, so that the add that follows takes
   * each by its commit again. git never exchanges files for a commit by itself, and a rewind would write and delete in a
   * repository that works. One that breaks again before the add is noted anew.
   */
  private async dropFilesOfRepaired() {
    const noted = this.readBroken();
    if (!noted.length) return;
    const there = noted.filter((path) => this.onDisk(`${path}/.git`) && !this.isBelowLink(path));
    const works = await mapLimit(there, MAX_REPOS_ASKED, (repo) => this.headOf(repo).then(Boolean, () => false));
    const repaired = there.filter((_, i) => works[i]);
    if (repaired.length) await this.unstage(await this.heldUnder(repaired));
    const left = there.filter((_, i) => !works[i]);
    if (left.length < noted.length) writePrivateFile(this.brokenFile, JSON.stringify(left));
  }

  /** Whether a folder above a project path is a link. */
  private isBelowLink(rel: string): boolean {
    return withParents(rel)
      .slice(0, -1)
      .some((folder) => this.onDisk(folder)?.isSymbolicLink());
  }

  /**
   * `git add -A`, leaving out files over MAX_SNAPSHOT_FILE_BYTES (see excludeBigFiles), the nested repositories `kept`,
   * whose entries stay as they are, and the `closed` ones, which have none and are named as left out.
   */
  private async stageAll(kept: string[] = [], closed: string[] = []) {
    const paths = allBut([...kept, ...closed]);
    const untracked = await this.excludeBigFiles(paths);
    await this.noteBroken(untracked);
    const skipped = await this.add(['add', '-A', '--ignore-errors', ...paths], ['--exclude-standard']);
    await this.dropOldSpellings(untracked);
    const adopted = [...this.adopted.keys()].filter((p) => existsSync(join(this.cwd, p)) && this.gitCanAdd(p));
    // Adopted files are ignored ones, so they are listed by name, without the ignore rules.
    for (const chunk of chunks(adopted)) {
      const add = ['--literal-pathspecs', 'add', '-f', '--ignore-errors', '--', ...chunk];
      skipped.push(...(await this.add(add, ['--', ...chunk])));
    }
    this.noteLeftOut([...skipped, ...closed.map((path) => `${path}/`)]);
  }

  /**
   * Keep files over MAX_SNAPSHOT_FILE_BYTES out of the next `git add`: write them into the exclude file, and take
   * out of the index one it holds that has grown past the limit. They are found among what git would add, the
   * untracked files and the changed tracked ones, so excluded folders like node_modules aren't walked.
   *
   * The exclude file is first written without them: it also rules the listing, and a file it already hides would
   * be missing from the list that rebuilds it, so the second staging took the file after all (#206).
   *
   * `paths` are the words for what git is to look at. Returns the untracked paths of that listing, big files included.
   */
  private async excludeBigFiles(paths: string[]): Promise<string[]> {
    this.writeExcludes([]);
    const list = ['ls-files', '--others', '--modified', '--exclude-standard', '-t', '-z', ...paths];
    const { stdout } = await this.git(list);
    // `-t` tags each path: `?` untracked, `C` tracked and changed.
    const listed = stdout
      .split('\0')
      .filter(Boolean)
      .map((entry) => ({ tracked: entry[0] !== '?', path: entry.slice(2) }));
    const big = listed.filter((f) => {
      try {
        return statSync(join(this.cwd, f.path)).size > MAX_SNAPSHOT_FILE_BYTES;
      } catch {
        return false;
      }
    });
    await this.unstage(big.filter((f) => f.tracked).map((f) => f.path));
    this.tooBig = [...new Set(big.map((f) => f.path))].sort();
    this.writeExcludes(this.tooBig.map(literalPattern));
    this.announce('too big', this.tooBig, tooBigNotice);
    return listed.filter((f) => !f.tracked).map((f) => f.path);
  }

  /**
   * Take out of the index the old name of each of these `added` paths that is a file renamed by case only. The Mac's
   * file system finds the file under both names, and git knows that for ASCII letters alone: after `Ärger.md` became
   * `ärger.md` it holds both, and a rewind that deletes the new name deletes the only file there is (#363). Returns
   * whether it took any out. The index is only listed when one of the paths has a letter beyond ASCII.
   *
   * A name that differs from the disk's in ASCII letters alone stays: git never adds the new one beside it, so it is
   * the only entry the file has.
   */
  private async dropOldSpellings(added: string[]): Promise<boolean> {
    const keys = new Set(added.filter((path) => /[^\x00-\x7f]/.test(path)).map(foldedKey));
    if (!keys.size) return false;
    const held = (await this.git(['ls-files', '-z'])).stdout.split('\0');
    const listings: Listings = new Map();
    const old = held.filter((path) => {
      const spelled = keys.has(foldedKey(path)) ? this.diskSpelling(path, listings) : undefined;
      return spelled !== undefined && asciiLower(spelled) !== asciiLower(path);
    });
    await this.unstage(old);
    return old.length > 0;
  }

  /**
   * A project path with the upper and lower case the disk has: `README.md` also opens Readme.md on the Mac. A name
   * that differs only in Unicode form is left as given. Undefined when nothing is there. `listings` keeps the
   * folders read, so that many paths of one folder list it once.
   */
  private diskSpelling(path: string, listings: Listings): string | undefined {
    const spelled: string[] = [];
    for (const part of path.split('/')) {
      const folder = spelled.join('/');
      const alike = this.listing(folder, listings).get(foldedKey(part)) ?? [];
      const nfc = part.normalize('NFC');
      if (alike.some((name) => name.normalize('NFC') === nfc)) {
        spelled.push(part);
        continue;
      }
      // Names the disk tells apart can share a key (`ı` and `i` both become `I`): it is the one this path opens.
      const inFolder = (name: string) => [...spelled, name].join('/');
      const name = alike.find((name) => this.isOneFile(inFolder(name), inFolder(part)));
      if (name === undefined) return undefined;
      spelled.push(name);
    }
    return spelled.join('/');
  }

  /** The names in a project folder by their foldedKey, read once into `listings`; none when it can't be read. */
  private listing(folder: string, listings: Listings): Map<string, string[]> {
    const read = listings.get(folder);
    if (read) return read;
    let names: string[] = [];
    try {
      names = readdirSync(join(this.cwd, folder));
    } catch {
      // not a folder, or closed: nothing in it can be spelled
    }
    const byKey = byFoldedKey(names);
    listings.set(folder, byKey);
    return byKey;
  }

  /** Whether two project paths are two spellings of one file or folder on disk. */
  private isOneFile(a: string, b: string): boolean {
    try {
      return this.identify(a).id === this.identify(b).id;
    } catch {
      return false;
    }
  }

  /**
   * `git add --ignore-errors`, returning the paths it left out. With that flag git stages everything it can and
   * still exits 1 when it had to skip a file: one it can't read, or a nested repository with no commit yet. That is
   * a snapshot without those files, not a failed one; treating it as failed left such a project with no checkpoints
   * at all (#183). Anything else (a locked index, a timeout) still throws.
   *
   * It also throws when a skipped file is one the index already holds. Its staged copy is then an older one, and a
   * snapshot built from it would call the file restorable and let a rewind write the old copy over the newer one.
   *
   * `others` are the `git ls-files` arguments that list the untracked files this add was asked to take.
   */
  private async add(args: string[], others: string[]): Promise<string[]> {
    let stderr: string;
    try {
      stderr = (await this.git(args)).stderr;
    } catch (e) {
      if (!skippedFilesOnly(e) || (await this.holdsStaleCopy())) throw e;
      stderr = (e as { stderr?: string }).stderr ?? '';
    }
    return this.leftOutBy(stderr, others);
  }

  /**
   * What an add left out, given what it wrote to stderr. git's messages say that something was skipped; they are
   * not trusted for what: a file name is part of the message, and one holding a quote and a line break writes a
   * second message that names a file git added without trouble. So:
   * - a file or a repository with no commit is named when git still lists it as untracked after the add, under
   *   exactly the name the message gives ("unable to index file");
   * - a folder git could not open ("could not open directory", a warning; the add still succeeds) is named when it
   *   really can't be listed. Folders keep git's trailing slash.
   */
  private async leftOutBy(stderr: string, others: string[]): Promise<string[]> {
    const names = unopenedFolders(stderr).filter((folder) => isClosedFolder(join(this.cwd, folder)));
    if (!stderr.includes(NOT_INDEXED)) return names;
    const { stdout } = await this.git(['--literal-pathspecs', 'ls-files', '--others', '-z', ...others]);
    const untracked = stdout.split('\0').filter(Boolean);
    // A file made since the add is untracked too; the message, with the name as git prints it, tells them apart.
    return [...names, ...untracked.filter((path) => stderr.includes(`${NOT_INDEXED}'${asGitPrints(path)}'\n`))];
  }

  /**
   * After an add that skipped files: whether the index holds a file whose content on disk it could not take. Such a
   * path shows in `git diff-files`; staging it once more tells a file git still can't read from one that merely
   * changed in the moment between the two commands (a log a running server writes).
   *
   * An entry for a nested repository is no copy of a file: nothing is restored from it, so an old one does no harm. git
   * can't bring it up to date when the repository was made anew with hashes of another kind (sha256).
   */
  private async holdsStaleCopy(): Promise<boolean> {
    const diff = ['diff-files', '--raw', '--no-renames', '--ignore-submodules=dirty', '-z'];
    const changes = rawChanges((await this.git(diff)).stdout);
    const stale = changes.filter((c) => c.was !== GITLINK_MODE).map((c) => c.path);
    try {
      for (const chunk of chunks(stale))
        await this.git(['--literal-pathspecs', 'add', '--ignore-errors', '--', ...chunk]);
      return false;
    } catch {
      return true;
    }
  }

  /** Remember what the last staging left out, and tell the owner the first time a list is seen. */
  private noteLeftOut(skipped: string[]) {
    this.leftOut = [...new Set(skipped)].sort();
    this.announce('left out', this.leftOut, leftOutNotice);
  }

  /**
   * Queue a notice about `paths` for the owner, unless this same list was the last one announced under `kind`.
   * Staging runs before and after every tool call and a snapshot every turn: the same paths are announced once.
   */
  private announce(kind: string, paths: string[], notice: (paths: string[]) => string) {
    const key = paths.join('\0');
    if (!paths.length || key === this.told.get(kind)) return;
    this.told.set(kind, key);
    this.notices.set(kind, notice(paths));
  }

  /**
   * Read which folders the index holds as nested repositories, and tell the owner (#191): /rewind restores nothing
   * inside them, and nothing else says so. Run at every snapshot and before a rewind is planned.
   *
   * An entry whose folder is no git repository any more is taken out first, and all is staged once more (#192). `git add
   * -A` never does this by itself: once `.git` is removed, or the repository is moved away and a plain folder takes its
   * place, the index keeps the gitlink, every later snapshot holds the folder as one commit id, and its files are in no
   * checkpoint. All, and not the old name: the folder may have another one now, or be in a repository above it. That is
   * not done at the staging around each tool call. There the owner's change would be one path turning into a folder of
   * them, which the turn's record can't take (see markUserChanges), and the rest of the turn would go unattributed.
   * Until then the stale entry does no harm: canRestore answers no for the folder and a rewind leaves alone whatever is
   * a gitlink.
   *
   * When the list can't be read, that is no failure of the snapshot: it stays as it was and is marked unknown. What
   * reads the list is safe without it: canRestore answers no until it is read again, and a rewind leaves alone whatever
   * git reports as a gitlink. But it throws when a folder was taken out of the index and its files could not be staged:
   * the snapshot would be without them, and a rewind to it would delete them.
   */
  private async noteNestedRepos() {
    this.nestedKnown = false;
    const read = () => this.gitlinks().catch(() => undefined);
    let nested = await read();
    const stale = nested?.filter((path) => !existsSync(join(this.cwd, path, '.git'))) ?? [];
    if (stale.length) {
      await this.unstage(stale);
      await this.stage({ takesBroken: true });
      nested = await read();
    }
    if (!nested) return;
    this.nested = nested.sort();
    this.nestedKnown = true;
    this.announce('nested', this.nested, nestedRepoNotice);
  }

  /** Where the record of the files a checkpoint held is kept. By time, not sha: adoptIgnored amends the commit. */
  private heldRecord(cp: Checkpoint): string {
    return join(this.gitDir, 'held', `${cp.time}.index`);
  }

  /**
   * Keep the shadow index as it is right after a snapshot's commit: it names every file the checkpoint holds and the
   * inode each had. A rewind reads it to tell a file the checkpoint holds under another name (quail renamed it) from
   * one the checkpoint never held (see heldInodes). A hard link, not a copy: git replaces its index by rename and
   * never writes into it, so this costs nothing until the next staging. Without a record a rewind keeps more.
   */
  private async keepHeldRecord(cp: Checkpoint) {
    try {
      const dir = join(this.gitDir, 'held');
      ensurePrivateDir(dir);
      await link(join(this.gitDir, 'index'), this.heldRecord(cp));
      const records = (await readdir(dir)).filter((name) => /^\d+\.index$/.test(name));
      const oldest = records.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10)).slice(0, -HELD_RECORDS);
      await Promise.all(oldest.map((name) => rm(join(dir, name), { force: true })));
    } catch {
      // no record for this checkpoint
    }
  }

  /**
   * The inodes of the files a checkpoint held when it was taken, as git's index stores them (the low 32 bits), or
   * undefined when there is no record or it can't be read in full.
   */
  private async heldInodes(cp: Checkpoint): Promise<Set<number> | undefined> {
    const record = this.heldRecord(cp);
    if (!existsSync(record)) return undefined;
    try {
      const { stdout } = await this.git(['ls-files', '--debug', '-z'], 20000, { GIT_INDEX_FILE: record });
      // `name NUL`, then five indented lines about the entry, then the next name.
      const entries = stdout.split('\0').slice(1);
      const inodes = new Set<number>();
      for (const [i, entry] of entries.entries()) {
        const m = /^ {2}ctime: \d+:\d+\n {2}mtime: \d+:\d+\n {2}dev: \d+\tino: (\d+)\n/.exec(entry);
        if (m) inodes.add(Number(m[1]));
        else if (i < entries.length - 1 || entry !== '') return undefined;
      }
      return inodes;
    } catch {
      return undefined;
    }
  }

  /** Where a list of ignored paths is kept (see keepIgnored). */
  private ignoredList(id: string): string {
    return join(this.gitDir, 'ignored', id);
  }

  /**
   * List the ignored paths on disk now, and keep the list for a rewind to the snapshot being taken. A folder that is
   * ignored as a whole is listed by its name alone (`node_modules/`), so git does not walk it and the list stays
   * short. Returns the list's id, the hash of its content: the list rarely changes between turns, so it is written
   * once rather than saved with every checkpoint. A damaged one is written again. Undefined when it could not be
   * listed or written.
   */
  private async keepIgnored(): Promise<string | undefined> {
    try {
      const args = ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'];
      const { stdout } = await this.git(args);
      const names = stdout.split('\0').filter(Boolean);
      const shown = names.map((name) => name.replace(/\/$/, '')).filter((path) => !isRegenerable(path));
      this.ignored = shown.slice(0, MAX_HIDDEN_SEEN + 1);
      const id = createHash('sha1').update(stdout).digest('hex');
      const file = this.ignoredList(id);
      if (existsSync(file) && readFileSync(file, 'utf8') === stdout) utimesSync(file, new Date(), new Date());
      else {
        writePrivateFile(file, stdout);
        await this.dropOldLists();
      }
      return id;
    } catch {
      return undefined;
    }
  }

  /** Delete the lists of ignored paths beyond IGNORED_LISTS. A rewind to a checkpoint without its list keeps more. */
  private async dropOldLists() {
    try {
      const names = await readdir(this.ignoredList(''));
      const used = new Map(names.map((name) => [name, statSync(this.ignoredList(name)).mtimeMs]));
      const old = names.sort((a, b) => (used.get(b) ?? 0) - (used.get(a) ?? 0)).slice(IGNORED_LISTS);
      await Promise.all(old.map((name) => rm(this.ignoredList(name), { force: true })));
    } catch {
      // another session on the project deleted one first: the next new list tries again
    }
  }

  /** The ignored paths recorded with a checkpoint, as isUnderAny takes them; undefined when that can't be read. */
  private readIgnored(cp: Checkpoint): Set<string> | undefined {
    if (!cp.ignored) return undefined;
    try {
      const list = readFileSync(this.ignoredList(cp.ignored), 'utf8');
      if (createHash('sha1').update(list).digest('hex') !== cp.ignored) return undefined;
      const names = list.split('\0').filter(Boolean);
      // git also lists a folder that merely holds nothing but ignored files, with those files right after it. The
      // folder itself is not ignored, so a new file in it was made since.
      const ignored = names.filter((name, i) => !(name.endsWith('/') && names[i + 1]?.startsWith(name)));
      return new Set(ignored.map(nameKey));
    } catch {
      return undefined;
    }
  }

  /**
   * Of these paths, the ones the project ignored when the checkpoint was taken: git checks them against the
   * .gitignore files the checkpoint holds, written out into an empty folder. It costs nothing until a rewind, and it
   * covers names the list of keepIgnored can't have, since nothing stood under them yet (#363). All of the paths
   * when git can't say.
   */
  private async ignoredThen(cp: Checkpoint, paths: string[]): Promise<string[]> {
    if (!paths.length) return [];
    let dir: string | undefined;
    try {
      const { stdout } = await this.git(['ls-tree', '-r', '--name-only', '-z', cp.sha]);
      const rules = stdout.split('\0').filter((name) => /(^|\/)\.gitignore$/.test(name));
      dir = mkdtempSync(join(this.gitDir, 'rules-'));
      const own = { GIT_INDEX_FILE: join(dir, 'index') };
      for (const chunk of chunks(rules)) {
        const checkout = ['-C', dir, `--work-tree=${dir}`, '--literal-pathspecs', 'checkout', cp.sha, '--', ...chunk];
        await this.git(checkout, 20000, own);
      }
      const args = [`--work-tree=${dir}`, 'check-ignore', '--no-index', '--stdin', '-z'];
      const { program, rest, env } = storeCommand(this.store, args);
      const check = spawnSync(program, rest, {
        cwd: dir,
        // The `./` keeps git from reading a name that starts with `:` as pathspec magic.
        input: paths.map((path) => `./${path}\0`).join(''),
        timeout: 20000,
        encoding: 'utf8',
        maxBuffer: 50_000_000,
        env,
      });
      // It exits 1 when none of them is ignored.
      if (check.error || check.stderr || (check.status !== 0 && check.status !== 1)) return paths;
      const ignored = check.stdout.split('\0').filter(Boolean);
      return ignored.map((path) => path.slice(2));
    } catch {
      return paths;
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Where the paths quail's file tools replaced are recorded (see readReplaced), shared by every conversation. */
  private get replacedFile(): string {
    return join(this.gitDir, 'replaced.json');
  }

  /**
   * The files that were on disk before one of quail's file tools replaced them: by path, the spans of time one is
   * known to have been there. A file tool writes by rename, so the new file's creation time no longer shows that it
   * is older than a checkpoint which does not hold it, and a rewind there would delete it as made since (#222).
   * Undefined when the record is there and can't be read.
   */
  private readReplaced(): Map<string, Span[]> | undefined {
    try {
      const saved = JSON.parse(readFileSync(this.replacedFile, 'utf8')) as Record<string, Span[]>;
      const entries = Object.entries(saved);
      return entries.every(([, spans]) => Array.isArray(spans) && spans.every(isSpan)) ? new Map(entries) : undefined;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Map() : undefined;
    }
  }

  private writeReplaced(record: Map<string, Span[]>) {
    writePrivateFile(this.replacedFile, JSON.stringify(Object.fromEntries(record)));
  }

  /** What tells the file now at `rel` from any other, and when it was made. Throws when there is none. */
  private identify(rel: string) {
    const st = lstatSync(join(this.cwd, rel), { bigint: true });
    return {
      id: `${st.ino}:${st.birthtimeNs}`,
      born: Number(st.birthtimeNs) / 1e6,
      // As git's index stores it (see heldInodes).
      inode: Number(BigInt.asUintN(32, st.ino)),
    };
  }

  /**
   * Add to the record that the file now at `rel` has been there since `from` (its creation, unless given). It
   * lengthens a span only when that span last saw this very file: after a delete and a new file of the same name a
   * new span starts, so the record never claims the gap. An unreadable record is left as it is.
   */
  private recordOnDisk(rel: string, from?: number) {
    const file = this.identify(rel);
    this.replacing.set(rel, file.id);
    const record = this.readReplaced();
    if (!record) return;
    const key = replacedKey(rel);
    const spans = record.get(key) ?? [];
    let span = spans.find((s) => s.seen === file.id);
    if (!span) {
      span = { from: file.born, until: 0, inode: file.inode, seen: file.id };
      spans.push(span);
    }
    span.from = Math.min(span.from, from ?? span.from);
    span.until = Date.now();
    this.writeReplaced(record.set(key, spans));
  }

  /** Before a file tool replaces the file at `rel`, if there is one: record it. */
  private noteOnDisk(rel: string) {
    this.replacing.delete(rel);
    try {
      this.recordOnDisk(rel);
    } catch {
      // no file there yet, or the record can't be written
    }
  }

  /**
   * Call after a file tool's write (and whatever checks and hooks rewrote the file), so that the next write knows the
   * file it finds as the one this left.
   */
  noteWritten(abs: string): Promise<void> {
    return this.exclusive(async () => {
      const rel = projectPath(this.cwd, abs);
      const before = rel && this.replacing.get(rel);
      if (!rel || !before) return; // nothing was there before the write: the next one starts a span of its own
      this.replacing.delete(rel);
      try {
        const record = this.readReplaced();
        const span = record?.get(replacedKey(rel))?.find((s) => s.seen === before);
        if (!record || !span) return;
        span.seen = this.identify(rel).id;
        this.writeReplaced(record);
      } catch {
        // gone again, or the record can't be written: the next write starts a new span
      }
    });
  }

  /**
   * Call before one of quail's file tools writes `abs`. When the project ignores that file, it joins the snapshots
   * from now on, and the turn's checkpoint is amended to hold it as it is now (or to know it was absent), so /rewind
   * restores or removes it like any other file. Build folders and files over the snapshot size cap stay out.
   *
   * Earlier checkpoints do not hold an ignored file that was already there, and what it held then is not known: a
   * rewind to one of those keeps it as it is (see readReplaced).
   */
  adoptIgnored(abs: string): Promise<void> {
    return this.exclusive(async () => {
      const rel = projectPath(this.cwd, abs);
      const cp = this.list.at(-1);
      const base = this.turnTree;
      if (!this.ready || !rel || this.disposable(rel)) return;
      this.noteOnDisk(rel);
      // After a failed snapshot the last checkpoint is another turn's: it is not amended with what is there now.
      if (!cp || !base || this.failed || this.adopted.has(rel)) return;
      if (!this.gitCanAdd(rel)) return;
      try {
        if ((await this.git(['--literal-pathspecs', 'ls-files', '-z', '--', rel])).stdout) return; // already held
        await this.git(['check-ignore', '-q', '--no-index', '--', rel]); // throws if not ignored
      } catch {
        return;
      }
      const full = join(this.cwd, rel);
      if (existsSync(full) && statSync(full).size > MAX_SNAPSHOT_FILE_BYTES) return;
      if (!existsSync(full)) {
        this.adopted.set(rel, undefined); // absent at the checkpoint: once written, a rewind removes it
        return;
      }
      try {
        this.recordOnDisk(rel, 0); // ignored, so it may have been there at any earlier checkpoint
        this.adopted.set(rel, this.identify(rel).id);
      } catch {
        return; // not adopted: a file no snapshot holds is one no rewind touches
      }
      const env = { GIT_INDEX_FILE: join(this.gitDir, `turn-index-${process.pid}`) };
      try {
        if ((await this.git(['rev-parse', 'HEAD'])).stdout.trim() !== cp.sha) return;
        await this.git(['--literal-pathspecs', 'add', '-f', '--', rel]);
        const { stdout } = await this.git(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', rel]);
        const m = /^(\d+) ([0-9a-f]+) 0\t/.exec(stdout);
        if (!m) return;
        const entry = `${m[1]},${m[2]},${rel}`;
        cp.sha = await this.amended(cp.sha, await this.treeWith(cp.sha, entry, env));
        const tree = await this.treeWith(base, entry, env);
        if (this.turnTree === base) this.turnTree = tree;
      } catch {
        // not held: this file stays out of the rewind, as ignored files always were
      } finally {
        await rm(env.GIT_INDEX_FILE, { force: true }).catch(() => {});
      }
    });
  }

  /** The tree of a commit or tree, with one file more (`mode,id,path`). `env` names the index file to make it in. */
  private async treeWith(treeish: string, entry: string, env: NodeJS.ProcessEnv): Promise<string> {
    await this.git(['read-tree', treeish], 20000, env);
    await this.git(['update-index', '--add', '--cacheinfo', entry], 20000, env);
    return (await this.git(['write-tree'], 20000, env)).stdout.trim();
  }

  /**
   * Put a commit of `tree` in the place of the one HEAD is at, `sha`, with the same message and parents, and answer
   * with its id. Not `git commit --amend`: that takes the project's index, which holds what changed since `sha` was
   * committed, and would make those changes part of the checkpoint (#521).
   */
  private async amended(sha: string, tree: string): Promise<string> {
    const [parents, ...message] = (await this.git(['log', '-1', '--format=%P%n%B', sha])).stdout.split('\n');
    const onto = parents ? parents.split(' ').flatMap((parent) => ['-p', parent]) : [];
    const args = ['commit-tree', tree, ...onto, '-m', message.join('\n').trim()];
    const commit = (await this.git(args)).stdout.trim();
    await this.git(['update-ref', 'HEAD', commit, sha]);
    return commit;
  }

  /**
   * Note the first failure for the user: without snapshots, /rewind and /retry have nothing to restore. `failed`
   * lasts until a snapshot succeeds (see recover), and canRestore answers no meanwhile.
   */
  private fail(e: unknown) {
    if (this.failed) return;
    this.failed = true;
    // git can't run in a folder that isn't there, and its error (`spawn git ENOENT`) reads as if git were missing.
    if (!existsSync(this.cwd)) {
      this.warning = `Couldn't save a checkpoint because the folder ${this.cwd} is gone, so /rewind and /retry can't restore files. Put it back, or start a conversation in another folder.`;
      return;
    }
    const err = e as { stderr?: string; message?: string };
    const why = (err.stderr || err.message || String(e)).trim().split('\n')[0];
    this.warning = `Couldn't save a checkpoint, so /rewind and /retry can't restore files (git: ${why}). Fix the git error, or set checkpoints = false to stop trying.`;
  }

  /**
   * A snapshot succeeded after one failed: say so once, and let canRestore answer again. The new checkpoint holds the
   * project as it is now, so nothing about the failed turns is taken on trust. A later failure is reported afresh.
   */
  private recover() {
    if (!this.failed) return;
    this.failed = false;
    this.notices.set('recovered', 'Checkpoints are working again.');
  }

  /**
   * What the owner should hear, once: a snapshot failure (the first, or the first since snapshots last worked), or
   * else that they work again and what they don't hold (files git could not add, nested repositories; once per list,
   * see announce), one notice per line. Undefined when there is nothing new to say.
   */
  takeWarning(): string | undefined {
    if (this.warning) {
      const w = this.warning;
      this.warning = undefined;
      return w;
    }
    const waiting = [...this.notices.values()].join('\n');
    this.notices.clear();
    return waiting || undefined;
  }

  /**
   * Take over the checkpoints a resumed session saved (#42). Those whose commits aren't here are only kept to be saved
   * again (elsewhere). So are all of them until that is known: the conversation can be saved before, when quail quits
   * right away, and it stays unknown where there is no repository (a folder without checkpoints, git missing).
   *
   * Only git can say that one isn't here. A git that was stopped, or did not start, says nothing, and the checkpoint
   * stays: if it isn't here after all, a rewind past it fails and changes nothing. The one after a checkpoint that went
   * loses its `settled`, which is measured from the one that went: what the owner changed before that turn would count
   * as quail's.
   *
   * The settled tree is not carried over: what changed since the last saved turn is compared with that turn's
   * snapshot, so edits made while the session was closed are conflicts, never casualties.
   */
  resume(saved: Checkpoint[]): Promise<void> {
    const conversation = this.conversations;
    const all = saved.map((cp) => ({ ...cp }));
    this.elsewhere = all;
    return this.exclusive(async () => {
      if (!all.length || !(await this.init())) return;
      const kept: Checkpoint[] = [];
      const elsewhere: Checkpoint[] = [];
      for (const [i, cp] of all.entries()) {
        // In the repository of another folder, or gone with one that housekeeping removed.
        const isAway = await this.git(['cat-file', '-e', `${cp.sha}^{commit}`]).then(() => false, isDeath);
        if (isAway) elsewhere.push(cp);
        else kept.push(i > 0 && elsewhere.includes(all[i - 1]) ? { ...cp, settled: undefined } : cp);
      }
      // /clear came while the list was being read: these belong to the conversation it replaced.
      if (conversation !== this.conversations) return;
      this.list = kept;
      this.elsewhere = elsewhere;
      this.settled = undefined;
      this.turnTree = undefined;
    });
  }

  /**
   * /clear began a new conversation in this project: its checkpoint list starts empty, so /rewind offers only its own
   * turns and the saved row holds only them (#215). Only the list is conversation state. The settled tree is the disk
   * as the last turn left it, which stays true however the conversation changed, and the commits and held records the
   * old checkpoints name stay where they are for the cleared conversation, if it was saved, to rewind to.
   */
  startConversation(): void {
    this.conversations += 1; // a resume still reading the old conversation's list must not write it back (resume)
    this.list = [];
    this.elsewhere = [];
  }

  /** The checkpoints to save with the conversation: the ones to rewind to here, and those of other folders. */
  get saved(): Checkpoint[] {
    return this.elsewhere.length ? [...this.elsewhere, ...this.list] : this.list;
  }

  /** Resolves once the git work queued so far (a resume, a settle) is done. */
  idle(): Promise<void> {
    return this.exclusive(async () => {});
  }

  /** Snapshot the work tree. Returns the checkpoint, or undefined if unavailable. */
  snapshot(label: string, messageCount: number): Promise<Checkpoint | undefined> {
    return this.exclusive(() => this.snapshotNow(label, messageCount));
  }

  /**
   * Housekeeping deletes the repository of a project that has been idle for checkpointDays, and it can do so while a
   * session on that project is still open. A repository that is gone is rebuilt, and its checkpoints (their commits
   * went with it) are forgotten, so the next snapshot starts over instead of failing with "not a git repository".
   */
  private forgetRepoIfRemoved() {
    if (this.ready === undefined || existsSync(join(this.gitDir, 'HEAD'))) return;
    this.ready = undefined;
    this.settled = undefined;
    this.turnTree = undefined;
    this.list = [];
  }

  private async snapshotNow(label: string, messageCount: number): Promise<Checkpoint | undefined> {
    this.forgetRepoIfRemoved();
    // Said once, at the first turn: files change here with nothing to rewind to.
    this.announce('off', this.eligible ? [] : [this.cwd], () => this.offReason ?? '');
    if (!(await this.init())) return;
    try {
      await this.stage({ takesBroken: true });
      await this.noteNestedRepos();
      // --allow-empty keeps one checkpoint per turn even when nothing changed.
      await this.git(['commit', '--quiet', '--allow-empty', '--no-verify', '-m', label.slice(0, 200)]);
      const { stdout } = await this.git(['rev-parse', 'HEAD']);
      const cp: Checkpoint = { sha: stdout.trim(), label, messageCount, time: Date.now(), settled: this.settled };
      if (this.leftOut.length || this.tooBig.length) cp.leftOut = [...this.leftOut, ...this.tooBig];
      cp.ignored = await this.keepIgnored();
      await this.keepHeldRecord(cp);
      const tree = (await this.git(['rev-parse', `${cp.sha}^{tree}`])).stdout.trim();
      this.settled = undefined; // the turn starts: quail's edits are measured from this snapshot until it settles
      this.turnTree = tree;
      this.userTouched.clear();
      this.withOwnersWords.clear();
      this.planned.clear();
      this.list.push(cp);
      this.recover();
      return cp;
    } catch (e) {
      // The turn has no checkpoint, so it goes on with the record of the turn before: what the owner changes in it
      // still shows as theirs when a rewind goes past it (#494).
      this.turnTree = this.settled;
      this.settled = undefined;
      this.fail(e);
      return;
    }
  }

  /**
   * Call before a tool call that can change files (a file tool, run_command, a subagent) and hand the result to
   * endTool afterwards: what changed on disk in between is counted as quail's. Undefined when there is no turn to
   * attribute to, and endTool then does nothing.
   */
  beginTool(): Promise<ToolMark | undefined> {
    return this.exclusive(async () => {
      if (!this.ready || !this.turnTree) return;
      try {
        await this.stage();
        const tree = (await this.git(['write-tree'])).stdout.trim();
        await this.markUserChanges(tree);
        const hidden = this.hiddenFiles();
        this.hiddenTexts = await this.readHidden(hidden.paths);
        // The moment last: what the owner saves while quail reads those is not the call's.
        return { tree, leftOut: this.leftOut, hidden, hiddenTexts: this.hiddenTexts, began: this.moment() };
      } catch {
        return; // unattributed: the call's changes look like the user's, so a rewind asks about them
      }
    });
  }

  /**
   * Record the paths that differ between quail's record of the turn and the disk `now` as the user's: something other
   * than a tool call changed them. Their record entries become a marker blob, and endTool won't count them as quail's.
   */
  private async markUserChanges(now: string): Promise<void> {
    const base = this.turnTree;
    if (!base) return;
    const fresh = (await this.names([base, now])).filter((p) => !this.userTouched.has(p));
    if (!fresh.length) return;
    const marker = await this.markerBlob();
    const env = { GIT_INDEX_FILE: join(this.gitDir, `user-index-${process.pid}`) };
    try {
      await this.git(['read-tree', base], 20000, env);
      for (const chunk of chunks(fresh.map((p) => `100644,${marker},${p}`)))
        await this.git(['update-index', '--add', ...chunk.flatMap((c) => ['--cacheinfo', c])], 20000, env);
      const tree = (await this.git(['write-tree'], 20000, env)).stdout.trim();
      if (this.turnTree === base) {
        this.turnTree = tree;
        for (const p of fresh) this.userTouched.add(p);
      }
    } finally {
      await rm(env.GIT_INDEX_FILE, { force: true }).catch(() => {});
    }
  }

  /** A blob whose content no project file has, written once into the shadow repo (see userTouched). */
  private async markerBlob(): Promise<string> {
    const file = join(this.gitDir, 'user-change-marker');
    if (!existsSync(file))
      await writeFile(file, `quail: changed outside a tool call ${randomUUID()}\n`, { mode: 0o600 });
    return (await this.git(['hash-object', '-w', '--', file])).stdout.trim();
  }

  /** Now, as the creation of a file is compared with it (see madeOrder): what the disk says of a folder made now. */
  private moment(): BigIntStats {
    const dir = mkdtempSync(join(this.gitDir, 'moment-'));
    try {
      return lstatSync(dir, { bigint: true });
    } finally {
      rmdirSync(dir);
    }
  }

  /**
   * Whether one of quail's tool calls made the file at `path` and nothing outside one has written to it since. As for
   * a file in view, one saved while a call ran counts as the call's. A last change from before the call, or not later
   * than the creation, is a date that was set, as unpacking an archive and `cp -p` do; then ctime, which no program
   * can set, says when. An edit seen once is remembered: a later call that adds to the file hides its date. False for
   * a folder, whose dates don't show a change to a file in it, and for what can't be read.
   */
  private madeByCalls(path: string): boolean {
    try {
      const file = lstatSync(join(this.cwd, path), { bigint: true });
      if (file.isDirectory()) return false;
      const maker = lastThat(this.calls, (call) => madeOrder(file, call.from) >= 0n);
      if (!maker || !madeWithin(file, maker)) return false;
      const { id } = this.identify(path);
      if (this.editedOutside.has(id)) return false;
      const wasSet = file.mtimeNs <= file.birthtimeNs || file.mtimeNs < maker.from.birthtimeNs;
      const changed = wasSet ? file.ctimeNs : file.mtimeNs;
      const writer = lastThat(this.calls, (call) => call.from.birthtimeNs <= changed);
      if (writer && changed <= writer.until.birthtimeNs) return true;
      this.editedOutside.add(id);
      return false;
    } catch {
      return false;
    }
  }

  /**
   * The files on disk that no snapshot has and quail did not make, so that endTool sees when a call took one away: moved
   * into view and changed in the same command, it is a new file with new content, and nothing else tells it from
   * quail's own (#494). They are the ignored ones, those in what git can't add, as a repository without a commit, and
   * those in a nested repository, of which a snapshot has the commit and not what the owner has written since.
   *
   * This runs before every tool call, so it looks at MAX_HIDDEN_SEEN names at most. The nested repositories come last:
   * a large one takes no room from the others. It starts from what the turn's snapshot found ignored and nested.
   */
  private hiddenFiles(): HiddenFiles {
    const roots = [...this.leftOut.map((path) => path.replace(/\/$/, '')), ...this.ignored];
    const first = this.filesNotMade(roots, MAX_HIDDEN_SEEN);
    const nested = this.nested.filter((path) => !roots.includes(path));
    const last = this.filesNotMade(nested, MAX_HIDDEN_SEEN - first.seen);
    return { paths: [...first.paths, ...last.paths], more: first.more || last.more };
  }

  /**
   * The files at and below these paths that quail did not make, the outer ones first, and how many names it has looked
   * at, `limit` at most. It leaves out what is no place for the owner's words: build folders, the folders of tools
   * (`.idea`, `.svelte-kit`) and the kinds of file no snapshot takes. And adopted files, which snapshots do hold.
   */
  private filesNotMade(roots: string[], limit: number): HiddenFiles & { seen: number } {
    const paths: string[] = [];
    const queue = [...roots];
    let seen = 0;
    // The queue grows with the content of each folder in it, up to one name past the limit.
    for (const path of queue) {
      if (seen >= limit) return { paths, seen, more: true };
      seen++;
      const name = basename(path);
      // The `.git` of a submodule is a file.
      if (name === '.git' || isNeverHeld(name) || this.adopted.has(path)) continue;
      try {
        if (!lstatSync(join(this.cwd, path)).isDirectory()) {
          if (!this.madeByCalls(path)) paths.push(path);
        } else if (!name.startsWith('.') && !isRegenerable(name)) {
          const room = limit + 1 - queue.length;
          if (room > 0) for (const child of firstNames(join(this.cwd, path), room)) queue.push(`${path}/${child}`);
        }
      } catch {
        // gone since the snapshot, or closed to quail and so to its commands
      }
    }
    return { paths, seen, more: false };
  }

  /**
   * What the small ones of these files say, for the time after a tool call has deleted or emptied one (see
   * withHiddenWords). In memory only: they are ignored for a reason, as a file with keys is, so no checkpoint gets
   * them. A file is read again only when it changed since the last call.
   */
  private async readHidden(paths: string[]): Promise<Map<string, HiddenText>> {
    const texts = new Map<string, HiddenText>();
    await mapLimit(paths.slice(0, MAX_HIDDEN_TEXTS), 16, async (path) => {
      try {
        const file = lstatSync(join(this.cwd, path), { bigint: true });
        if (!file.isFile() || file.size > MAX_HIDDEN_TEXT_BYTES) return;
        const version = versionOf(file);
        const known = this.hiddenTexts.get(path);
        if (known?.version === version) return texts.set(path, known);
        const bytes = await readFile(join(this.cwd, path));
        if (!isBinary(bytes)) texts.set(path, { version, text: bytes.toString() });
      } catch {
        // gone, or closed to quail and so to its commands
      }
    });
    return texts;
  }

  /**
   * Those of these texts that a tool call took out of their file: it deleted the file, or half of the text or more is
   * not in it now (#549). Only a file that changed is read, so a call that left them alone costs a look at each.
   * Of a file that keeps more than half, the lines that were taken out of it, each by itself (#553). But not in a nested
   * repository: that is code, and lines like `return result` are in many a file.
   *
   * What a file said that many calls write anew is not looked for after the first few times: it is a status or a
   * report, and the search costs up to a second when a thousand files changed. A deleted file always counts, and so
   * does a text that no call left there: the owner has filled in a note again that quail emptied.
   */
  private async textsGone(texts: Map<string, HiddenText>): Promise<string[]> {
    const gone = await mapLimit([...texts], 16, async ([path, { version, text }]) => {
      let left: string;
      try {
        left = versionOf(lstatSync(join(this.cwd, path), { bigint: true }));
        if (left === version) return [];
        const now = textOf(await readSide(join(this.cwd, path), MAX_MERGED_BYTES));
        if (tookOneOf([text])('', now)) return this.isInNested(path) ? [] : linesTakenOut(text, now);
      } catch {
        return [text];
      }
      if (!this.onDisk(path)) return [text];
      const last = this.rewrites.get(path);
      const times = last?.left === version ? last.times + 1 : 1;
      this.rewrites.set(path, { times, left });
      return times <= MAX_REWRITES ? [text] : [];
    });
    return gone.flat();
  }

  /**
   * The files in view that hold the words of an ignored file of the owner's which went during a tool call, and did not
   * hold them at the conversation's first checkpoint: quail merged a note into the README, or moved local settings
   * over the shared ones and edited them (#537). It may have copied them in an earlier call or turn than it deleted
   * them, so this looks at every file that differs from that checkpoint. That is only when a small one lost its text.
   */
  private async withHiddenWords(after: string, texts: Map<string, HiddenText>): Promise<string[]> {
    const went = await this.textsGone(texts);
    const first = this.list.at(0);
    if (!went.length || !first) return [];
    const changes = await this.changesBetween(first.sha, after);
    const paths = changes.filter((c) => c.status !== 'D').map((c) => c.path);
    const before = await this.sidesAt(first.sha, paths);
    const tookOne = tookOneOf(went);
    // Compared as they are read, so that the rest of quail gets its turn between two of many files.
    const took = await mapLimit([...paths.keys()], 16, async (i) => {
      const now = await readSide(join(this.cwd, paths[i]), MAX_MERGED_BYTES);
      return tookOne(textOf(before[i]), textOf(now));
    });
    return paths.filter((_, i) => took[i]);
  }

  /**
   * Of what changed during a tool call, the paths that may hold the owner's words, so that a rewind asks about them:
   * a file the call brought into view (foundNotMade, replacedByFound), and where it put what it took from a file the
   * owner changed this turn (takenTo) or from one that was ignored (takenFromHidden, withHiddenWords). `span` is unset
   * for a call that had others inside it: those were asked the last ones themselves.
   */
  private async ownersAmong(
    changes: Change[],
    before: ToolMark,
    after: string,
    span: ToolSpan | undefined,
  ): Promise<string[]> {
    const added = changes.filter((c) => c.status === 'A' && c.now !== GITLINK_MODE);
    const found = [
      ...(await this.foundNotMade(changes, added, before.leftOut)),
      ...(await this.replacedByFound(changes)),
    ];
    if (!span) return found;
    const taken = await this.takenTo(before.tree, changes, this.userTouched);
    const fromHidden = await this.takenFromHidden(added, before.hidden, span);
    return [...found, ...taken, ...fromHidden, ...(await this.withHiddenWords(after, before.hiddenTexts))];
  }

  /**
   * Of the paths a tool call added, those whose file no call of quail's made: it was on disk before, and the call
   * only brought it into view, by lifting an ignore rule, moving it out of an ignored folder (#363) or taking the `.git`
   * from around it. It may be the owner's. A file the call renamed is one that this turn's checkpoint held (the same
   * inode), when some path went. That a file with the same content went says nothing: it may have been a copy of the
   * owner's. One the owner changed this turn is not told here (see takenTo).
   *
   * One that is in what git could not add before the call (`leftOut`) may be the owner's also when a call made it: an
   * edit puts a new file in the place of the old, and noteReplaced knows only of those that hiddenFiles came to.
   */
  private async foundNotMade(changes: Change[], added: Change[], leftOut: string[]): Promise<string[]> {
    const wasLeftOut = (path: string) => leftOut.some((name) => isUnder(path, name));
    const found = added.map((c) => c.path).filter((path) => wasLeftOut(path) || !this.madeByCalls(path));
    return changes.some((c) => c.status === 'D') ? this.notHeld(found) : found;
  }

  /**
   * Of the paths a tool call changed, those where another file stands now that was on disk before: the call moved an
   * ignored file over one in view. An edit leaves the file the checkpoint held, or makes a new one.
   */
  private async replacedByFound(changes: Change[]): Promise<string[]> {
    const changed = changes.filter((c) => c.status !== 'A' && c.status !== 'D' && c.now !== GITLINK_MODE);
    return this.notHeld(changed.map((c) => c.path).filter((path) => !this.madeByCalls(path)));
  }

  /** Of these paths, those whose file this turn's checkpoint did not hold, under any name. All when it can't say. */
  private async notHeld(paths: string[]): Promise<string[]> {
    const cp = this.list.at(-1);
    if (!paths.length || !cp) return paths;
    const held = await this.heldInodes(cp);
    return paths.filter((path) => {
      try {
        const file = this.identify(path);
        return !held?.has(file.inode) && this.adopted.get(path) !== file.id;
      } catch {
        return true;
      }
    });
  }

  /**
   * Of these changes to `tree`, the paths that may hold now what the `owned` ones held there: a path with the very
   * same content; and when an owned path went and no path has its content, every new file, since a rename and an edit
   * in one go leave nothing that tells which it was. An empty file holds nothing, and is no trace of another.
   */
  private async takenTo(tree: string, changes: Change[], owned: Set<string>): Promise<string[]> {
    const written = changes.filter((c) => c.status !== 'D' && !owned.has(c.path));
    if (!owned.size || !written.length) return [];
    const words = await this.contents(tree, owned);
    const same = written.filter((c) => words.has(c.nowId)).map((c) => c.path);
    const found = new Set(changes.map((c) => c.nowId));
    const gone = changes.filter((c) => c.status === 'D');
    if (gone.every((c) => !owned.has(c.path) || !words.has(c.wasId) || found.has(c.wasId))) return same;
    // A file quail renamed as it was is explained: it is not the one that is missing.
    const renamed = new Set(gone.filter((c) => !owned.has(c.path)).map((c) => c.wasId));
    return [...same, ...written.filter((c) => c.status === 'A' && !renamed.has(c.nowId)).map((c) => c.path)];
  }

  /** The ids of the contents that `tree` has under these paths, but for the empty one. */
  private async contents(tree: string, paths: Set<string>): Promise<Set<string>> {
    const entries = (await this.git(['ls-tree', '-r', '-z', tree])).stdout.split('\0');
    const blobs = entries.map((entry) => /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(entry)).filter((m) => m !== null);
    return new Set(blobs.filter(([, id, path]) => paths.has(path) && id !== EMPTY_BLOB).map(([, id]) => id));
  }

  /**
   * The paths that may hold an ignored file of the owner's that went during a tool call. Of those the call `added`: the
   * files it made under the name of one that went, or all it made when one went whose name none has. In that case
   * also the files quail made under that name in earlier calls: copied first, and the original deleted now.
   */
  private async takenFromHidden(added: Change[], hidden: HiddenFiles, span: ToolSpan): Promise<string[]> {
    const went = hidden.paths.filter((path) => !existsSync(join(this.cwd, path)));
    if (!went.length) return [];
    const paths = added.map((c) => c.path);
    const made = paths.filter((path) => {
      try {
        return madeWithin(lstatSync(join(this.cwd, path), { bigint: true }), span);
      } catch {
        return false; // gone again
      }
    });
    const names = new Set(paths.map((path) => basename(path)));
    // A build or a test run clears its own folder: what went from there without a trace is no reason to ask.
    const unexplained = went.filter((path) => !this.isFolderMadeAgain(path, span));
    const lost = new Set(unexplained.map((path) => basename(path)).filter((name) => !names.has(name)));
    if (lost.size) return [...made, ...(await this.madeEarlierAs(lost))];
    if (hidden.more && unexplained.length) return made;
    const wentNames = new Set(went.map((path) => basename(path)));
    return made.filter((path) => wentNames.has(basename(path)));
  }

  /** Whether a tool call deleted the folder that `path` was in and made it again. */
  private isFolderMadeAgain(path: string, span: ToolSpan): boolean {
    const folders = withParents(path).slice(0, -1);
    const nearest = folders.map((folder) => join(this.cwd, folder)).findLast((folder) => existsSync(folder));
    return nearest !== undefined && madeWithin(lstatSync(nearest, { bigint: true }), span);
  }

  /** The files in view with one of these names, in any folder, that quail's tool calls made. */
  private async madeEarlierAs(names: Set<string>): Promise<string[]> {
    const inView = (await this.git(['ls-files', '-z'])).stdout.split('\0');
    return inView.filter((path) => names.has(basename(path)) && this.madeByCalls(path));
  }

  /**
   * Count the paths that changed since beginTool as quail's, at the content they had when the call finished. A file
   * the user changes later in the turn then differs from that record and is a conflict. So is one that may hold the
   * owner's words (see ownersAmong): the record never gets its content. A failure leaves the paths unattributed,
   * which only means a question at rewind time, never an overwrite.
   */
  endTool(before: ToolMark | undefined): Promise<void> {
    return this.exclusive(async () => {
      const base = this.turnTree;
      if (!before || !base || !this.ready) return;
      const env = { GIT_INDEX_FILE: join(this.gitDir, `turn-index-${process.pid}`) };
      try {
        const span = this.noteCall(before.began);
        if (span) this.noteReplaced(before.hidden, span);
        await this.stage();
        const after = (await this.git(['write-tree'])).stdout.trim();
        const changes = after === before.tree ? [] : await this.changesBetween(before.tree, after);
        const owners = await this.ownersAmong(changes, before, after, span);
        const changed = new Set(changes.map((c) => c.path));
        // Files of earlier calls are in the record already. As a marker, they differ from it like any change of the
        // user's, also when the user deletes them: out of it, they would look like files that quail deleted.
        const recorded = owners.filter((p) => !changed.has(p) && !this.userTouched.has(p));
        for (const path of recorded) this.withOwnersWords.add(path);
        for (const path of owners) this.userTouched.add(path);
        const deleted = changes.filter((c) => c.status === 'D' && this.withOwnersWords.has(c.path)).map((c) => c.path);
        // A path the user changed earlier in the turn stays theirs, whatever this call did to it.
        const paths = [...changed].filter((p) => !this.userTouched.has(p));
        if (!paths.length && !recorded.length && !deleted.length) return;
        // Of a path that is a folder now git lists all that is in it, the owner's files too.
        const own = new Set(paths);
        const entries = new Map<string, string>();
        for (const chunk of chunks(paths)) {
          const { stdout } = await this.git(['--literal-pathspecs', 'ls-tree', '-z', '-r', after, '--', ...chunk]);
          for (const rec of stdout.split('\0')) {
            const m = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(rec);
            if (m && own.has(m[3])) entries.set(m[3], `${m[1]},${m[2]},${m[3]}`);
          }
        }
        if (recorded.length) {
          const marker = await this.markerBlob();
          for (const path of recorded) entries.set(path, `100644,${marker},${path}`);
        }
        await this.git(['read-tree', base], 20000, env);
        const gone = [...deleted, ...paths.filter((p) => !entries.has(p))];
        for (const chunk of chunks(gone))
          await this.git(['update-index', '--force-remove', '--', ...chunk], 20000, env);
        for (const chunk of chunks([...entries.values()]))
          await this.git(['update-index', '--add', ...chunk.flatMap((c) => ['--cacheinfo', c])], 20000, env);
        const tree = (await this.git(['write-tree'], 20000, env)).stdout.trim();
        if (this.turnTree === base) this.turnTree = tree;
      } catch {
        // keep the old record: these paths look like the user's, so a rewind asks rather than overwrites
      } finally {
        await rm(env.GIT_INDEX_FILE, { force: true }).catch(() => {});
      }
    });
  }

  /**
   * Remember where a tool call put a new file in the place of an ignored one of the owner's, as `sed -i` and an editor
   * do: the call made the file, but the words in it are still theirs (see madeByCalls).
   */
  private noteReplaced(hidden: HiddenFiles, span: ToolSpan) {
    for (const path of hidden.paths) {
      try {
        const file = lstatSync(join(this.cwd, path), { bigint: true });
        if (madeWithin(file, span)) this.editedOutside.add(this.identify(path).id);
      } catch {
        // gone: takenFromHidden looks for where it went
      }
    }
  }

  /**
   * Remember that a tool call ran from `began` to now, and answer with that. Not one that had others inside it, as a
   * subagent's run has: they made what it made, and what was made between them may be the owner's.
   */
  private noteCall(began: BigIntStats): ToolSpan | undefined {
    const last = this.calls.at(-1);
    if (last && madeOrder(last.from, began) > 0n) return undefined;
    const span = { from: began, until: this.moment() };
    this.calls.push(span);
    return span;
  }

  /**
   * Whether deleting these paths (files or folders in the project) could be undone: they don't exist, they are build
   * output, or /rewind would put them back as they are now (see snapshotHolds). Auto mode lets `rm -rf` run unasked
   * only when this is true, so it fails closed. It is synchronous because the shell's approval check is synchronous,
   * and it asks git directly rather than queueing.
   */
  canRestore(paths: string[]): boolean {
    if (!this.eligible || paths.length === 0) return false;
    const inProject: string[] = [];
    for (const abs of paths) {
      const rel = projectPath(this.cwd, abs);
      if (rel === undefined) return false;
      if (!existsSync(abs) || this.disposable(rel)) continue;
      inProject.push(rel);
    }
    return inProject.length === 0 || this.snapshotHolds(inProject);
  }

  /**
   * True when a rewind would put every file under these paths back as it is now. That needs a turn running with a
   * checkpoint of its own, and then, each read from git:
   * - no untracked file under them: such a file is ignored or was never staged, so no snapshot holds it;
   * - none of them in, or holding, a git repository of its own. A snapshot stores a nested repository as one gitlink
   *   entry, not as files, and git lists nothing untracked inside it, which would read as "all held" (#181). The
   *   gitlinks are the ones the turn's snapshot found, the ones staged or dropped since (they show in the diff with
   *   the checkpoint, and the index keeps one after the folder's `.git` is removed), and, on disk, each folder with a
   *   `.git`, in whatever state that is: one that git can't read, or that came to a folder of files, is held by its
   *   files, and git never lists the `.git` with its commits;
   * - nothing under them made or changed since the turn's checkpoint (#199). The index is staged again around every
   *   tool call, so it knows files the checkpoint never held (a note the owner saved mid-turn) and newer contents
   *   than it holds; a rewind brings back the checkpoint's copy or nothing. This is the strict reading: quail's own
   *   scratch files of this turn ask too. Telling them from the owner's by the turn's record or by birth time was
   *   tried and undone: a rename of the owner's file by a tool call, a rename followed by `sed -i` or an edit (a
   *   new file, so a new birth time), `rsync --remove-source-files` and `git stash pop` each made owner content
   *   look like quail's.
   * A file that is only gone, touched or rewritten with the same bytes does not differ in what a rewind would bring
   * back. One made executable since, or no longer, does: it would come back with the checkpoint's mode (#214). What
   * the last staging left out (see add) is in no snapshot.
   *
   * At most two git processes: untracked files and the diff with the checkpoint.
   */
  private snapshotHolds(relPaths: string[]): boolean {
    const cp = this.list.at(-1);
    if (!this.ready || this.failed || !cp || !this.turnTree || !this.nestedKnown) return false;
    const touches = (path: string) => relPaths.some((p) => overlaps(p, path));
    if (relPaths.some((p) => this.inNestedRepo(p)) || [...this.leftOut, ...this.nested].some(touches)) return false;
    try {
      if (this.gitSync(['ls-files', '--others', '-z', '--', ...relPaths]) !== '') return false;
      if (relPaths.some((p) => this.hasGitBelow(p))) return false;
      // Every change is listed and matched here rather than by git: a gitlink above one of the paths must show too,
      // and after a rename by case only, git holds the file under its old name, which the name on disk doesn't
      // match (#214).
      for (const c of this.changedSync(cp.sha)) {
        if (!touches(c.path)) continue;
        if (c.was === GITLINK_MODE || c.now === GITLINK_MODE) return false;
        // A file the checkpoint lacks (status A) is in no snapshot, whoever made it: deleting it can't be undone.
        if (c.status !== 'D' && !this.sameFile(c)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The paths whose file in the work tree differs from `tree`, synchronously. The plumbing command takes no lock and
   * writes nothing, which matters beside the staging another session may be running; it also lists a file whose
   * content is the same but whose date changed (see sameFile). A nested repository is compared by its commit
   * alone, so git starts no status in it.
   */
  private changedSync(tree: string): Change[] {
    const diff = ['diff-index', '--raw', '-z', '--no-renames', '--ignore-submodules=dirty', tree, '--'];
    return rawChanges(this.gitSync(diff));
  }

  /**
   * Whether a path git lists as modified is the file the tree has: a plain file on both sides, executable on both or
   * on neither, whose bytes hash to the tree's blob. git gives no id for a file whose date changed since it was
   * staged, so the file is hashed here; files over MAX_DIFF_BYTES are not read and count as changed.
   */
  private sameFile(c: Change): boolean {
    if (c.status !== 'M' || c.was !== c.now || !/^100(644|755)$/.test(c.was)) return false;
    if (!/^0+$/.test(c.nowId)) return c.nowId === c.wasId;
    try {
      const file = join(this.cwd, c.path);
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_DIFF_BYTES) return false;
      const bytes = readFileSync(file);
      const hash = createHash(c.wasId.length === 64 ? 'sha256' : 'sha1');
      return hash.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === c.wasId;
    } catch {
      return false;
    }
  }

  /**
   * Whether `rel` is build or dependency output that no snapshot should hold: under a folder named like one (see
   * EXCLUDES) and not a file the project's own git tracks. A tracked file there (release scripts in build/) is source,
   * so quail's edits to it are adopted and restored like any other, and auto mode does not treat deleting it as free.
   * A project that is not a repository, or a check that fails, reads as untracked: the old rule.
   */
  private disposable(rel: string): boolean {
    if (!isRegenerable(rel)) return false;
    if (this.inNestedRepo(rel)) return true;
    try {
      const list = ['ls-files', '-z', '--', `:(literal)${rel}`];
      return askGitSync(this.cwd, list, { timeoutMs: 5000, maxBuffer: 50_000_000 }) === '';
    } catch (e) {
      // Not being in a repository means nothing is tracked. Any other failure (a timeout, a full buffer, a broken
      // repository) is unknown, and unknown reads as tracked: auto mode then asks instead of deleting.
      return /not a git repository/.test(String((e as { stderr?: Buffer }).stderr));
    }
  }

  /**
   * A read-only git command on the shadow repository, synchronous for the approval check. Anything git writes to
   * stderr throws: a folder it could not open ("could not open directory") lists as holding nothing untracked, which
   * would read as "all held" when in truth nobody looked.
   */
  private gitSync(args: string[]): string {
    const command = storeCommand(this.store, [`--work-tree=${this.cwd}`, '--literal-pathspecs', ...args]);
    const git = spawnSync(command.program, command.rest, {
      cwd: this.cwd,
      timeout: 5000,
      encoding: 'utf8',
      maxBuffer: 50_000_000,
      env: command.env,
    });
    if (git.error) throw git.error;
    if (git.status !== 0 || git.stderr.trim() !== '') throw new Error(git.stderr.trim() || `git exited ${git.status}`);
    return git.stdout;
  }

  /**
   * Whether a project-relative path is a git repository of its own or lies inside one: the folder, or a folder above
   * it below the project root, has a `.git` (a directory, or the file a submodule or worktree has).
   */
  private inNestedRepo(rel: string): boolean {
    const parts = rel.split('/');
    return parts.some((_, i) => existsSync(join(this.cwd, ...parts.slice(0, i + 1), '.git')));
  }

  /**
   * Whether a `.git` is in the folder at `rel`, at any depth. False for a file and for a link, and it throws for a folder
   * that can't be read. It goes from folder to folder itself: with `recursive`, readdirSync follows links, and one that a
   * command made can lead round for ever, or to the whole disk.
   */
  private hasGitBelow(rel: string): boolean {
    if (!this.onDisk(rel)?.isDirectory()) return false;
    const entries = readdirSync(join(this.cwd, rel), { withFileTypes: true });
    if (entries.some((entry) => entry.name.toLowerCase() === '.git')) return true;
    return entries.some((entry) => entry.isDirectory() && this.hasGitBelow(`${rel}/${entry.name}`));
  }

  /**
   * Whether `git add` takes the file at `rel` by its name. It refuses one in a repository of its own and one in a
   * folder that is a symlink, and all it was given with it: naming one would fail every snapshot from then on.
   */
  private gitCanAdd(rel: string): boolean {
    const folders = withParents(rel).slice(0, -1);
    return !this.inNestedRepo(rel) && !folders.some((folder) => this.onDisk(folder)?.isSymbolicLink());
  }

  /** Whether a path is in a repository that the last snapshot has by its commit. */
  private isInNested(path: string): boolean {
    return this.nested.some((repo) => isUnder(path, repo));
  }

  /**
   * The git repositories that stand at these paths or in a folder above one, but for those that the index holds: the ones
   * that git could not add, and the ones that the project ignores. A folder with a `.git` that git can't read, or whose
   * files the index holds, is a folder like any other. Each is asked about by itself: when one in another is named too,
   * git says nothing of the outer one.
   */
  private async reposAround(paths: string[]): Promise<string[]> {
    const listings: Listings = new Map();
    const withGit = [...new Set(paths.flatMap(withParents))].filter((path) => this.onDisk(`${path}/.git`));
    // As the disk spells it: that is the name git lists it under.
    const folders = [...new Set(withGit.map((path) => this.diskSpelling(path, listings) ?? path))];
    const isRepo = await mapLimit(folders, MAX_REPOS_ASKED, async (folder) => {
      const { stdout } = await this.git(['--literal-pathspecs', 'ls-files', '--others', '-z', '--', folder]);
      // Of an untracked folder git lists the files. It lists the folder, with a slash, when it is a repository.
      return stdout.split('\0').some((name) => name.endsWith('/') && nameKey(name) === nameKey(folder));
    });
    return folders.filter((_, i) => isRepo[i]);
  }

  /**
   * Those of the repositories around these paths that a rewind leaves alone, when a checkpoint of `time` has files there.
   * One without a commit is a folder like any other: `uv init` makes one where quail deleted the owner's folder, and
   * neither its age nor its maker says whose work the rewind has to bring back. What stands in the way of that is asked
   * about (see unsavedInTheWay). With a commit it is left alone when quail did not make all that is in it. But not in a
   * folder that is older than the checkpoint, which has that very folder: git takes it for a repository only since quail
   * took its last file away. And a rewind never puts a file in the place of a repository.
   */
  private async reposLeftAlone(paths: string[], time: number): Promise<string[]> {
    const repos = await this.reposAround(paths);
    // One that git can't read counts as one with a commit.
    const hasCommit = await mapLimit(repos, MAX_REPOS_ASKED, (repo) => this.headOf(repo).then(Boolean, () => true));
    return repos.filter((repo, i) => {
      if (paths.includes(repo)) return true;
      if (!hasCommit[i] || lstatSync(join(this.cwd, repo)).birthtimeMs <= time) return false;
      const inside = this.filesNotMade([repo], MAX_HIDDEN_SEEN);
      return inside.more || inside.paths.length > 0;
    });
  }

  /** The commit that a nested repository has checked out, '' when it has none yet. Rejects when git can't read it. */
  private async headOf(repo: string): Promise<string> {
    const signal = AbortSignal.timeout(5000);
    return this.askRepo(repo, signal, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch((e) => {
      if (e.code === 1) return '';
      throw e;
    });
  }

  /** What stands at a project path: a link itself, not what it leads to. Undefined for nothing, and below a file. */
  private onDisk(rel: string): Stats | undefined {
    try {
      return lstatSync(join(this.cwd, rel));
    } catch {
      return undefined;
    }
  }

  /** Files that differ between a checkpoint and the current work tree. */
  changedSince(cp: Checkpoint): Promise<string[]> {
    return this.exclusive(() => this.changedNow(cp));
  }

  private async changedNow(cp: Checkpoint): Promise<string[]> {
    return (await this.changesNow(cp)).map(statusLine);
  }

  /**
   * Every path that differs between a checkpoint and the work tree as staged now, with its mode on each side: the
   * mode is how a nested repository's entry (a gitlink) is told from a file.
   */
  private async changesNow(cp: Checkpoint): Promise<Change[]> {
    await this.stage({ takesBroken: true });
    await this.noteNestedRepos();
    // -z: git quotes unusual names without it (`"caf\303\251.txt"`), and no quoting keeps names as they are.
    const diff = () => this.changesBetween('--cached', cp.sha);
    const changes = await diff();
    // An index can still hold both names of one file: from an older quail, or a rename in the middle of a staging.
    const added = changes.filter((c) => c.status === 'A').map((c) => c.path);
    return (await this.dropOldSpellings(added)) ? diff() : changes;
  }

  /**
   * What a rewind to `cp` leaves alone, given the changes that lead there (see Untouched). The nested repositories
   * are the ones the changes name (their commit moved, or they are new) and, of the others the index holds, the ones
   * with uncommitted work: a repository whose own commit did not move shows in no diff, however many of its files
   * changed. One that is clean and where the checkpoint left it has nothing a rewind could have restored, and is
   * not named: a submodule nobody touched would get the line on every rewind and retry. One that git could not add, or
   * that the project ignores, shows in no diff either. It is named when the checkpoint has files in its place, unless
   * they can go back there (see reposLeftAlone): the checkpoints would take it for a plain folder from then on.
   *
   * Then the files a rewind would delete as "made since": each path staged now that the checkpoint lacks. That is
   * only right for a file that did not exist when the checkpoint was taken, and a file can be on disk and in no
   * checkpoint (git could not add it, or an ignore rule covered it) until one of quail's own commands makes it
   * stageable (#205). So such a file is deleted only when quail can show the checkpoint is not missing it:
   * - it was created after the checkpoint was taken (its creation time, which a rename or chmod does not change), or
   * - it is older, but the checkpoint held this very file under another name (the same inode): quail renamed it.
   * Anything under a name the checkpoint recorded as left out is kept whatever its age: a file there may have been
   * replaced since, and its creation time is then new. So is a file one of quail's file tools replaced that was
   * there when the checkpoint was taken (see readReplaced), unless the checkpoint held the file that was replaced
   * under another name (quail renamed it, then edited it); if that record can't be read, every such file is kept.
   * And so is a new file under a path the project ignored at the checkpoint, by what was on disk then (keepIgnored)
   * or by the checkpoint's own rules (ignoredThen): an editor that saves by rename gives an old file a new creation
   * time, and nothing tells the two apart (#212). The exception is a file one of quail's file tools made there
   * (`adopted`, and not replaced); a change to it since is a conflict, which the owner is asked about.
   *
   * What this can't see: a file that was hidden from the checkpoint and has since been both replaced with a new one
   * and moved to a name the checkpoint did not ignore. It reads as made since. When a tool call moved it, it is a
   * conflict (see ownersAmong), also when it was replaced in that same call, as far as hiddenFiles looks.
   */
  private async untouchedBy(cp: Checkpoint, changes: Change[]): Promise<Untouched> {
    const nested = new Set<string>();
    const former: string[] = [];
    const lost: string[] = [];
    const gone = changes.filter((c) => c.status === 'D').map((c) => c.path);
    const repos = await this.reposLeftAlone(gone, cp.time);
    for (const c of changes) {
      const around = repos.find((repo) => isUnder(c.path, repo));
      if (c.now === GITLINK_MODE) nested.add(c.path);
      else if (c.was === GITLINK_MODE) (existsSync(join(this.cwd, c.path)) ? former : lost).push(c.path);
      else if (around) nested.add(around);
    }
    for (const repo of await this.reposWithWork(this.nested.filter((repo) => !nested.has(repo)))) nested.add(repo);
    const untouched: Untouched = {
      nested: [...nested].sort(),
      former: former.sort(),
      lost: lost.sort(),
      leftOut: [],
      older: [],
      // Left out of the staging a moment ago, so not in the copy a rewind saves first: restoring over one loses it.
      tooBig: changes.map((c) => c.path).filter((path) => this.tooBig.includes(path)),
    };
    const inFolders = keptTest(untouched);
    const leftOut = new Set<string>();
    const older: { path: string; inode: number }[] = [];
    const newer: string[] = [];
    const taken = BigInt(cp.time) * 1_000_000n;
    const replaced = this.readReplaced();
    const ignored = this.readIgnored(cp);
    let held: Set<number> | undefined;
    for (const c of changes) {
      if (c.status !== 'A' || inFolders(c.path)) continue;
      const name = cp.leftOut?.find((skipped) => isUnder(c.path, skipped));
      if (name) {
        leftOut.add(name);
        continue;
      }
      // The files known to have been at this path when the checkpoint was taken, where a file tool replaced them.
      const there = replaced?.get(replacedKey(c.path))?.filter((r) => r.from <= cp.time && cp.time <= r.until) ?? [];
      if (there.length) held ??= await this.heldInodes(cp);
      if (!replaced || !there.every((r) => held?.has(r.inode))) {
        if (existsSync(join(this.cwd, c.path))) leftOut.add(c.path);
        continue;
      }
      try {
        const st = lstatSync(join(this.cwd, c.path), { bigint: true });
        // A creation time the file system does not keep reads as 0: older, so the file is kept.
        if (st.birthtimeNs <= taken) older.push({ path: c.path, inode: Number(BigInt.asUintN(32, st.ino)) });
        else if (!this.adopted.has(c.path)) {
          if (!ignored || isUnderAny(c.path, ignored)) leftOut.add(c.path);
          else newer.push(c.path);
        }
      } catch {
        // gone since the staging: nothing to delete, nothing to keep
      }
    }
    for (const path of await this.ignoredThen(cp, newer)) leftOut.add(path);
    if (older.length) {
      held ??= await this.heldInodes(cp);
      untouched.older = older.filter((f) => !held?.has(f.inode)).map((f) => f.path);
    }
    untouched.leftOut = [...leftOut].sort();
    return untouched;
  }

  /**
   * Of these nested repositories, the ones a rewind should name as left alone: those where `git status` prints
   * anything, those it could not answer for, and every one past MAX_REPOS_ASKED, unasked. Failing towards telling.
   */
  private async reposWithWork(repos: string[]): Promise<string[]> {
    const asked = repos.slice(0, MAX_REPOS_ASKED);
    const dirty = await Promise.all(
      asked.map((repo) =>
        this.repoStatus(repo).then(
          (status) => status !== '',
          () => true,
        ),
      ),
    );
    return [...asked.filter((_, i) => dirty[i]), ...repos.slice(MAX_REPOS_ASKED)];
  }

  /**
   * What a nested repository has that is in none of its commits, '' for nothing. A submodule that is checked out in it
   * counts as well: whether that one has changes is not asked, as git would start a `git status` in it.
   */
  private async repoStatus(repo: string): Promise<string> {
    const signal = AbortSignal.timeout(5000);
    const ask = (...args: string[]) => this.askRepo(repo, signal, args);
    const status = await ask('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty');
    if (status) return status;
    const submodules = gitlinkPaths(await ask('ls-files', '--stage', '-z'));
    return submodules.filter((path) => firstNames(join(this.cwd, repo, path), 1).length).join('\n');
  }

  /** Asks a nested repository: that one answers, and not the one around it when its `.git` is broken. */
  private askRepo(repo: string, signal: AbortSignal, args: string[]): Promise<string> {
    const folder = join(this.cwd, repo);
    const repository = { GIT_DIR: join(folder, '.git'), GIT_WORK_TREE: folder };
    return askGit(folder, args, { repository, signal, maxBuffer: 50_000_000 });
  }

  /** The patch from a checkpoint to the current work tree (new files included). */
  diffSince(cp: Checkpoint): Promise<string> {
    return this.exclusive(async () => {
      await this.stage();
      return this.diff(['--cached', '--no-color', '--no-ext-diff', '--find-renames', cp.sha]);
    });
  }

  /**
   * Note the work tree as quail left it at the end of a turn: the turn's checkpoint plus what quail's own tool calls
   * changed (beginTool/endTool). Whatever differs from this later, or was changed during the turn by anything but a
   * tool call, was someone else's (an editor, a formatter, git), and a rewind asks before overwriting it. Runs in the
   * background; every other git step here waits for it, so two never race for the shadow index.
   */
  settle(): Promise<void> {
    return this.exclusive(async () => {
      if (!this.ready) return;
      const turn = this.turnTree;
      this.turnTree = undefined;
      // With a failed snapshot and no record of the turn before it either, nothing tells quail's changes from the
      // owner's: the turn stays without a record, and a rewind asks about all of it.
      if (turn || this.failed) {
        this.settled = turn;
        return;
      }
      try {
        await this.stage();
        this.settled = (await this.git(['write-tree'])).stdout.trim();
      } catch {
        this.settled = undefined; // the next rewind compares with the last checkpoint instead: more to ask about, not less
      }
    });
  }

  /**
   * After /undo put back one file: count that path as quail's in the settled tree, and nothing else, so other edits
   * made outside quail since the turn stay flagged for a later rewind. With no settled tree (a turn running, or a
   * settle that failed) it does nothing; the file then shows as a conflict, which is only an extra question.
   */
  settlePath(abs: string): Promise<void> {
    return this.exclusive(async () => {
      const settled = this.settled;
      const path = projectPath(this.cwd, abs);
      if (!this.ready || !settled || !path) return;
      const env = { GIT_INDEX_FILE: join(this.gitDir, `settle-index-${process.pid}`) };
      try {
        await this.git(['read-tree', settled], 20000, env);
        await this.git(['--literal-pathspecs', 'update-index', '--add', '--remove', '--', path], 20000, env);
        const tree = (await this.git(['write-tree'], 20000, env)).stdout.trim();
        if (this.settled === settled) this.settled = tree;
      } catch {
        // keep the old tree: the undone file shows as a conflict, never the other way round
      } finally {
        await rm(env.GIT_INDEX_FILE, { force: true }).catch(() => {});
      }
    });
  }

  /**
   * Call after /export wrote the file at `abs`. While it still holds what /export wrote, a rewind or a retry to before
   * the file existed leaves it where it is and has nothing to ask about it: the owner asked for that file.
   */
  noteExport(abs: string): void {
    const rel = projectPath(this.cwd, abs);
    const hash = rel && this.hashOnDisk(rel);
    if (rel && hash) this.exports.set(rel, hash);
  }

  /**
   * Whether a change since a checkpoint is a file /export made and nobody has changed since. An export over a file the
   * checkpoint holds is a change like any other: a rewind can bring the replaced file back, so the owner is told of it.
   */
  private isExport(c: Change): boolean {
    const exported = c.status === 'A' ? this.exports.get(c.path) : undefined;
    return exported !== undefined && exported === this.hashOnDisk(c.path);
  }

  /** A hash of the file's bytes, or undefined when it can't be read. */
  private hashOnDisk(rel: string): string | undefined {
    try {
      return createHash('sha256')
        .update(readFileSync(join(this.cwd, rel)))
        .digest('hex');
    } catch {
      return undefined;
    }
  }

  /**
   * What rewinding to `cp` would change (as changedSince lists it) and which of those paths were changed outside
   * quail since: after a turn ended, or between turns (before a later checkpoint was taken). Those are the conflicts
   * the user must see before anything is overwritten, with whatever ignored file stands where the rewind would put
   * something (see unsavedInTheWay). And the owner's files that quail has deleted since, of which only a checkpoint the
   * rewind drops has a copy (see lastCopies). A git failure throws, so the caller restores nothing.
   */
  planRestore(cp: Checkpoint): Promise<{ changed: string[]; conflicts: string[]; untouched: Untouched }> {
    return this.exclusive(() => this.planNow(cp));
  }

  private async planNow(cp: Checkpoint): Promise<{ changed: string[]; conflicts: string[]; untouched: Untouched }> {
    const compared = await this.compareNow(cp);
    const { touched, untouched } = compared;
    const { conflicts, lastCopies } = await this.askedAbout(cp, compared);
    this.planned.set(cp.sha, { paths: new Set(touched.map((c) => c.path)), lastCopies });
    return { changed: touched.map(statusLine), conflicts, untouched };
  }

  /** What differs from `cp` now: what a rewind there would put back or delete, and what it leaves alone. */
  private async compareNow(cp: Checkpoint): Promise<Compared> {
    const changes = await this.changesNow(cp);
    const untouched = await this.untouchedBy(cp, changes);
    const isKept = keptTest(untouched);
    const isGuarded = (c: Change) => isKept(c.path) || this.isExport(c);
    const guarded = changes.filter(isGuarded).map((c) => c.path);
    return { changes, touched: changes.filter((c) => !isGuarded(c)), guarded, untouched };
  }

  /**
   * The paths a rewind to `cp` has to ask about first (see planRestore), from what compareNow found, and the last copies
   * among them. What the rewind leaves alone it can't overwrite, so there is nothing to ask about there.
   */
  private async askedAbout(cp: Checkpoint, { changes, touched, untouched }: Compared): Promise<Asked> {
    const rewinding = touched.map((c) => c.path);
    const planned = new Set(rewinding);
    const { outside, deleted } = await this.changedOutside(cp);
    const conflicts = new Set([...rewindConflicts(rewinding, [outside]), ...(await this.unsavedInTheWay(touched))]);
    const goes = (path: string) => planned.has(path) && !conflicts.has(path);
    const lastCopies = await this.notWithin([...conflicts], await this.lastCopies(cp, deleted, goes));
    for (const path of lastCopies.keys()) conflicts.add(path);
    // The rewind puts back neither what it asks about nor what it leaves alone.
    const isKept = keptTest(untouched);
    const kept = changes.filter((c) => isKept(c.path)).map((c) => c.path);
    const renamed = sameWords(changes, new Set([...conflicts, ...kept]));
    for (const path of renamed) if (planned.has(path)) conflicts.add(path);
    return { conflicts: [...conflicts], lastCopies };
  }

  /**
   * The paths changed outside quail since `cp` was taken, turn by turn: what differs between how quail left a turn and
   * the next checkpoint, or the disk now. And the paths to which quail's own turns then took such a change: a rewind
   * that deletes the owner's file under the name quail gave it loses it just the same (#494).
   *
   * `deleted` are those of them that went in a later turn, each with the checkpoint of that turn, which has the file.
   * Not the ones quail only renamed, nor the ones that went between turns: the owner deleted those.
   */
  private async changedOutside(cp: Checkpoint): Promise<{ outside: string[]; deleted: LastCopies }> {
    const owned = new Set<string>();
    const deleted = new Map<string, LastCopy>();
    for (let i = Math.max(0, this.list.indexOf(cp)); i < this.list.length; i++) {
      const start = this.list[i].sha;
      const next = this.list.at(i + 1);
      const end = next ? next.settled : this.settled;
      const later = next?.sha ?? (await this.git(['write-tree'])).stdout.trim();
      if (owned.size) {
        const changes = await this.changesBetween(start, end ?? later);
        const gone = changes.filter((c) => c.status === 'D' && c.was !== GITLINK_MODE && owned.has(c.path));
        const renamed = gone.length ? await this.renamedBetween(start, end ?? later) : [];
        for (const c of gone) if (!renamed.includes(c.path)) deleted.set(c.path, { sha: start, id: c.wasId });
        for (const path of await this.takenTo(start, changes, owned)) owned.add(path);
      }
      // No record of how the turn ended (its settle failed, or the conversation was reopened after it): everything
      // since it began may be the user's, quail's own edits included, and what went may be quail's doing. Asking about
      // too much beats overwriting silently.
      for (const path of await this.names([end ?? start, later])) {
        owned.add(path);
        if (end) deleted.delete(path); // the owner deleted it, or has made it again
      }
    }
    return { outside: [...owned], deleted };
  }

  /** The paths that went between two trees and whose file has another name in the second, changed or not. */
  private async renamedBetween(from: string, to: string): Promise<string[]> {
    const renames = await this.diff(['-M', '--diff-filter=R', '--name-status', '-z', from, to]);
    // `R<similarity>`, NUL, the old name, NUL, the new one, NUL.
    return renames.split('\0').filter((_, i) => i % 3 === 1);
  }

  /**
   * Of the owner's `deleted` files, those whose words a rewind to `cp` would leave in no file: `cp` does not have them,
   * under any name, and nor does the project now, but for the files the rewind changes unasked (`goes`) (#536).
   */
  private async lastCopies(cp: Checkpoint, deleted: LastCopies, goes: (path: string) => boolean): Promise<LastCopies> {
    const gone = [...deleted].filter(([path]) => !this.onDisk(path));
    if (!gone.length) return new Map();
    const words = new Set([EMPTY_BLOB]);
    // `<mode> <type> <id>`, TAB, the path.
    for (const entry of (await this.git(['ls-tree', '-r', '-z', cp.sha])).stdout.split('\0'))
      words.add(entry.split(/[ \t]/)[2]);
    // `<mode> <id> <stage>`, TAB, the path.
    for (const entry of (await this.git(['ls-files', '--stage', '-z'])).stdout.split('\0'))
      if (!goes(entry.slice(entry.indexOf('\t') + 1))) words.add(entry.split(' ')[1]);
    return new Map(gone.filter(([, copy]) => !words.has(copy.id)));
  }

  /**
   * What stands on disk where a rewind would put back a path that is staged no more, and is not staged itself: an
   * ignored file under a name quail freed (it moved `config.json` away and ignored the name, and the owner wrote a
   * new one), a folder with ignored files in it where the checkpoint has a file, or an ignored file where it has a
   * folder. Or a file in a folder that is a repository to git now (see reposLeftAlone): git lists nothing in there. No
   * snapshot holds a copy, not even the one a rewind takes first. A file quail's calls made there is not listed: quail
   * generated again what it had deleted.
   */
  private async unsavedInTheWay(changes: Change[]): Promise<string[]> {
    const listings: Listings = new Map();
    const gone = changes.filter((c) => c.status === 'D').map((c) => this.standingAt(c.path, listings));
    const standing = [...new Set(gone.filter((path) => path !== undefined))];
    const unsaved: string[] = [];
    for (const chunk of chunks(standing)) {
      // Without --exclude-standard, untracked means ignored files too.
      const list = ['ls-files', '--others', '--directory', '--no-empty-directory', '-z', '--', ...chunk];
      unsaved.push(...(await this.git(['--literal-pathspecs', ...list])).stdout.split('\0').filter(Boolean));
    }
    // A path is in the way when it is one of those names or a folder above one.
    const taken = new Set(unsaved.flatMap((name) => withParents(nameKey(name))));
    const repos = await this.reposAround(standing);
    const isUnsaved = (path: string) => taken.has(nameKey(path)) || repos.some((repo) => isUnder(path, repo));
    return standing.filter((path) => isUnsaved(path) && !this.madeByCalls(path));
  }

  /** What is on disk in the way of a file at `path`: that path itself, or a file where it needs a folder. */
  private standingAt(path: string, listings: Listings): string | undefined {
    for (const at of withParents(path)) {
      try {
        const isFolder = lstatSync(join(this.cwd, at)).isDirectory();
        // As the disk spells it: that is the name git lists it under.
        if (at === path || !isFolder) return this.diskSpelling(at, listings) ?? at;
      } catch {
        return undefined; // nothing there
      }
    }
    return undefined;
  }

  /**
   * Of these last copies, those whose words are not all in one of the files the rewind asks about already: a note that
   * quail renamed and changed in one command is one question, not two.
   */
  private async notWithin(asked: string[], copies: LastCopies): Promise<LastCopies> {
    if (!copies.size || !asked.length) return copies;
    const texts = (await mapLimit(asked, 16, (path) => readSide(join(this.cwd, path)))).map(textOf);
    const left = new Map<string, LastCopy>();
    for (const [path, copy] of copies) {
      const [side] = await this.sidesAt(copy.sha, [path]);
      if (!texts.some((text) => hasAllWords(textOf(side), text))) left.set(path, copy);
    }
    return left;
  }

  /**
   * For each path, what is on disk now and what rewinding to `cp` would put there. A fixed number of git processes
   * however many paths there are (a branch switch can make hundreds of conflicts), and files over MAX_DIFF_BYTES are
   * described rather than read. A file of the owner's that quail deleted is shown as the plan found its last copy.
   */
  conflicts(cp: Checkpoint, paths: string[]): Promise<Conflict[]> {
    return this.exclusive(() => this.conflictsNow(cp, paths, this.planned.get(cp.sha)?.lastCopies));
  }

  private async conflictsNow(cp: Checkpoint, paths: string[], lastCopies?: LastCopies): Promise<Conflict[]> {
    const restored = await this.sidesAt(cp.sha, paths);
    const now = await mapLimit(paths, 16, (p) => readSide(join(this.cwd, p)));
    const missing = paths.filter((_, i) => now[i].kind === 'missing');
    const copies = new Map<string, FileSide>();
    for (const [sha, lost] of this.lastCopiesOf(missing, lastCopies))
      for (const [i, side] of (await this.sidesAt(sha, lost)).entries()) copies.set(lost[i], side);
    return paths.map((path, i): Conflict => {
      const copy = copies.get(path);
      return copy
        ? { path, now: copy, restored: restored[i], gone: true }
        : { path, now: now[i], restored: restored[i] };
    });
  }

  /** Which of these paths are among `lastCopies`, by the checkpoint that holds each. */
  private lastCopiesOf(paths: string[], lastCopies?: LastCopies): Map<string, string[]> {
    const bySha = new Map<string, string[]>();
    for (const path of paths) {
      const sha = lastCopies?.get(path)?.sha;
      if (sha) bySha.set(sha, [...(bySha.get(sha) ?? []), path]);
    }
    return bySha;
  }

  /** What a checkpoint's commit holds at each path, read by mode from one `ls-tree` and one `cat-file --batch`. */
  private async sidesAt(sha: string, paths: string[]): Promise<FileSide[]> {
    const entries = new Map<string, { mode: string; type: string; oid: string; size: number }>();
    for (const chunk of chunks(paths)) {
      const { stdout } = await this.git(['--literal-pathspecs', 'ls-tree', '-z', '-l', sha, '--', ...chunk]);
      for (const rec of stdout.split('\0')) {
        const m = /^(\d+) (\w+) ([0-9a-f]+) +(\S+)\t(.*)$/s.exec(rec);
        if (m) entries.set(m[5], { mode: m[1], type: m[2], oid: m[3], size: Number(m[4]) });
      }
    }
    const wanted = [...entries.values()].filter((e) => e.type === 'blob' && e.size <= MAX_DIFF_BYTES).map((e) => e.oid);
    const blobs = await catBlobs(this.store, wanted);
    return paths.map((p): FileSide => {
      const e = entries.get(p);
      if (!e) return { kind: 'missing' };
      if (e.type === 'tree') return { kind: 'directory' };
      if (e.type !== 'blob') return { kind: 'other' };
      if (e.size > MAX_DIFF_BYTES) return { kind: 'large', size: e.size, id: e.oid };
      const bytes = blobs.get(e.oid);
      if (!bytes) throw new Error(`the checkpoint's copy of ${p} is missing`);
      return e.mode === '120000' ? { kind: 'symlink', target: bytes.toString('utf8') } : { kind: 'file', bytes };
    });
  }

  /**
   * What `git diff` prints. A nested repository is compared by its commit alone, and always: without the words for that
   * git goes by the project's .gitmodules, and says nothing of one that has `ignore = all` there.
   */
  private async diff(args: string[]): Promise<string> {
    return (await this.git(['diff', '--ignore-submodules=dirty', ...args])).stdout;
  }

  /** What a diff of these `sides` finds, renames split into a delete and an add, with the full id of each content. */
  private async changesBetween(...sides: string[]): Promise<Change[]> {
    return rawChanges(await this.diff(['--raw', '--no-abbrev', '--no-renames', '-z', ...sides]));
  }

  /** The paths a diff names, renames split into a delete and an add so each side can be compared on its own. */
  private async names(args: string[]): Promise<string[]> {
    return (await this.diff([...args, '--name-only', '--no-renames', '-z'])).split('\0').filter(Boolean);
  }

  /**
   * Restore the work tree to a checkpoint, including deleting files created since. Paths in `keep` are left exactly as
   * they are; everything else goes back to the checkpoint. Everything, that is, but nested repositories, what stands
   * where one was, and files the checkpoint may be missing (see Untouched): the checkpoint holds no copy of them, so
   * the rewind keeps its hands off them and `untouched` says which they were. `changed` lists what it did restore or
   * delete, and the kept paths. A file saved after it was compared stops the restore before it touches anything: it
   * throws FilesChanged.
   *
   * To keep a file that quail deleted since (see lastCopies) is to put its last copy back.
   */
  restore(cp: Checkpoint, rules: RestoreRules = {}): Promise<Restored> {
    return this.exclusive(() => this.restoreNow(cp, rules));
  }

  /**
   * Take note of the paths a restore is about to replace or delete, just staged, and return the check it makes right
   * before the first one goes: it throws FilesChanged when any but the ones in `keep` was saved since. A path the index holds is compared with
   * its staged copy, so one that was only touched is no change. One that is gone (the restore brings it back) is in no
   * index, and is compared with what stood there when this was called: usually nothing.
   */
  private lastLook(targets: Change[]): (keep: Set<string>) => Promise<void> {
    const paths = new Set(targets.map((c) => c.path));
    const gone = targets.filter((c) => c.status === 'D').map((c) => c.path);
    const stood = gone.map((path) => standing(join(this.cwd, path)));
    return async (keep) => {
      const saved = (await this.names(['--ignore-submodules=all'])).some((p) => paths.has(p) && !keep.has(p));
      const isNew = (path: string, i: number) => !keep.has(path) && standing(join(this.cwd, path)) !== stood[i];
      if (saved || gone.some(isNew)) throw new FilesChanged();
    };
  }

  private async restoreNow(cp: Checkpoint, { keep: keepPaths = [], seen }: RestoreRules): Promise<Restored> {
    let compared = await this.compareNow(cp);
    let lastLook = this.lastLook(compared.touched);
    if (seen) {
      const { conflicts, lastCopies } = await this.askedAbout(cp, compared);
      if (!sameConflicts(seen, await this.conflictsNow(cp, conflicts, lastCopies))) throw new FilesChanged();
    }
    // A last copy that comes back is one more file to compare; what was compared must not have changed by then.
    if (this.lastCopiesOf(keepPaths, this.planned.get(cp.sha)?.lastCopies).size) {
      await lastLook(new Set(keepPaths));
      await this.putBackCopies(cp, keepPaths);
      compared = await this.compareNow(cp);
      lastLook = this.lastLook(compared.touched);
    }
    const { changes, guarded, untouched } = compared;
    // Guarded paths go the way of kept ones: an export stays, and so do the files standing where a repository was.
    const keep = new Set([...keepPaths, ...guarded]);
    // So does the other name of a kept file that was renamed by case only, whichever of the two was kept: deleting or
    // writing the other would delete or replace that file. It is not reported as restored either.
    const keptByKey = byFoldedKey(keep);
    const isKeptFile = (path: string) => keptByKey.get(foldedKey(path))?.some((kept) => this.isOneFile(path, kept));
    const aliases = changes.filter((c) => !keep.has(c.path) && isKeptFile(c.path));
    for (const c of aliases) keep.add(c.path);
    const left = new Set([...guarded, ...aliases.map((c) => c.path)]);
    const changed = changes.filter((c) => !left.has(c.path)).map(statusLine);
    this.refuseUnplanned(cp, changes, keep);
    // Save the current state first so a rewind can itself be undone via the shadow repo's history.
    await this.git([
      'commit',
      '--quiet',
      '--allow-empty',
      '--no-verify',
      '-m',
      `before rewind to ${cp.sha.slice(0, 8)}`,
    ]);
    const before = (await this.git(['rev-parse', 'HEAD'])).stdout.trim();
    const targets = changed.map((c) => c.split('\t').at(-1) ?? '').filter((p) => !keep.has(p));
    const modes = this.fileModes(targets);
    const spellings = this.otherSpellings(changes.filter((c) => c.status === 'M' && !keep.has(c.path)));
    try {
      // Never `reset --hard`: it would also put back a file that was as `cp` has it when compared, and saved since.
      await this.restoreExcept(cp, keep, before, lastLook);
    } catch (e) {
      if (e instanceof RestoreError || e instanceof FilesChanged) throw e;
      this.restoreModes(modes); // the files git did write back keep their permissions and names too
      this.restoreSpellings(spellings);
      throw await this.partialFailure(cp, targets, before, e);
    }
    this.restoreModes(modes);
    this.restoreSpellings(spellings);
    // Kept files differ from the checkpoint, so measuring later changes from it keeps them flagged for a later rewind.
    this.settled = cp.sha;
    this.turnTree = undefined;
    const dropped = this.list.filter((c) => c.time > cp.time);
    this.list = this.list.filter((c) => c.time <= cp.time);
    this.elsewhere = this.elsewhere.filter((c) => c.time <= cp.time);
    this.planned.clear();
    await Promise.all(dropped.map((c) => rm(this.heldRecord(c), { force: true }).catch(() => {})));
    return { changed, untouched };
  }

  /**
   * Stop a rewind that would change a path its plan did not list, before it touches anything: nobody was asked about
   * that one. A file made since the plan is one; the other is a git command that failed for the plan, which then kept
   * a file without a question, and works for the rewind (#363). A rewind nobody planned has nothing to compare with.
   */
  private refuseUnplanned(cp: Checkpoint, changes: Change[], keep: Set<string>) {
    const planned = this.planned.get(cp.sha)?.paths;
    const unseen = planned && changes.find((c) => !keep.has(c.path) && !planned.has(c.path));
    if (!unseen) return;
    const why = `${unseen.path} changed since the files were compared`;
    throw new RestoreError(why, [], [], '', this.gitDir, true);
  }

  /**
   * Put back the last copies of the kept files that quail deleted, before the rewind does anything else: from then on
   * they are kept files like any other. When something stands in the place of one, nothing is rewound. A repository does,
   * unless the file can go back there (see reposLeftAlone): with a file of it in the index it would be a plain folder.
   */
  private async putBackCopies(cp: Checkpoint, keep: string[]) {
    const bySha = this.lastCopiesOf(keep, this.planned.get(cp.sha)?.lastCopies);
    const refuse = (why: string) => {
      throw new RestoreError(why, [], [], '', this.gitDir, true);
    };
    const back = [...bySha.values()].flat();
    const repos = await this.gitlinks();
    for (const [sha, paths] of bySha) {
      const { time = 0 } = this.list.find((c) => c.sha === sha) ?? {};
      repos.push(...(await this.reposLeftAlone(paths, time)));
    }
    for (const path of back) {
      const around = repos.find((repo) => isUnder(path, repo));
      if (around)
        refuse(`${path} can't be put back while the git repository ${around}/ is in the way; move it and try again`);
      // git would make room for it: a file standing where it needs a folder would be deleted.
      const isBlocker = (at: string) => !!this.onDisk(at) && (at === path || !this.onDisk(at)?.isDirectory());
      const blocker = withParents(path).find(isBlocker);
      if (blocker) refuse(`${path} can't be put back while ${blocker} is in the way; move it and try again`);
    }
    const clash = inTheWay(back, back);
    // Neither is there to be moved. The checkpoint of the turn that deleted one has that one.
    if (clash)
      refuse(
        `${clash.path} and ${clash.kept} can't both be put back, since a file and a folder can't have the same name; ` +
          'to get one of them, rewind to the turn that deleted it',
      );
    for (const [sha, paths] of bySha)
      for (const chunk of chunks(paths)) await this.git(['--literal-pathspecs', 'checkout', sha, '--', ...chunk]);
  }

  /** The permission bits of the regular files at these project-relative paths, read before a restore replaces them. */
  private fileModes(paths: string[]): Map<string, number> {
    const modes = new Map<string, number>();
    for (const p of paths) {
      try {
        const st = lstatSync(join(this.cwd, p));
        if (st.isFile()) modes.set(p, st.mode & 0o7777);
      } catch {
        // gone: the restore recreates it, and git has only the executable bit to give it
      }
    }
    return modes;
  }

  /**
   * Put back the permissions a restore lost: git records only the executable bit, so a file it writes comes out as
   * 0644 or 0755 under the umask, and a 0600 secrets file would turn world-readable. A file keeps the mode it had
   * unless the checkpoint disagrees about the executable bit, which then wins (a rewind of a chmod +x). Best effort:
   * a file that can't be changed stays as git wrote it.
   */
  private restoreModes(modes: Map<string, number>) {
    for (const [p, mode] of modes) {
      try {
        const file = join(this.cwd, p);
        const st = lstatSync(file);
        if (!st.isFile() || (st.mode & 0o7777) === mode) continue;
        if (((st.mode & 0o111) !== 0) !== ((mode & 0o111) !== 0)) continue;
        chmodSync(file, mode);
      } catch {
        // gone, or not ours to change
      }
    }
  }

  /** The changed files whose name on disk differs in case from the one git holds: git's name, and the disk's. */
  private otherSpellings(modified: Change[]): Map<string, string> {
    const listings: Listings = new Map();
    const other = new Map<string, string>();
    for (const { path } of modified) {
      const spelled = this.diskSpelling(path, listings);
      if (spelled !== undefined && spelled !== path) other.set(path, spelled);
    }
    return other;
  }

  /**
   * Give files a restore wrote the names they had on disk. After a rename by case only git goes on using the old
   * name, so it wrote README.md where Readme.md stood. Best effort, like restoreModes.
   */
  private restoreSpellings(spellings: Map<string, string>) {
    for (const [path, spelled] of spellings) {
      try {
        renameSync(join(this.cwd, path), join(this.cwd, spelled));
      } catch {
        // gone, or not ours to rename
      }
    }
  }

  /**
   * After a git step failed partway through a restore: which of `targets` now match the checkpoint and which don't,
   * as an error that says so and how to get the pre-rewind files back. Never claims a full restore.
   */
  private async partialFailure(cp: Checkpoint, targets: string[], before: string, e: unknown): Promise<RestoreError> {
    const why = ((e as { stderr?: string }).stderr || (e as Error).message || String(e)).trim().split('\n')[0];
    let still: Set<string>;
    try {
      await this.stage();
      still = new Set(await this.names(['--cached', cp.sha]));
    } catch {
      still = new Set(targets); // can't tell: say nothing was restored rather than claim too much
    }
    const restored = targets.filter((p) => !still.has(p));
    const notRestored = targets.filter((p) => still.has(p));
    return new RestoreError(why, restored, notRestored, before, this.gitDir);
  }

  /**
   * Put every changed path but `keep` back as `cp` has it: files created since are removed, the rest checked out. Path
   * by path also when nothing is kept: `reset --hard` puts back every file it finds changed, so one that was the same
   * when the files were compared and was saved since would be lost, with nobody asked about it.
   * Every file to remove is checked first, so a path that changed shape since the plan (a file that became a folder)
   * stops the rewind before anything is touched. So does a kept path that a restored one would have to replace, and a
   * git repository: git lists no `.git`, so nobody was told of the commits that would go.
   */
  private async restoreExcept(
    cp: Checkpoint,
    keep: Set<string>,
    before: string,
    lastLook: ReturnType<Checkpoints['lastLook']>,
  ) {
    const status = await this.diff(['--cached', '--name-status', '--no-renames', '-z', cp.sha]);
    const fields = status.split('\0').filter(Boolean);
    const added: string[] = [];
    const back: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [status, path] = [fields[i], fields[i + 1]];
      if (keep.has(path)) continue;
      (status === 'A' ? added : back).push(path);
    }
    const odd = added.filter((p) => {
      try {
        const st = lstatSync(join(this.cwd, p));
        return !st.isFile() && !st.isSymbolicLink();
      } catch {
        return false; // already gone: nothing to remove
      }
    });
    if (odd.length)
      throw new RestoreError(
        `${odd.join(', ')} ${odd.length === 1 ? 'is' : 'are'} no longer a plain file`,
        [],
        [...added, ...back],
        before,
        this.gitDir,
        true,
      );
    // git makes room for a path it checks out: it would delete a kept file standing in or over that path.
    const clash = inTheWay(back, [...keep]);
    const repo = clash ? undefined : await this.repositoryInTheWay(back);
    const blocked = clash ? `${clash.path} can't be restored while ${clash.kept}, which the rewind keeps,` : repo;
    if (blocked)
      throw new RestoreError(
        `${blocked} is in the way; move it and try again`,
        [],
        [...added, ...back],
        before,
        this.gitDir,
        true,
      );
    await lastLook(keep);
    // --literal-pathspecs: a file named `*.txt` is that file, not every .txt file.
    for (const chunk of chunks(added)) await this.git(['--literal-pathspecs', 'rm', '-q', '-f', '--', ...chunk]);
    for (const chunk of chunks(back)) await this.git(['--literal-pathspecs', 'checkout', cp.sha, '--', ...chunk]);
  }

  /** The start of a sentence on the first of these paths where a folder is now that is or holds a git repository. */
  private async repositoryInTheWay(paths: string[]): Promise<string | undefined> {
    for (const path of paths) {
      const repo = this.onDisk(path)?.isDirectory() ? await repositoryIn(join(this.cwd, path)) : undefined;
      if (repo) return `${path} can't be restored while the git repository ${relative(this.cwd, repo)}/`;
    }
    return undefined;
  }
}

/**
 * Whether a file was made before (negative) or after (positive) a moment (see Checkpoints.moment). On the Mac its
 * inode number tells: APFS gives each new file the next one, and nothing changes it (24,000 files made by eight
 * processes at once were all in order). The creation time does not tell there: a copy that keeps its dates (`cp -p`,
 * Node's copyFile, an archive unpacked) sets it back. On Linux it does, since no program can set it, and the numbers
 * are used again; and it has to for a file on another disk than the moment's.
 */
function madeOrder(file: BigIntStats, moment: BigIntStats): bigint {
  if (process.platform === 'darwin' && file.dev === moment.dev) return file.ino - moment.ino;
  return file.birthtimeNs - moment.birthtimeNs;
}

/** Whether a file was made while a tool call ran. */
const madeWithin = (file: BigIntStats, { from, until }: ToolSpan) =>
  madeOrder(file, from) >= 0n && madeOrder(file, until) <= 0n;

/** The last of `items` that passes `test`, by halving: they are in order, and none after one that fails passes. */
function lastThat<T>(items: T[], test: (item: T) => boolean): T | undefined {
  let [low, high] = [0, items.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (test(items[middle])) low = middle + 1;
    else high = middle;
  }
  return items[low - 1];
}

/** Where the last copy of a deleted file is: the checkpoint that holds it, and the id of its content. */
interface LastCopy {
  sha: string;
  id: string;
}

/** Last copies by the path of the file that went. */
type LastCopies = Map<string, LastCopy>;

/** What a rewind asks about first: the paths, and which of them are gone but for a last copy. */
interface Asked {
  conflicts: string[];
  lastCopies: LastCopies;
}

/** The disk against a checkpoint: all that differs, what a rewind there would change, and what it leaves alone. */
interface Compared {
  changes: Change[];
  touched: Change[];
  /** The paths of `changes` that are not in `touched`: the untouched ones, and exports. */
  guarded: string[];
  untouched: Untouched;
}

/** One path that differs between a checkpoint and the staged work tree: git's status letter and the mode on each side. */
interface Change {
  status: string;
  path: string;
  /** The mode in the checkpoint; `000000` when the checkpoint has no such path. */
  was: string;
  /** The mode staged now; `000000` when the path is gone. */
  now: string;
  /** The blob (or commit) id on each side, as git printed it: all zeros when there is none or git did not hash. */
  wasId: string;
  nowId: string;
}

/** `git diff --raw -z` output as changes: `:<was> <now> <id> <id> <status>`, NUL, the path, NUL. */
function rawChanges(stdout: string): Change[] {
  const fields = stdout.split('\0');
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(fields[i]);
    // Fail closed: a record that can't be read stops the rewind before anything is touched.
    if (!m) throw new Error(`could not read git's list of changes (${fields[i].slice(0, 40)})`);
    changes.push({ was: m[1], now: m[2], wasId: m[3], nowId: m[4], status: m[5], path: fields[i + 1] });
  }
  return changes;
}

/** One stretch for which a path is known to have had a file (see Checkpoints.readReplaced). */
interface Span {
  /** The first and last time, in ms. */
  from: number;
  until: number;
  /** The inode of the first file of the stretch, as heldInodes has them. */
  inode: number;
  /** The file quail last saw there (see Checkpoints.identify). */
  seen: string;
}

const isSpan = (s: Span) => [s?.from, s?.until, s?.inode].every(Number.isFinite) && typeof s.seen === 'string';

/**
 * A path as the records of replaced and ignored files compare it: one spelling for the names the Mac's file system
 * calls one file.
 */
const replacedKey = (path: string) => path.normalize('NFC').toLowerCase();

/** The key two spellings of a name share when they may be one file: upper case last, since `ς` and `σ` share `Σ`. */
const foldedKey = (path: string) => replacedKey(path).toUpperCase();

/** Names by their foldedKey: each key with the names that share it. */
function byFoldedKey(names: Iterable<string>): Map<string, string[]> {
  const byKey = new Map<string, string[]>();
  for (const name of names) {
    const key = foldedKey(name);
    const alike = byKey.get(key);
    if (alike) alike.push(name);
    else byKey.set(key, [name]);
  }
  return byKey;
}

/** A path as git compares it on the Mac (`core.ignorecase`): only the letters A to Z lose their case. */
const asciiLower = (path: string) => path.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** The names in the project folders read so far: by folder, then by foldedKey (see Checkpoints.diskSpelling). */
type Listings = Map<string, Map<string, string[]>>;

/** A file or folder name as isUnderAny looks it up: its replacedKey, without the slash git puts after a folder. */
const nameKey = (name: string) => replacedKey(name).replace(/\/+$/, '');

/** A path with the folders above it, the outermost first: `a`, `a/b`, `a/b/c`. */
function withParents(path: string): string[] {
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** Whether a project-relative path is one of `names` (as nameKey has them) or inside one. */
function isUnderAny(path: string, names: Set<string>): boolean {
  return withParents(replacedKey(path)).some((name) => names.has(name));
}

/** A change as the `status<TAB>path` line changedSince and restore report. */
const statusLine = (c: Change) => `${c.status}\t${c.path}`;

/** What is at a path, in a word that changes when it is replaced or saved: '' for nothing. */
function standing(abs: string): string {
  try {
    const st = lstatSync(abs);
    return st.isDirectory() ? 'folder' : [st.ino, st.size, st.mtimeMs].join(' ');
  } catch (e) {
    const { code = 'unreadable' } = e as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? '' : code;
  }
}

/**
 * What a rewind leaves exactly as it is, because the checkpoint holds no copy of it. Folders first: a nested
 * repository is one commit id in a snapshot (#191).
 * - `nested`: git repositories of their own, now. Nothing in them is restored.
 * - `former`: a repository when the checkpoint was taken, plain files now (#192). To the checkpoint those files were
 *   "made since", so an ordinary rewind would delete them; they are kept.
 * - `lost`: a repository when the checkpoint was taken, gone now. The rewind can't bring it back.
 * Then files the rewind would have deleted as made since, and can't show were (#205, see untouchedBy):
 * - `leftOut`: names the checkpoint recorded as left out (a file git could not read, a repository with no commit),
 *   as git gave them, under which something is staged now; and files that were ignored then, or may have been (#212).
 * - `older`: files created before the checkpoint was taken that it does not hold.
 * And files the rewind would have restored over or deleted, whose present content no snapshot holds (#206):
 * - `tooBig`: files over the size limit now that the checkpoint holds an earlier, smaller copy of.
 */
export interface Untouched {
  nested: string[];
  former: string[];
  lost: string[];
  leftOut: string[];
  older: string[];
  tooBig: string[];
}

/** An Untouched with nothing in it. */
const NOTHING_UNTOUCHED: Untouched = { nested: [], former: [], lost: [], leftOut: [], older: [], tooBig: [] };

/** What restore() did: the `status<TAB>path` lines it restored, deleted or kept, and what it left alone. */
export interface Restored {
  changed: string[];
  untouched: Untouched;
}

/**
 * A test for whether a path is one of the untouched folders or files, or lies inside one. Compared as isUnder does,
 * without case: on the Mac's file system `app/src` is inside a folder the checkpoint knew as `App`, and a wrong yes
 * only keeps a file. The names are prepared once, since a rewind can keep thousands of files among as many changes.
 */
function keptTest(u: Untouched): (path: string) => boolean {
  const kept = [...u.nested, ...u.former, ...u.lost, ...u.leftOut, ...u.older, ...u.tooBig];
  const names = new Set(kept.map(nameKey));
  return (path) => isUnderAny(path, names);
}

/**
 * Whether a project-relative path is `folder` (a name as git gave it, perhaps with a trailing slash) or inside it.
 * Compared without case and in one Unicode form, as overlaps does.
 */
function isUnder(path: string, folder: string): boolean {
  const [p, f] = [path, folder].map((x) => x.normalize('NFC').toLowerCase().replace(/\/+$/, ''));
  return p === f || p.startsWith(`${f}/`);
}

/**
 * The first path to restore that a kept path stands inside (the path must become a file again) or over (the path
 * needs a folder where the kept file is), with that kept path. Compared without case: on the Mac's file system a
 * file `Data` is in the way of `data/x.txt` too, and a wrong yes only stops the rewind.
 */
function inTheWay(restoring: string[], kept: string[]): { path: string; kept: string } | undefined {
  const keptAt = new Map(kept.map((path) => [foldedKey(path), path]));
  const keptUnder = new Map(
    kept.flatMap((path) =>
      withParents(foldedKey(path))
        .slice(0, -1)
        .map((at) => [at, path]),
    ),
  );
  for (const path of restoring) {
    const above = withParents(foldedKey(path));
    const key = above.pop() ?? '';
    const blocker = keptUnder.get(key) ?? keptAt.get(above.find((at) => keptAt.has(at)) ?? '');
    if (blocker) return { path, kept: blocker };
  }
  return undefined;
}

/** How restore() goes about it. */
export interface RestoreRules {
  /** Paths left exactly as they are: the conflicts the owner chose to keep. */
  keep?: string[];
  /** The conflicts the owner was shown, [] for none: when others are found now, nothing is restored (FilesChanged). */
  seen?: Conflict[];
}

/** A restore that touched nothing: files were saved after they were compared, and it would have overwritten them. */
export class FilesChanged extends Error {
  constructor() {
    super('files changed just now');
    this.name = 'FilesChanged';
  }
}

/**
 * A rewind that did not finish: which paths went back to the checkpoint, which didn't, and the shadow commit holding
 * every file as it was just before the rewind started, so the user can take any of them back.
 */
export class RestoreError extends Error {
  constructor(
    why: string,
    readonly restored: string[],
    readonly notRestored: string[],
    readonly before: string,
    gitDir: string,
    nothingChanged = false,
  ) {
    // Names and git's own words reach a notice: on one line and as they are written, like the names in the others.
    const list = (paths: string[]) =>
      paths.slice(0, 10).map(nameInOneLine).join(', ') + (paths.length > 10 ? ', …' : '');
    const reason = nameInOneLine(why);
    const head = nothingChanged
      ? `Nothing was rewound: ${reason}. Run /rewind again to see the files as they are now.`
      : `Rewind stopped partway (${reason}). ` +
        (restored.length ? `Restored: ${list(restored)}. ` : 'No file was restored. ') +
        (notRestored.length ? `Not restored: ${list(notRestored)}.` : '');
    super(
      nothingChanged
        ? head
        : `${head} Every file as it was before the rewind is saved; to take one back: ` +
            `git --git-dir=${gitDir} --work-tree=. checkout ${before.slice(0, 12)} -- <path>`,
    );
    this.name = 'RestoreError';
  }
}

/** The paths `git ls-files --stage -z` lists as gitlinks: nested repositories, held as a commit id with no files. */
export function gitlinkPaths(staged: string): string[] {
  return staged
    .split('\0')
    .filter((entry) => entry.startsWith(`${GITLINK_MODE} `))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

/**
 * Whether two project-relative paths are the same, or one lies inside the other. Compared without case and in one
 * Unicode form: on the Mac's file system `APP/src` is inside `app`, and a wrong "yes" here only costs a question.
 */
function overlaps(a: string, b: string): boolean {
  const [x, y] = [a, b].map((p) => p.normalize('NFC').toLowerCase().replace(/\/+$/, ''));
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** How git's message about a file or repository it could not add starts; the name follows in quotes. */
const NOT_INDEXED = 'error: unable to index file ';

/**
 * The folders git's stderr says it could not open, as candidates only: the name comes out of a message a file name
 * can forge (see leftOutBy), so the caller checks each one on disk.
 */
function unopenedFolders(stderr: string): string[] {
  return [...stderr.matchAll(/^warning: could not open directory '([\s\S]+?)': /gm)].map((m) => m[1]);
}

/** Whether `path` is a folder whose entries can't be read. A path that is not there is not one. */
function isClosedFolder(path: string): boolean {
  try {
    if (!lstatSync(path).isDirectory()) return false;
    readdirSync(path);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EACCES' || (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A name as git writes it into a message: control characters but tab and line feed become `?`. */
function asGitPrints(name: string): string {
  return name.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '?');
}

/** How many paths a notice names before it counts the rest. */
const LEFT_OUT_NAMED = 3;

/**
 * `a, b and c`, or the first few names and how many more: `a, b, c and 2 more`. Each name is on one line, with
 * what can't be seen in it written out: a file or folder name can hold any character, a line break among them.
 */
export function nameList(names: string[]): string {
  const paths = names.map(nameInOneLine);
  const named = paths.length > LEFT_OUT_NAMED ? paths.slice(0, LEFT_OUT_NAMED) : paths.slice(0, -1);
  const last = paths.length > LEFT_OUT_NAMED ? `${paths.length - LEFT_OUT_NAMED} more` : paths.at(-1);
  return named.length ? `${named.join(', ')} and ${last}` : `${last}`;
}

/** The notice that snapshots leave these paths out: the first few by name, then how many more. */
export function leftOutNotice(paths: string[]): string {
  const them = paths.length === 1 ? 'it' : 'them';
  return `Checkpoints leave out ${nameList(paths)} because git could not add ${them} (an unreadable file, or a repository with no commit yet or with settings git can't read), so /rewind can't restore ${them}. Make ${them} readable, or commit there, to include ${them}.`;
}

/** The notice that snapshots hold no copy of these files because of their size. */
export function tooBigNotice(paths: string[]): string {
  const [are, them] = paths.length === 1 ? ['it is', 'it'] : ['each is', 'them'];
  return `Checkpoints leave out ${nameList(paths)} because ${are} over ${SIZE_LIMIT}, so /rewind can't restore ${them}.`;
}

/** The notice that these folders are repositories of their own, which a snapshot holds as a commit id with no files. */
export function nestedRepoNotice(paths: string[]): string {
  const [each, them] = paths.length === 1 ? ['it', 'it'] : ['each', 'them'];
  const folders = nameList(paths.map((p) => `${p}/`));
  return `Checkpoints don't cover ${folders}: ${each} is a git repository of its own, so /rewind can't restore files in ${them}. Commit there before a risky change.`;
}

/**
 * Whether a failed `git add --ignore-errors` only skipped files: it exited 1, the status git keeps for "some files
 * could not be added", and never died (isDeath). A timeout or a missing git has no exit code.
 */
function skippedFilesOnly(e: unknown): boolean {
  return (e as { code?: unknown }).code === 1 && !isDeath(e);
}

/**
 * Whether git gave up by itself: it exits 128 then, mostly with a `fatal:` line. One that was stopped, or could not start,
 * does neither.
 */
function isDeath(e: unknown): boolean {
  const { code, stderr = '' } = e as { code?: unknown; stderr?: string };
  return code === 128 || /^fatal:/m.test(stderr);
}

/**
 * `abs` relative to the project, by the project's path as given or its real path (/undo holds real paths, and a
 * macOS temp folder is a symlink away from its real one). Undefined when it's outside the project.
 */
function projectPath(cwd: string, abs: string): string | undefined {
  const roots = [cwd];
  try {
    roots.push(realpathSync(cwd));
  } catch {}
  for (const root of roots) {
    const rel = relative(root, abs);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  }
  return undefined;
}

/** Whether any segment of the project-relative path is a regenerable build or dependency folder. */
function isRegenerable(rel: string): boolean {
  return rel.split('/').some((segment) => REGENERABLE_FOLDERS.includes(segment));
}

/**
 * The first folder with a `.git`, in whatever state that is: `folder` or one in it, at any depth. One that can't be read
 * is passed over, as git can't delete what is in it.
 */
async function repositoryIn(folder: string): Promise<string | undefined> {
  const folders = [folder];
  // The list grows with the folders in each.
  for (const at of folders) {
    const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
    if (entries.some((entry) => entry.name.toLowerCase() === '.git')) return at;
    for (const entry of entries) if (entry.isDirectory()) folders.push(join(at, entry.name));
  }
  return undefined;
}

/** The names in a folder, `limit` of them at most: one with 100,000 is not read to its end. */
function firstNames(folder: string, limit: number): string[] {
  const names: string[] = [];
  const dir = opendirSync(folder);
  try {
    while (names.length < limit) {
      const entry = dir.readSync();
      if (!entry) break;
      names.push(entry.name);
    }
  } finally {
    dir.closeSync();
  }
  return names;
}

/** The kinds of file in EXCLUDES (`*.log`, `.DS_Store`), as one pattern for a name. */
const NEVER_HELD = new RegExp(
  `^(${EXCLUDES.filter((e) => !e.endsWith('/'))
    .map((e) => e.replaceAll('.', '\\.').replaceAll('*', '.*'))
    .join('|')})$`,
);

/** What tells whether a file is the same still, with the same content. */
const versionOf = (file: BigIntStats) => `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;

/** The text of a file; empty for what has none. */
const textOf = (side: FileSide) => (side.kind === 'file' && !isBinary(side.bytes) ? side.bytes.toString() : '');

/** Whether no snapshot takes a file of this name, whatever the project ignores. */
const isNeverHeld = (name: string) => NEVER_HELD.test(name);

/** `f` over `items`, at most `limit` at a time, results in order. */
async function mapLimit<T, R>(items: T[], limit: number, f: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * The bytes of each blob, from one `git cat-file --batch` that reads the ids on stdin. Its output is a header line
 * (`<oid> blob <size>`) and then exactly `size` bytes and a newline per object, so binary content parses safely.
 */
function catBlobs(store: Store, oids: string[]): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  if (!oids.length) return Promise.resolve(out);
  return new Promise((resolve, reject) => {
    const { program, rest, env } = storeCommand(store, ['cat-file', '--batch']);
    const child = spawn(program, rest, { stdio: ['pipe', 'pipe', 'pipe'], env });
    const parts: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout.on('data', (b: Buffer) => parts.push(b));
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `git cat-file exited with ${code}`));
      const all = Buffer.concat(parts);
      let at = 0;
      while (at < all.length) {
        const eol = all.indexOf(10, at);
        if (eol < 0) break;
        const [oid, type, size] = all.subarray(at, eol).toString().split(' ');
        at = eol + 1;
        if (type === 'missing' || size === undefined) continue;
        out.set(oid, all.subarray(at, at + Number(size)));
        at += Number(size) + 1;
      }
      resolve(out);
    });
    child.stdin.on('error', () => {}); // an early exit shows up in 'close'
    child.stdin.end(`${oids.join('\n')}\n`);
  });
}

/** The words that have git look at the whole project but for these folders. */
const allBut = (folders: string[]): string[] => ['--', '.', ...folders.map((path) => `:(exclude,literal)${path}`)];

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

/**
 * The other paths that hold now what the checkpoint has under one of the `left` paths, which the rewind may not put
 * back. Quail renamed a file, and the owner used its old name again, or its folder is a repository now: the rewind
 * must not delete the file under its new name either (#494).
 */
function sameWords(changes: Change[], left: Set<string>): string[] {
  const words = new Set(changes.filter((c) => left.has(c.path) && c.status !== 'A').map((c) => c.wasId));
  words.delete(EMPTY_BLOB);
  return changes.filter((c) => c.status !== 'D' && !left.has(c.path) && words.has(c.nowId)).map((c) => c.path);
}

/** At most this many restored files are listed after a rewind; deleted ones are always listed (see rewindReport). */
const MAX_RESTORED_LISTED = 15;

/**
 * What a rewind tells the user it did, from restore()'s `status\tpath` lines. Files made since the checkpoint are
 * deleted by the rewind, the one change that can't be seen by opening the file, so they come first and all of them
 * are named; restored files follow, cut at MAX_RESTORED_LISTED.
 */
export function rewindReport(
  changed: string[],
  untouched: Untouched = NOTHING_UNTOUCHED,
): { summary: string; lines: string[] } {
  const split = changed.map((c) => ({ status: c.split('\t')[0], path: c.split('\t').at(-1) ?? '' }));
  const deleted = split.filter((c) => c.status === 'A').map((c) => c.path);
  const restored = split.filter((c) => c.status !== 'A').map((c) => c.path);
  const left = untouched.nested.length + untouched.former.length + untouched.lost.length;
  const kept = untouched.leftOut.length + untouched.older.length;
  const big = untouched.tooBig.length;
  const count = (n: number) => `${n} file${n === 1 ? '' : 's'}`;
  const parts = [
    restored.length && `restored ${count(restored.length)}`,
    deleted.length && `deleted ${count(deleted.length)} made since`,
    !changed.length && 'no file changes',
    left && `left ${left} folder${left === 1 ? ' as it is' : 's as they are'}`,
    kept && `kept ${kept} path${kept === 1 ? '' : 's'} that checkpoint does not hold`,
    big && `kept ${big} file${big === 1 ? '' : 's'} over ${SIZE_LIMIT}`,
  ];
  const item = (path: string) => `- ${codeSpan(path)}`;
  const blocks: string[][] = [];
  if (deleted.length) blocks.push(['Deleted (made since that turn):', ...deleted.map(item)]);
  if (restored.length) {
    const more = restored.length - MAX_RESTORED_LISTED;
    const rest = more > 0 ? [`- …and ${more} more restored`] : [];
    blocks.push(['Restored:', ...restored.slice(0, MAX_RESTORED_LISTED).map(item), ...rest]);
  }
  for (const sentence of untouchedLines(untouched)) blocks.push([sentence]);
  // The lines are rendered as markdown: without a blank line a heading or a sentence joins the bullet before it.
  const lines = blocks.flatMap((block, i) => (i ? ['', ...block] : block));
  return { summary: parts.filter(Boolean).join(', '), lines };
}

/**
 * One sentence for each kind of folder or file a rewind left alone (see Untouched), so a rewind that restored
 * nothing in a nested repository never reads as a clean one, and a file it did not delete is named with the reason.
 */
export function untouchedLines(u: Untouched, command = '/rewind'): string[] {
  const folders = (paths: string[]) => nameList(paths.map((p) => codeSpan(`${p}/`)));
  const was = (paths: string[]) =>
    `${paths.length === 1 ? 'it was' : 'each was'} a git repository of its own at that checkpoint, so the checkpoint holds none of ${paths.length === 1 ? 'its' : 'their'} files.`;
  const lines: string[] = [];
  if (u.nested.length)
    lines.push(
      `${command} left ${folders(u.nested)} as ${u.nested.length === 1 ? 'it is: it is' : 'they are: each is'} a git repository of its own.`,
    );
  if (u.former.length) lines.push(`${command} kept the files in ${folders(u.former)} as they are: ${was(u.former)}`);
  if (u.lost.length) lines.push(`${command} could not bring back ${folders(u.lost)}: ${was(u.lost)}`);
  const files = (paths: string[]) => nameList(paths.map(codeSpan));
  const one = (paths: string[]) => paths.length === 1;
  if (u.leftOut.length)
    lines.push(
      `${command} kept ${files(u.leftOut)} as ${one(u.leftOut) ? 'it is' : 'they are'}: that checkpoint left ${one(u.leftOut) ? 'it' : 'them'} out, so it holds no copy of ${one(u.leftOut) ? 'it' : 'them'}.`,
    );
  if (u.older.length)
    lines.push(
      `${command} kept ${files(u.older)} as ${one(u.older) ? 'it is: it is' : 'they are: they are'} older than that checkpoint, which does not hold ${one(u.older) ? 'it' : 'them'}.`,
    );
  if (u.tooBig.length)
    lines.push(
      `${command} kept ${files(u.tooBig)} as ${one(u.tooBig) ? 'it is: it is' : 'they are: each is'} over ${SIZE_LIMIT} now, so no checkpoint holds a copy of ${one(u.tooBig) ? 'it' : 'them'} to go back to.`,
    );
  return lines;
}
