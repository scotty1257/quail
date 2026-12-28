import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  existsSync,
  lstatSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { checkpointsDir } from '../paths';
import { realRoot } from '../pathutil';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../privatefs';
import { gitSays } from '../repo/project';
import { readPlainFileSync } from '../util/plainfile';
import { filtersIn } from './ask';

/**
 * The index that quail has git compare a project's files by: a copy of the owner's, with every filter's files marked
 * that may have changed.
 *
 * git stores in the index which files it has compared, so that it reads each only once. In the owner's own index quail
 * must not have it do that. Filters are off when quail asks (src/git/ask.ts), so a file that was committed as it is and
 * got a filter since (`git lfs track`, git-crypt) would be stored as unchanged, and the owner's next `git add` would
 * pass over it and commit it as it is. The answer would also cost the owner's index what a setting of quail's rules out,
 * such as its fsmonitor.
 *
 * Without its filter git can't tell whether a file has changed, and would read all of it at every turn to say something
 * that is wrong: gigabytes, right after a clone with git-lfs. The mark (`--assume-unchanged`) keeps it from looking.
 */
export interface Comparison {
  /** The copy; undefined where there is no index yet, or when quail can't keep a copy. */
  index?: string;
  /** The files that a filter rewrites and that may have changed, by the path from the folder that was asked about. */
  filtered: string[];
  /** Words for the end of the question. Without a copy to mark those files in, they keep git from looking at them. */
  paths: string[];
}

/** The copies that this process made, by the folder and the index they are for, and what each was made from. */
const copies = new Map<string, { file: string; from: string }>();

const NANOSECONDS = 1_000_000_000n;

/**
 * How to compare the files of `cwd`, whose repository is at `gitDir`. Undefined when that could not be worked out: git
 * failed or took too long, or something writes the index at this moment.
 *
 * quail can't always write a copy: not when its data folder is closed or the disk is full, and not in a sandbox of its
 * own (`quail -p` from a command in auto mode). Then git goes by the owner's index, which it only reads. It takes
 * longer, and of a filtered file that was added or renamed and may have changed since the list says only the latter.
 */
export function comparisonFor(cwd: string, gitDir: string): Comparison | undefined {
  try {
    const own = join(realRoot(gitDir), 'index');
    const state = statSync(own, { bigint: true, throwIfNoEntry: false });
    if (!state) return { filtered: [], paths: [] };
    const filtered = filteredInDoubt(cwd, state.mtimeNs / NANOSECONDS);
    if (!filtered) return undefined;
    const from = [stateOf(state), ...filtered].join('\0');
    const id = `${cwd}\0${own}`;
    const known = copies.get(id);
    if (known?.from === from && existsSync(known.file)) return { index: known.file, filtered, paths: [] };
    const file = makeCopy(cwd, { own, state, filtered, id });
    if (!file) return isStill(own, state) ? { filtered, paths: allBut(filtered) } : undefined;
    if (!copies.size) process.once('exit', removeCopies);
    copies.set(id, { file, from });
    return { index: file, filtered, paths: [] };
  } catch {
    return undefined;
  }
}

/** What tells one state of an index from the next. */
const stateOf = ({ ino, size, mtimeNs, ctimeNs }: BigIntStats): string => [ino, size, mtimeNs, ctimeNs].join(' ');

/** Whether the index is as it was looked at. */
const isStill = (own: string, state: BigIntStats): boolean =>
  stateOf(statSync(own, { bigint: true })) === stateOf(state);

/** The words that have git look at every file of the repository but for these, by their paths from where it is asked. */
const allBut = (files: string[]): string[] =>
  files.length ? ['--', ':/', ...files.map((file) => `:(exclude,literal)${file}`)] : [];

/** A name that no other process has, for the copy for `id`. */
const copyName = (id: string): string => `${createHash('sha1').update(id).digest('hex')}.${process.pid}.index`;

/**
 * Whether a file in checkpointsDir() is one of these copies or was on the way to be one. A quail that is killed leaves
 * them behind (src/telemetry/housekeeping.ts).
 */
export const isIndexCopy = (name: string): boolean => /^[0-9a-f]{40}\.\d+\.index(?:\.|$)/.test(name);

/** What a copy is made from: the owner's index as it was looked at, and the files to mark in it. */
interface Source {
  own: string;
  state: BigIntStats;
  filtered: string[];
  id: string;
}

/**
 * Makes the copy and returns its path, or undefined when that failed. It lies where no command may write
 * (src/sandbox.ts): one could put a link in its place, and quail would write to where that leads.
 */
