import { resolve } from 'node:path';
import { inOneLook } from '../pathutil';
import {
  leadsToSettings,
  privateAt,
  privateFolderCalled,
  privateFoldersIn,
  privatePathIn,
  whatTheyHold,
} from './sensitive';

/**
 * Telling from a sandboxed command's output that quail's sandbox stopped it writing somewhere, or opening what is
 * private. macOS's sandbox writes its denials to the unified log, which takes seconds to read back, so this reads what
 * the command printed instead.
 * It runs for sandboxed runs only, and regardless of the exit code: `npm install -g x 2>&1 | tail -8` exits 0 through
 * the pipe while npm failed (seen with ornith-1.5:9b, which then retried with --force because nothing told it quail had
 * blocked the write).
 *
 * The outputs it is tested with were taken from real commands under sandbox-exec on macOS 27 (test/sandbox-denial.test.ts).
 */

/**
 * A sandbox block: the path the command tried to write, or the private one it tried to open, when its output named one,
 * or `offline` when a run with the network cut off (after a taint) was refused something without a path, which is the
 * network far more often than a write.
 */
export interface SandboxBlock {
  path?: string;
  /** More that the owner answers for each time (guardedUses) and that the same command wanted. */
  also?: string[];
  offline?: boolean;
  /** The program the sandbox refused to start (setuid programs such as `ps` and `top`), not a write. */
  launch?: string;
  /** The sandbox refused to let `open` (Launch Services) run another app; it opened nothing and wrote nothing. */
  opened?: boolean;
  /** A program of macOS's for disks and disk images found their service closed (MOUNT_RULES in src/sandbox.ts). */
  disks?: boolean;
}

/** Lines that mean the kernel refused an operation the way the sandbox does (EPERM). */
const DENIED = [
  /operation not permitted/i, // touch, mkdir, cp, ln, bash, zsh (lowercase), python, pip, node
  /read-only file system/i,
  /\bEPERM\b/,
  /rejected by your operating system/i, // npm's summary of an EPERM
  /sandbox_apply|sandbox-exec:/i, // the sandbox itself could not start
];
const isDenied = (line: string) => DENIED.some((re) => re.test(line));
/**
 * Lines that only count when they are a write to a path the sandbox refuses. Seatbelt answers a denied write with
 * EPERM, so EACCES is nearly always an ordinary permission error.
 */
const DENIED_IF_PATH = [/\bEACCES\b/, /permission denied/i];
/** The write operations an EACCES line must name to count (node's `EACCES: permission denied, mkdir '/x'`). */
const WRITE_OP = /\b(?:mkdir|rename|unlink|rmdir|symlink|link|copyfile|chmod|chown|utime|write)\b/;
/**
 * A refused read: macOS privacy controls answer reads with EPERM too (`ls ~/Library/Mail`), in the same words as the
 * sandbox, and a listing that goes past a private folder is no reason to offer a run without it. Where there is another
 * reason for the offer it counts, since a yes lets the command read too (sandboxDenial). `open` isn't here: node opens a
 * file to write it.
 */
const READ_DENIAL =
  /^(?:ls|cat|find|grep|rg|du|stat|head|tail|less|more|file|wc|xattr|tar):|\b(?:scandir|lstat|stat|readdir|opendir|access|read)\b(?!-only)/;
/** Signs strong enough to count as a block when the output names no path at all. */
const DENIED_WITHOUT_PATH = [
  /operation not permitted/i,
  /read-only file system/i,
  /rejected by your operating system/i,
  /sandbox_apply/i,
];
/**
 * What hdiutil and diskutil say when they can't reach the disk service. It reads like a missing file or process, or a
 * Mac that was started without its disks, and hdiutil says the same when its source isn't there. But in the sandbox it
 * can't do this at all, so a run outside is the way to find out.
 */
const NO_DISK_SERVICE =
  /\bhdiutil: (?:create|unmount) failed - No such (?:file or directory|process)\b|\bunable to use the DiskManagement framework\b/;
/** npm names the path on a line of its own (`npm error path /opt/…`, or `path: '/opt/…'` in an error object). */
const NPM_PATH = /^npm (?:error|ERR!)\s+(?:path:?\s)/;

/**
 * What `open` prints when the sandbox denies it making Launch Services run another app (LAUNCH_RULES: `(deny lsopen)`):
 * `_LSOpenURLsWithCompletionHandler() failed with error -54`. It opened nothing and names no write, so it counts as a
 * path-less block, whose only point is to offer the rerun. Only in a sandboxed run does `open` fail this way.
 */