function makeCopy(cwd: string, { own, state, filtered, id }: Source): string | undefined {
  const file = join(realRoot(checkpointsDir()), copyName(id));
  const draft = `${file}.new`;
  try {
    ensurePrivateDir(checkpointsDir());
    for (const left of [`${file}.lock`, draft, `${draft}.lock`]) rmSync(left, { force: true });
    writeFileSync(draft, readPlainFileSync(own), { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    if (!isStill(own, state)) return undefined;
    if (filtered.length) {
      // To write an index git reads each file that is as new as it, to see whether that changed since. None is now.
      utimesSync(draft, FAR_OFF, FAR_OFF);
      const mark = ['update-index', '-z', '--assume-unchanged', '--stdin'];
      const input = filtered.map((name) => `${name}\0`).join('');
      if (gitSays(cwd, mark, { index: draft, input }) === undefined) return undefined;
    }
    // By this time git knows which of the other files may have changed since the owner's index was written.
    const second = Number(state.mtimeNs / NANOSECONDS);
    utimesSync(draft, second, second);
    renameSync(draft, file);
    return file;
  } catch {
    return undefined;
  } finally {
    removeQuietly(draft);
  }
}

/** Later than any file: the year 2100, in seconds. */
const FAR_OFF = 4_102_444_800;

function removeCopies(): void {
  for (const { file } of copies.values()) for (const left of [file, `${file}.lock`]) removeQuietly(left);
}

/** Removes a file if it can: rmSync throws when a folder on the way is none or is closed, `force` or not. */
function removeQuietly(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {}
}

// ── the files in doubt ──────────────────────────────────────────────────────

/** The words to ask git for the names of all settings, for filteredPaths. */
const LIST_SETTINGS = ['config', '--list', '--name-only', '-z'];

/**
 * The patterns for all files of the repository that a filter in these `settings` rewrites; none when there is no filter.
 * Where git's pattern has no form for the name of one, those for every file that is to have a filter at all.
 */
function filteredPaths(settings: string): string[] {
  const names = filtersIn(settings);
  if (names.every((name) => /^[\w-]+$/.test(name))) return names.map((name) => `:(top,attr:filter=${name})`);
  return [':/', ':(top,exclude,attr:!filter)', ':(top,exclude,attr:-filter)'];
}

/**
 * The files that a filter rewrites and that git would have to read, for an index written in that `second`. A file that
 * is gone or is no file any more isn't one: that it has changed is certain, whatever its filter makes of it.
 */
function filteredInDoubt(cwd: string, second: bigint): string[] | undefined {
  const settings = gitSays(cwd, LIST_SETTINGS);
  if (settings === undefined) return undefined;
  const patterns = filteredPaths(settings);
  if (!patterns.length) return [];
  const listed = gitSays(cwd, ['ls-files', '--stage', '--debug', '-z', '--', ...patterns]);
  return listed === undefined
    ? undefined
    : entriesIn(listed).flatMap((entry) => (isInDoubt(entry, statOf(join(cwd, entry.name)), second) ? entry.name : []));
}

/** What the index has of a file: how it was committed, and its size, times and place on the disk when git compared it. */
interface Entry {
  name: string;
  mode: string;
  stage: string;
  ctime: Time;
  mtime: Time;
  ino: bigint;
  uid: bigint;
  gid: bigint;
  size: bigint;
  flags: number;
}
type Time = [seconds: bigint, nanoseconds: bigint];

/** The form of `git ls-files --stage --debug -z`, one entry after the other. */
const ENTRY = new RegExp(
  [
    /(?<mode>\d{6}) [0-9a-f]+ (?<stage>\d)\t(?<name>[^\0]+)\0/,
    / {2}ctime: (?<ctime>\d+:\d+)\n {2}mtime: (?<mtime>\d+:\d+)\n/,
    / {2}dev: \d+\tino: (?<ino>\d+)\n {2}uid: (?<uid>\d+)\tgid: (?<gid>\d+)\n/,
    / {2}size: (?<size>\d+)\tflags: (?<flags>[0-9a-f]+)\n/,
  ]
    .map((part) => part.source)
    .join(''),
  'y',
);

/** The entries in that listing. Throws when it has another form: git says that it may change. */
function entriesIn(listed: string): Entry[] {
  const entries: Entry[] = [];
  const form = new RegExp(ENTRY);
  while (form.lastIndex < listed.length) {
    const found = form.exec(listed)?.groups;
    if (!found) throw new Error('git listed its index in another form.');
    const time = (text: string) => text.split(':').map(BigInt) as Time;
    entries.push({
      ...{ name: found.name!, mode: found.mode!, stage: found.stage! },
      ...{ ctime: time(found.ctime!), mtime: time(found.mtime!) },
      ...{ ino: BigInt(found.ino!), uid: BigInt(found.uid!), gid: BigInt(found.gid!), size: BigInt(found.size!) },
      flags: Number.parseInt(found.flags!, 16),
    });
  }
  return entries;
}

function statOf(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    // A file took the place of a folder above it.
    return undefined;
  }
}

/**
 * git's flags for the entries whose files it does not compare: one that is to be added later (`git add -N`) is new,
 * whatever is in it, and the owner can tell git not to look (`git update-index --assume-unchanged`, `--skip-worktree`).
 */
const NOT_COMPARED = 0x20000000 | 0x8000 | 0x40000000;

/** Whether git would read this file to tell whether it has changed (its ie_match_stat and is_racy_timestamp). */
function isInDoubt(entry: Entry, now: BigIntStats | undefined, second: bigint): boolean {
  // An entry in a stage is one of a conflict, which git reports as that.
  const isFile = entry.mode.startsWith('100') && entry.stage === '0' && !(entry.flags & NOT_COMPARED);
  if (!isFile || !now?.isFile()) return false;
  // The index has 32 bits for each number, and 0 where a git keeps no nanoseconds.
  const isSame = (a: bigint, b: bigint) => a === BigInt.asUintN(32, b);
  const isSameTime = ([seconds, nanoseconds]: Time, ns: bigint) =>
    isSame(seconds, ns / NANOSECONDS) && (nanoseconds === 0n || nanoseconds === ns % NANOSECONDS);
  const isAsBefore =
    isSame(entry.size, now.size) &&
    isSame(entry.ino, now.ino) &&
    isSame(entry.uid, now.uid) &&
    isSame(entry.gid, now.gid) &&
    isSameTime(entry.mtime, now.mtimeNs) &&
    isSameTime(entry.ctime, now.ctimeNs);
  // One written in the second of the index, or later, can have changed without a trace.
  return !isAsBefore || entry.mtime[0] >= second;
}