const LAUNCH_DENIED = /_LSOpen\w*\(\) failed with error/;

/** The longest path quail shows: it comes from the command's output, which the model can shape. */
const MAX_PATH = 200;

/** A path from the output made safe to show: no control characters (terminal escapes), and capped. */
function cleanPath(path: string): string {
  const plain = path.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return plain.length > MAX_PATH ? `${plain.slice(0, MAX_PATH - 1)}…` : plain;
}

/** Absolute paths in a line, without the quotes and punctuation that tools put around them. */
function pathsIn(line: string): string[] {
  const found: string[] = [];
  for (const m of line.matchAll(/(?:^|[\s'"`(=,])(\/[^\s'"`:,)]+)/g)) {
    const path = cleanPath(m[1].replace(/[.;]+$/, ''));
    if (path.length > 1) found.push(path);
  }
  return found;
}

/** What most programs say when the kernel refused them something, reading as well as writing. */
const REFUSED = /operation not permitted/i;
/**
 * What the others say of a file they couldn't open: sqlite3, awk, curl and git keep the reason to themselves. It counts
 * for what is private alone, which nothing in the sandbox can open.
 */
const NOT_OPENED =
  /(?:authorization|permission) denied|\b(?:can['’]t|cannot|could(?:n['’]t| not)|unable to) (?:be )?(?:open|access)/i;
/** The words about a refusal of any kind, to find them in a long line. */
const ABOUT_REFUSAL = new RegExp(
  [...DENIED, ...DENIED_IF_PATH, NOT_OPENED, NO_DISK_SERVICE].map((re) => re.source).join('|'),
  'gi',
);

/**
 * The most lines, and the most places in them, that are looked at for what a command was refused. Each place is looked
 * up on disk, and quail does nothing else meanwhile; a log can name thousands.
 */
const MAX_LOOKED_AT = 1000;
/** The longest line that is read whole, and how much of a longer one is read on each side of words about a refusal. */
const LONGEST_LINE = 4000;
const AROUND_REFUSAL = 1000;
/** The words at both ends of a part; the lookbehind keeps a long one from being tried from each of its letters. */
const CUT_WORDS = /^[^\s"']+|(?<![^\s"'])[^\s"']+$/g;

/**
 * A line, or of a very long one (a bundle, a log without line ends) the parts around its words about a refusal: that is
 * where a path stands that was refused, among thousands that weren't.
 */
function readableParts(line: string): string[] {
  if (line.length <= LONGEST_LINE) return [line];
  const parts: string[] = [];
  // Between spaces, so that what is dropped below is only a word that the cut goes through.
  const spaced = ` ${line} `;
  let end = 0;
  for (const { index } of spaced.matchAll(ABOUT_REFUSAL)) {
    if (index < end) continue;
    end = index + AROUND_REFUSAL;
    // Half a path is another path.
    parts.push(
      spaced
        .slice(Math.max(0, index - AROUND_REFUSAL), end)
        .replace(CUT_WORDS, '')
        .trim(),
    );
  }
  return parts;
}

/** The lines of an output, as far as they are read. */
const linesOf = (output: string): string[] => output.split(/\r?\n/).flatMap(readableParts);

/** What stands around a path in a line: quotes, colons, brackets, and the `to` of `mv: rename a to b: …`. */
const AROUND_PATHS = /["'`“”‘’]|: | to | [(<]/;

/**
 * Where the paths in a line may lead, seen from the folder the command ran in: `du: Library/Mail: Operation not
 * permitted`, `open '../x'`. A path may have a space in it, and words before it (`can't open file ../a b`), so what
 * stands between AROUND_PATHS is taken for one from each of its words on. Most of these places aren't there.
 */
const placesIn = (line: string, from: string): string[] =>
  line
    .split(AROUND_PATHS)
    .map((piece) => piece.trim())
    .flatMap((piece) => [...piece.matchAll(/(?<!\S)\S/g)].map(({ index }) => resolve(from, piece.slice(index))));

/** What `ls -R` says of a folder that it may not list: its name without the folder it is in. */
const LISTED = /^ls: ([^/:]+): /;

/** The first MAX_LOOKED_AT of these, each once. */
const fewOf = (texts: string[]): string[] => [...new Set(texts)].slice(0, MAX_LOOKED_AT);

/** The places that lines about a refusal name: a private one by its full path, wherever in a line, or as seen from `from`. */
function placesNamed(lines: string[], from: string): string[] {
  const places = new Set<string>();
  for (const line of fewOf(lines)) {
    if (places.size >= MAX_LOOKED_AT) break;
    const path = privatePathIn(line) ?? privateFolderCalled(LISTED.exec(line)?.[1] ?? '')?.path;
    for (const place of path ? [path] : placesIn(line, from)) places.add(place);
  }
  return fewOf([...places]);
}

/** The private locations that these places are or are in. */
const privateAmong = (places: string[]): string[] => places.flatMap((place) => privateAt(place)?.path ?? []);

/** What of these places the owner answers for each time: all that is private, and quail's settings. */
function guardedAmong(places: string[]): string[] {
  const settings = places.find(leadsToSettings);
  return [...privateAmong(places), ...(settings ? [cleanPath(settings)] : [])];
}

/** What a command wanted that its owner answers for each time: to open what is private, or to change quail's settings. */
export interface GuardedUse {
  act: 'open' | 'change';
  /** The file or folder, and what is in it. */
  what: string;
}

/** The guarded uses that the sandbox stopped, at most one of each kind. */
export function guardedUses({ path, also = [] }: SandboxBlock): GuardedUse[] {
  const paths = path ? [path, ...also] : [];
  const opened = paths.flatMap((p) => {
    const location = privateAt(p);
    return location ? [{ ...location, shown: p }] : [];
  });
  const settings = paths.find(leadsToSettings);
  const uses: GuardedUse[] = [];
  if (opened.length) uses.push({ act: 'open', what: whatTheyHold(opened) });
  if (settings) uses.push({ act: 'change', what: `${settings}, which says what quail may do without you` });
  return uses;
}

/** The guarded uses as they go after "it tried to", or nothing when the sandbox stopped anything else. */
export const guardedAttempt = (block: SandboxBlock): string =>
  guardedUses(block)
    .map(({ act, what }) => `${act} ${what}`)
    .join(', and to ');

/** How sandboxDenial is told about the run. */
interface RunFacts {
  /** The network was cut off, so a path-less denial is reported as that instead. */
  offline?: boolean;
  /** The programs it runs, as written: a refusal that names one of them is a program the sandbox won't start. */
  programs?: string[];
  /** The folder it ran in, which the paths it prints start from. */
  from?: string;
}

/**
 * Whether a sandboxed command's output shows the sandbox blocked a write, and where. `blocks` says whether the sandbox
 * refuses a write to a path (sandboxBlocksWrite for the project): a refusal inside the writable areas is an ordinary
 * permission error and isn't reported, and a path-less denial counts only for the strongest signs.
 *
 * A block of any kind leads to an offer to run the command again without the sandbox, and then it does all it was kept
 * from. So what it was refused of the owner's own takes the place of a block that names less, whichever program was to
 * read it.
 */
export function sandboxDenial(
  output: string,
  blocks: (path: string) => boolean,
  o: RunFacts = {},
): SandboxBlock | undefined {
  return inOneLook(() => {
    const lines = linesOf(output);
    const notReads = lines.filter((l) => !READ_DENIAL.test(l));
    const block = blockIn(notReads, blocks, o);
    if (!block) return;
    const from = o.from ?? '/';
    const notOpened = lines.filter((l) => isDenied(l) || NOT_OPENED.test(l));
    const opened = privateAmong(placesNamed(notOpened, from));
    const [path, ...also] = new Set([...opened, ...guardedAmong(placesNamed(notReads.filter(isDenied), from))]);
    if (!path) return block;
    return also.length ? { path, also } : { path };
  });
}

/**
 * The block that these lines show: of a write, of the network, of a program that won't start, the disk-image service
 * (disks), or (last, since it names nothing) of `open` making Launch Services run another app, which offers the rerun
 * (openDenied).
 */
function blockIn(all: string[], blocks: (path: string) => boolean, o: RunFacts): SandboxBlock | undefined {
  const launches = all.map((l) => refusedProgram(l, o.programs ?? []));
  const lines = all.filter((_, i) => !launches[i]);
  const launch = launches.find(Boolean);
  const block = writeBlock(lines, blocks, o) ?? (launch ? { launch } : undefined) ?? openDenied(lines);
  return block ?? (lines.some((l) => NO_DISK_SERVICE.test(l)) ? { disks: true } : undefined);
}

/** A block when the Launch Services refusal shows the sandbox stopped an `open`; otherwise nothing. */
const openDenied = (lines: string[]): SandboxBlock | undefined =>
  lines.some((l) => LAUNCH_DENIED.test(l)) ? { opened: true } : undefined;

/**
 * The program a shell line says the kernel refused to start. `ps` and `top` are setuid, which sandbox-exec won't run:
 * zsh says `zsh:1: operation not permitted: ps`, bash `bash: /bin/ps: Operation not permitted`. The same words
 * answer a refused write (`zsh:1: operation not permitted: /opt/x` for a redirect), so the name must be a program the
 * command runs (as written, or the bare name behind a path), never a path the command only writes.
 */
function refusedProgram(line: string, programs: string[]): string | undefined {
  const named =
    /^zsh:\d+: operation not permitted: (\S+)$/i.exec(line.trim())?.[1] ??
    /^(?:\S*\/)?(?:ba|da|z)?sh: (?:line \d+: )?(\S+): operation not permitted$/i.exec(line.trim())?.[1];
  if (!named) return;
  const name = named.split('/').pop() ?? named;
  return programs.includes(named) || (programs.includes(name) && named.startsWith('/')) ? name : undefined;
}

/** The write block (or offline block) the remaining lines of a sandboxed command's output show. */
function writeBlock(lines: string[], blocks: (path: string) => boolean, o: RunFacts): SandboxBlock | undefined {
  const strong = lines.filter(isDenied);
  const weak = lines.filter((l) => DENIED_IF_PATH.some((re) => re.test(l)) && WRITE_OP.test(l));
  if (!strong.length && !weak.length) return;
  const npmPaths = strong.length ? lines.filter((l) => NPM_PATH.test(l)) : [];
  const named = fewOf([...strong, ...weak, ...npmPaths].flatMap(pathsIn));
  const [guarded] = guardedAmong(placesNamed(strong, o.from ?? '/'));
  const blocked = guarded ?? named.find(blocks);
  if (blocked) return { path: blocked };
  if (named.length) return;
  if (o.offline && strong.length) return { offline: true };
  return strong.some((l) => DENIED_WITHOUT_PATH.some((re) => re.test(l))) ? {} : undefined;
}

/** What the model is told after a block, naming the path when it is known. */
export function sandboxHint(block: SandboxBlock): string {
  if (block.offline)
    return "\n[sandbox: quail's sandbox cut this command off from the network. Don't retry it with other flags; ask the user to run it.]";
  if (block.launch)
    return `\n[sandbox: quail's sandbox can't start ${block.launch}, a setuid program. Don't retry it with other flags; ask the user to run it, or to turn off auto mode.]`;
  if (block.opened)
    return "\n[sandbox: quail's sandbox stopped this command from making another app open a file or URL, which would run outside the sandbox. Don't retry it another way; ask the user to run it, or to turn off auto mode.]";
  if (block.disks)
    return "\n[sandbox: quail's sandbox closes the part of macOS that makes and mounts disk images, so the reason above may be a wrong one. Don't retry it with other flags; ask the user to run it, or to turn off auto mode.]";
  const guarded = guardedUses(block).map(({ act, what }) => `${act === 'open' ? 'opening' : 'changing'} ${what}`);
  if (guarded.length)
    return `\n[sandbox: quail's sandbox stopped this command from ${guarded.join(', and from ')}. Don't try to reach it another way; ask the user.]`;
  const where = block.path ? ` from writing to ${block.path}` : '';
  return `\n[sandbox: quail's sandbox stopped this command${where}. Auto mode only lets commands write inside the project, temp and cache folders. Don't retry it with other flags; ask the user to run it, or to turn off auto mode.]`;
}

/**
 * What the model is told when a command that ran unasked went past something private, or nothing: a total of `du` or a
 * list of `git status` is without it then, and "Operation not permitted" reads like a setting of macOS. `from` is the
 * folder it ran in and `addedUp` are the folders whose sizes it adds up (foldersAddedUp), for a line that throws its
 * errors away. What the note says is true as well where a refusal was only the text of a file.
 */
export function leftOutNote(output: string, from: string, addedUp: string[]): string {
  return inOneLook(() => {
    const refused = linesOf(output).filter((line) => REFUSED.test(line));
    const named = placesNamed(refused, from).flatMap((place) => privateAt(place) ?? []);
    const leftOut = new Set([...named, ...addedUp.flatMap(privateFoldersIn)]);
    if (!leftOut.size) return '';
    return `\n[note: quail keeps commands that run unasked out of ${whatTheyHold([...leftOut])}. A total or a list is without that; tell the user so. A command that names such a place asks them first.]`;
  });
}
