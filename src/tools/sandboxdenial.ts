import { type Stats, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { inOneLook, oncePerLook, realTarget, within } from '../pathutil';
import {
  leadsToSettings,
  privateAt,
  privateFoldersIn,
  privatePathsIn,
  settingsNamedIn,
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
  /** More that it wanted, where the owner answers for `path` each time (guardedUses): others like it, and a write. */
  also?: string[];
  /** What its output says of a change that quail can't place, beside what the rest of the block names (changeAttempt). */
  changed?: string;
  /** Why it may have wanted something private that quail can't name (unclearAttempt). */
  unclear?: string;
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

/** A path, or a line, from the output made safe to show: no control characters (terminal escapes), and capped. */
function cleanPath(path: string): string {
  const plain = path.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return plain.length > MAX_PATH ? `${plain.slice(0, MAX_PATH - 1)}…` : plain;
}

/** The file at a path, or undefined where none is or quail can't look (a folder of root's, a path that is too long). */
const fileAt = (path: string): Stats | undefined =>
  oncePerLook(`file at ${path}`, () => {
    try {
      const info = statSync(path);
      return info.isFile() ? info : undefined;
    } catch {
      return;
    }
  });

/** How a line goes on behind the path of a script or library: `/a.sh: line 2: …`, `/a.rb:6:in …`, `at /a.pl line 1.` */
const LINE_NUMBER = /^(?::\d|: (?:line )?\d+: | line \d)/;

/**
 * Whether a path in a line is that of the program, script or library that says it, by what the line goes on with
 * (LINE_NUMBER). A program goes on with its own words (`/bin/sh: ../x: Operation not permitted`), and one that begins
 * the line can give the reason alone.
 */
function isSpeaker(path: string, rest: string, isFirst: boolean): boolean {
  if (LINE_NUMBER.test(rest)) return true;
  if (!rest.startsWith(': ')) return false;
  if (/^: operation not permitted/i.test(rest)) return isFirst && !!fileAt(path);
  return ((fileAt(path)?.mode ?? 0) & 0o111) !== 0;
}

/** Absolute paths that a line is about, without the quotes and punctuation that tools put around them. */
function pathsIn(line: string): string[] {
  const found: string[] = [];
  for (const m of line.matchAll(/(?:^|[\s'"`(=,])(\/[^\s'"`:,)]+)/g)) {
    const path = cleanPath(m[1].replace(/[.;]+$/, ''));
    if (path.length > 1 && !isSpeaker(m[1], line.slice(m.index + m[0].length), !m.index)) found.push(path);
  }
  return found;
}

/** What most programs say when the kernel refused them something, reading as well as writing. */
const REFUSED = /operation not permitted/gi;
/**
 * What a shell or a program says of a wildcard that matched nothing: it doesn't say that it couldn't look. Only the
 * last sign of one (`]` ends `[a-z]`) is tried, since a line of data can hold thousands.
 */
const NO_MATCH = /no matches found|[*?\]][^:*?\]]*: no such file/i;
/**
 * What the others say of a file they couldn't open: sqlite3, awk, curl, git, ditto and zip keep the reason to
 * themselves, and a script in Python can print no more of an error than the name of its class.
 */
const NOT_OPENED =
  /(?:authorization|permission) denied|\b(?:can['’]t|cannot|could(?:n['’]t| not)|unable to|failed to) (?:be |find or )?(?:open|access|l?stat|get the real path)|you don['’]t have permission|name not matched|\bPermissionError\b/i;
/** What textutil, osascript, mdls, xmllint and sips say of a file that they were kept from: that it isn't there. */
const NOT_FOUND = /no such file|does(?:n['’]t| not) exist|could not find|failed to load|not a valid file/i;
/** Reasons that aren't the sandbox's: it answers with EPERM, and an address or a variable is no file. */
const OTHER_REASON = /permission denied|no such file|https?:\/\/|before initialization/i;
/** Whether a line says that something was refused, as far as the sandbox can be why. */
const isRefusal = (line: string) =>
  isDenied(line) || NO_MATCH.test(line) || (NOT_OPENED.test(line) && !OTHER_REASON.test(line));
/** The calls that make, change or remove a file without reading one: `mkdir`, and `fchmodat` or `mkpathat` (rsync). */
const CHANGING_CALL = 'f?(?:mkdir|mkpath|mkdtemp|mkstemp|rmdir|unlink|chmod|chown|utime(?:n?s)?)(?:at)?';
/** What programs say before the act that they were refused: `fatal: cannot mkdir a: …`, `Could not connect to …`. */
const NOT_ABLE = String.raw`\b(?:cannot|[Cc]an['’]t|[Cc]ould not|[Uu]nable to|[Ff]ailed to)`;
/** What quail says of an error whose code was cut off (asSentence): it can have another reason than the sandbox. */
const NO_REASON = 'could not be accessed';
/**
 * Lines about a refusal to do so: nothing is read by it, but a yes allows it all the same. The call counts only where a
 * program puts it, here and in the two patterns below: a file can have such a name (`cat: mkdir notes.db: …`), and a
 * log can hold such a word.
 */
const CHANGES = new RegExp(
  [
    // The program itself: `rm: a: …`, `mkdir: a: …`. In Go and Perl `mkdir a: …`.
    String.raw`^(?:\S*\/)?(?:(?:touch|rm|tee|truncate|chgrp|chflags):|${CHANGING_CALL}:?) `,
    // `install: mkdir a: …`, `mktemp: mkstemp failed on a: …`, `fatal: cannot mkdir a: …`.
    `^(?:install|mktemp): ${CHANGING_CALL} |${NOT_ABLE} ${CHANGING_CALL} `,
    // Go, behind words of the program: `panic: mkdir a: …`.
    String.raw`(?:: |\d )${CHANGING_CALL} [^:]+: operation not permitted`,
    // Node: `…, mkdir 'a'`, `mkdir EPERM`.
    String.raw`, ${CHANGING_CALL} '|\b${CHANGING_CALL} EPERM\b`,
    // Ruby: `in 'mkdir': …`, with a backquote before it in older ones. zsh: `x.zsh:mkdir:2: …`.
    String.raw`\bin .${CHANGING_CALL}': |:${CHANGING_CALL}:\d+: `,
    // rsync: `a/: mkpathat: …`, `a: utimensat (2): …`.
    String.raw`^rsync.*: ${CHANGING_CALL}(?: \(\d\))?: `,
    // `sed -i`, `perl -i`, and quail's own words for the fields of an error.
    String.raw`\brename\(\)|\bmake temp name\b|${NO_REASON} \(${CHANGING_CALL}\)`,
  ].join('|'),
);
/**
 * Lines about a refusal that kept nothing from being read or changed: of a signal (in the words of kill, bash, dash, zsh,
 * node and Ruby), of the sandbox that a program makes for itself, and npm's summary of an error of its own, which is
 * about what it installs.
 */
const TOUCHES_NOTHING = new RegExp(
  [
    String.raw`(?:^|\d: )kill: |:kill:\d+: kill |\bkill EPERM\b|\bin .kill': |${NOT_ABLE} kill `,
    'sandbox_apply|sandbox-exec:|rejected by your operating system',
  ].join('|'),
  'i',
);
/** The calls that go to the network. */
const NETWORK_CALL = '(?:connectx?|sendto|sendmsg|socket)';
/** What a refusal of the network says, in a run that is cut off from it. */
const NETWORK = new RegExp(
  [
    // `ping: sendto: …`, `tcp connect error: …`, `connect EPERM 192.0.2.1:80`, `connect(2)`.
    String.raw`(?:^|: )${NETWORK_CALL}: operation|\b${NETWORK_CALL}(?: error: operation| EPERM|\()`,
    // `ssh: connect to host a port 22: …`, `Could not connect to a: …`.
    String.raw`\bconnectx? to (?:host )?\S+ port |${NOT_ABLE} connect\b|<urlopen error |https?:`,
  ].join('|'),
  'i',
);
/** The words about a refusal of any kind, to find them in a long line. */
const ABOUT_REFUSAL = new RegExp(
  [...DENIED, ...DENIED_IF_PATH, NOT_OPENED, NO_MATCH, NO_DISK_SERVICE].map((re) => re.source).join('|'),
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

/** What stands between a path and the reason of its refusal on another line: with cargo and uv, and with gem. */
const REASON_BELOW = /\r?\n(?:\r?\n)?[ \t]{0,8}Caused by:\s{1,10}(?=operation not permitted \(os error 1\))/gi;
const PATH_BELOW = / \(Errno::EPERM\)\r?\n\s{0,8}(?=operation not permitted)/gi;

/** One of the fields that node and npm print of an error, `path: '/opt/x',` and, behind `npm error`, `path /opt/x`. */
const ERROR_FIELD = /(?:(code|errno):? '?([\w-]+)|(syscall|path|dest):? '?([^'\r\n]+))'?,?/g;
/**
 * Such fields in a row: of a long output cut by `tail` they can be all that is left. They start with the code, or with
 * the call where the code is cut off too. A path that is left alone isn't read, since it can be of anything.
 */
const ERROR_FIELDS = new RegExp(
  String.raw`\b(?:(?:code|errno):? '?[\w-]+|syscall:? '?\w+)'?,?(?:\s+(?:npm \S+\s+)?${ERROR_FIELD.source})+`,
  'g',
);

/** What the fields say of one error. */
type ErrorFields = Partial<Record<'code' | 'errno' | 'syscall' | 'path' | 'dest', string>>;

/** The errors that fields in a row are of: where a name comes again, the next one starts. */
function errorsIn(fields: string): ErrorFields[] {
  let error: ErrorFields = {};
  const errors = [error];
  for (const [, reasonName, reason, name = reasonName, value = reason] of fields.matchAll(ERROR_FIELD)) {
    if (error[name as keyof ErrorFields]) {
      // Two paths behind one code: it can be of either.
      error = name === reasonName ? {} : { code: error.code ?? error.errno };
      errors.push(error);
    }
    error[name as keyof ErrorFields] = value;
  }
  return errors;
}

/** An error as a sentence like node's, which says what was refused in one line; '' where it wasn't the sandbox. */
function asSentence({ code, errno, syscall = '', path, dest }: ErrorFields): string {
  const reason = code ?? errno;
  // `spawnSync ps` is about a program that wasn't started, and its path is no file's.
  const isOfFile = path && !syscall.includes(' ');
  const about = dest ? `'${path}' -> '${dest}'` : `'${path}'`;
  if (!reason) return isOfFile ? `path ${about}: ${NO_REASON}${syscall && ` (${syscall})`}` : '';
  if (reason !== 'EPERM' && reason !== '-1') return '';
  return isOfFile
    ? `EPERM: operation not permitted${syscall && `, ${syscall}`} ${about}`
    : `${syscall || 'code'} EPERM`;
}

/** Fields in a row as a sentence for each error, or as they are where none was refused by the sandbox. */
const asSentences = (fields: string): string => errorsIn(fields).map(asSentence).filter(Boolean).join('\n') || fields;

/** The lines of an output, as far as they are read: a refusal and what it is about on one. */
const linesOf = (output: string): string[] =>
  output
    .replace(ERROR_FIELDS, asSentences)
    .replace(REASON_BELOW, ': ')
    .replace(PATH_BELOW, ' ')
    .split(/\r?\n/)
    .flatMap(readableParts);

/** What stands around a path in a line: quotes, colons, brackets, and the `to` of `mv: rename a to b: …`. */
const AROUND_PATHS = /["'`“”‘’]|: | to | [(<]/;

/**
 * Where the paths in a line may lead, seen from the folder the command ran in: `du: Library/Mail: Operation not
 * permitted`, `open '../x'`. A path may have a space in it, and words before it (`can't open file ../a b`), so what
 * stands between AROUND_PATHS is taken for one from each of its words on. Most of these places aren't there.
 */
const placesIn = (line: string, from: string): string[] =>
  line
    .replace(REFUSED, '')
    .split(AROUND_PATHS)
    .map((piece) => piece.trim())
    .flatMap((piece) => [...piece.matchAll(/(?<!\S)\S/g)].map(({ index }) => resolve(from, piece.slice(index))));

/** The first MAX_LOOKED_AT of these, each once. */
const fewOf = (texts: string[]): string[] => [...new Set(texts)].slice(0, MAX_LOOKED_AT);

/** Each of these lines once, with the places that it may name: none past the first MAX_LOOKED_AT of them all. */
function* withPlaces(lines: string[], from: string): Generator<[line: string, places: string[]]> {
  let left = MAX_LOOKED_AT;
  for (const line of new Set(lines)) {
    const places = left > 0 ? placesIn(line, from) : [];
    left -= places.length;
    yield [line, left >= 0 ? places : []];
  }
}

/** The private locations that words about a refusal name, or that these places in them are or are in. */
const privateIn = (words: string, places: string[]): string[] => [
  ...privatePathsIn(words, true),
  ...places.flatMap((place) => privateAt(place)?.path ?? []),
];

/** quail's settings, or a link on the way there, where words about a refused write name them: one path at most. */
function settingsIn(words: string, places: string[]): string[] {
  const settings = places.find(leadsToSettings) ?? settingsNamedIn(words);
  return settings ? [cleanPath(settings)] : [];
}

/**
 * What a command wanted that its owner answers for each time: to open what is private, or to change quail's settings.
 * `write` is what else it was to write to, which is only told beside one of these.
 */
export interface GuardedUse {
  act: 'open' | 'change' | 'write';
  /** The file or folder, and what is in it. */
  what: string;
}

/** Whether a path is one that the owner answers for each time. */
const isGuarded = (path: string): boolean => !!privateAt(path) || leadsToSettings(path);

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
  const written = paths.find((p) => !isGuarded(p));
  if (uses.length && written) uses.push({ act: 'write', what: `outside the project (${written})` });
  return uses;
}

/** The guarded uses as they go after "it tried to", or nothing when the sandbox stopped anything else. */
export const guardedAttempt = (block: SandboxBlock): string =>
  guardedUses(block)
    .map(({ act, what }) => `${act} ${what}`)
    .join(', and to ');

/** That the command was kept from a change that quail can't place, as it goes after "blocked: ", or nothing. */
export const changeAttempt = ({ changed }: SandboxBlock): string =>
  changed ? `it tried to change something quail can't place ("${changed}")` : '';

/** That the command may have been kept from something private, as it goes after "blocked: ", or nothing. */
export const unclearAttempt = ({ unclear }: SandboxBlock): string =>
  unclear ? `it may have tried to open something private (${unclear})` : '';

/** How sandboxDenial is told about the run. */
interface RunFacts {
  /** The network was cut off, so a path-less denial is reported as that instead. */
  offline?: boolean;
  /** The programs it runs, as written: a refusal that names one of them is a program the sandbox won't start. */
  programs?: string[];
  /** Each program on its line with its words, and `sh` with a file that the line itself writes to. */
  own?: string[][];
  /** The folder it ran in, which the paths it prints start from. */
  from?: string;
  /** Only the end of its output is left. */
  isCut?: boolean;
}

/** The program that says a line: `cp` in `cp: ../x: Operation not permitted`, `sh` for any shell. */
const speakerOf = (line: string): string =>
  (/^\s*(?:\S*\/)?([\w.-]+)(?::\d+)?: /.exec(line)?.[1] ?? '').replace(/^(?:ba|da|z)sh$/, 'sh');

/** What else than its own name a program begins its errors with: those of a compiler can be the linker's. */
const ALSO_SPEAKS_AS = new Map([
  ['git', ['fatal', 'error']],
  ['uv', ['cause']],
  ...['cc', 'c++', 'gcc', 'g++', 'clang', 'clang++', 'swiftc'].map((name): [string, string[]] => [
    name,
    ['ld', 'error'],
  ]),
]);

/** Each program on the command's own line, with where its words lead (RunFacts.own). `of=../x` names a path too. */
const ownPaths = ({ own = [], from = '/' }: RunFacts): [program: string, paths: string[]][] =>
  own.map(([program = '', ...words]) => {
    const names = words.flatMap((word) => [word, ...word.split('=')]).filter(Boolean);
    return [basename(program), names.map((name) => resolve(from, name))];
  });

/**
 * The places in a line that the command itself names. Its own words start from the folder it ran in, since one that
 * goes to another folder asks first; what a script or a program that it starts prints can start from any.
 */
function placesOnItsLine(line: string, places: string[], own: [program: string, paths: string[]][]): string[] {
  const speaker = speakerOf(line);
  // It is the shell that fills in a wildcard, whichever program it is for.
  const isWildcard = speaker === 'sh' && NO_MATCH.test(line);
  const isIts = (program: string) => program === speaker || ALSO_SPEAKS_AS.get(program)?.includes(speaker);
  const paths = own.filter(([program]) => isWildcard || isIts(program)).flatMap(([, named]) => named);
  return places.filter((place) => paths.some((path) => within(path, place)));
}

/**
 * A line as the question quotes it: without control characters, of a long one what is around the refusal, and with no
 * double quote, behind which what a script printed would read as quail's own words.
 */
function shownLine(line: string): string {
  const start = line.length > MAX_PATH ? Math.max(0, line.search(ABOUT_REFUSAL) - MAX_PATH / 2) : 0;
  return cleanPath(line.slice(start).trim()).replace(/["“”„‟″＂]/g, "'");
}

/** What stands between two paths that one refusal is about: `'a' -> '/b'`, and in GNU's words `'a' to '/b'`. */
const BETWEEN_TWO = /["'`’”]? (?:->|=>) ["'`‘“]?|["'`’”] to ["'`‘“]/g;
/**
 * How a refusal goes on to its path: `: '/a'` (Python, zsh), `, open '/a'` and ` '/a'` (node), ` @ rb_sysopen - /a`
 * (Ruby), ` (os error 1) at path "/a"` (cargo, uv), `) for '/a'` (ld).
 */
const PATH_FOLLOWS = /^(?:: |, \w+ (?=')| (?=')| @ \S+ - | \(os error 1\) at path (?=")|\) for (?='))/;
/** The same for the words of NOT_OPENED: `can't open file /a`, `unable to open database "/a"`. */
const FILE_FOLLOWS = /^(?: (?:the|for|file|source|database|input))*:? /;
/** What a refusal says right behind its path: `/a: `, `'/a': '` (clang), `/a (`, `/a <`. */
const PATH_PRECEDES = /(?:: '?| [(<])$/;
/** What was to be done, where it stands between the two: `/a: mkpath: ` (rsync), `'/a' for writing: ` (git). */
const ACT_BETWEEN = new RegExp(
  String.raw`(?: for writing|: (?:${CHANGING_CALL}(?: \(\d\))?|Cannot make temp name))(?=: $)`,
);
/** A full path that stands alone or behind plain words: `open /a`. `chat at /a.pl` can be about another file. */
const FULL_PATH = /^(?:[A-Z]?[a-z ]* )?(?<!\b(?:at|in|from) )(\/.+)/;

/**
 * What each refusal in a line is about: the path right before its words or right behind them, as the program writes it,
 * and both of two. A path elsewhere in the line can be of the library that says it, or anything else. None where no
 * path stands there.
 */
function subjectsOf(line: string): string[][] {
  const text = line.replace(BETWEEN_TWO, ' -> ');
  const refusals = [...text.matchAll(REFUSED)];
  if (!refusals.length) refusals.push(...[...text.matchAll(ABOUT_REFUSAL)].slice(0, 1));
  const partsOf = (words: string) => words.split(/["'`“”‘’]|: | [(<]/).filter((part) => part.trim());
  let last = 0;
  return refusals.map(({ 0: words, index }, i) => {
    const before = text.slice(last, index).replace(ACT_BETWEEN, '');
    last = index + words.length;
    const after = text.slice(last, refusals[i + 1]?.index);
    const follows = (NOT_OPENED.test(words) ? FILE_FOLLOWS : PATH_FOLLOWS).exec(after);
    if (follows) return pathsOf(partsOf(after.slice(follows[0].length))[0], follows[0]);
    const parts = PATH_PRECEDES.test(before) ? partsOf(before) : [];
    // `/a/backup: Operation not permitted`: a script that says it, but not of what.
    return parts.length === 1 && fileAt(parts[0]) ? [] : pathsOf(parts.at(-1));
  });
}

/**
 * The paths in what stands next to a refusal: two in `a -> /b`, `rename a to /b`, Go's `rename a /b`, Ruby's `(a, /b)`.
 * `by` are the words between, which name the system call: a symlink opens nothing of what it is to lead to.
 */
function pathsOf(words = '', by = ''): string[] {
  const [, verb = by, moved] = /(?:^| )(rename|move|copy|(?:hard|sym)?link) (?:file )?(?:from )?(.+)/.exec(words) ?? [];
  const pair = moved?.split(/ (?:->|to) | (?=\.{0,2}\/)/) ?? /^\((.+), (.+)\)/.exec(words)?.slice(1);
  const paths = (pair ?? words.split(' -> ')).map((path) => path.trim()).filter(Boolean);
  return verb.includes('symlink') ? paths.slice(-1) : paths;
}

/**
 * Whether a sandboxed command's output shows the sandbox blocked a write, and where. `blocks` says whether the sandbox
 * refuses a write to a path (sandboxBlocksWrite for the project): a refusal inside the writable areas is an ordinary
 * permission error and isn't reported, and a path-less denial counts only for the strongest signs.
 *
 * A block of any kind leads to an offer to run the command again without the sandbox, and then it does all it was kept
 * from. So what it was refused of the owner's own comes first, whichever program was to read it, with the write beside
 * it, and a refusal that quail can't place counts as one that may be private, or as a change where nothing is read.
 */
export function sandboxDenial(
  output: string,
  blocks: (path: string) => boolean,
  o: RunFacts = {},
): SandboxBlock | undefined {
  return inOneLook(() => {
    const lines = linesOf(output);
    const refused = refusedIn(lines, blocks, o);
    const notReads = lines.filter((l) => !READ_DENIAL.test(l));
    const block = blockIn(notReads, blocks, o) ?? (refused.isBlock ? {} : undefined);
    if (!block) return;
    // Here a line counts whatever it says: a program that found nothing may have been kept from looking.
    const named = output.split(/\r?\n/).flatMap((line) => privatePathsIn(line, NOT_FOUND.test(line)));
    const [path, ...also] = new Set([...named, ...refused.opened, ...refused.settings]);
    if (block.path && !isGuarded(block.path)) also.push(block.path);
    const known = path ? { path, ...(also.length && { also }) } : block;
    const unclear = refused.unclear ?? (o.isCut ? 'it printed more than quail reads' : undefined);
    // A block that names nothing is told as a write of any kind already.
    const changed = unclear || Object.keys(known).length ? refused.changed : undefined;
    return { ...known, ...(changed && { changed }), ...(unclear && { unclear }) };
  });
}

/** What the lines about a refusal say was refused of what the owner answers for each time. */
interface Refused {
  /** Private locations. */
  opened: string[];
  /** quail's settings, by the first path that names them (settingsIn). */
  settings: string[];
  /** One of these was refused in other words than those of a program that only reads. */
  isBlock: boolean;
  /** The first line about a change that quail can't place. */
  changed?: string;
  /** Why there may be more (SandboxBlock.unclear). */
  unclear?: string;
}

function refusedIn(lines: string[], blocks: (path: string) => boolean, o: RunFacts): Refused {
  const refused: Refused = { opened: [], settings: [], isBlock: false };
  const from = o.from ?? '/';
  const own = ownPaths(o);
  const about = lines.filter((l) => (isRefusal(l) || NOT_OPENED.test(l)) && !refusedProgram(l, o.programs ?? []));
  for (const [line, places] of withPlaces(about, from)) {
    const isWrite = isDenied(line) && !READ_DENIAL.test(line);
    const opened = privateIn(line, places);
    const settings = isWrite ? settingsIn(line, places) : [];
    refused.opened.push(...opened);
    if (!refused.settings.length) refused.settings = settings;
    if (opened.length || settings.length) refused.isBlock ||= isWrite;
    const isChange = isOfChange(line);
    if (refused[isChange ? 'changed' : 'unclear'] || !isRefusal(line) || touchesNothing(line, o)) continue;
    const leadOf = (path: string) => {
      // Past the limit no place is looked up, so none is known.
      const at = places.length ? placesIn(path, from) : [];
      const typed = placesOnItsLine(line, at, own);
      return guardedAt(path, at, isWrite) ?? knownAt(path, at, [...typed.filter(blocks), ...typed]);
    };
    const isPlaced = (paths: string[]) => {
      const leads = paths.map(leadOf);
      // Where the sandbox closes none of them, it was another that it refused, or it wasn't the sandbox.
      const explainsIt = (place?: string) => place && (blocks(place) || line.includes(NO_REASON));
      return !leads.includes(undefined) && leads.some(explainsIt);
    };
    const isClear =
      new Set(opened).size >= timesRefused(line) ||
      (NO_MATCH.test(line) ? placesOnItsLine(line, places, own).length > 0 : subjectsOf(line).every(isPlaced));
    if (isClear) continue;
    if (isChange) refused.changed = shownLine(line);
    else refused.unclear = `quail can't place "${shownLine(line)}"`;
  }
  return refused;
}

/** What the owner answers for each time that a path next to a refusal names, with the places it may lead to. */
const guardedAt = (path: string, places: string[], isWrite: boolean): string | undefined =>
  [...privateIn(path, places), ...(isWrite ? settingsIn(path, places) : [])][0];

/** Where any other leads, if quail can tell: to one of those that the command itself names, or by its full path. */
function knownAt(path: string, places: string[], typed: string[]): string | undefined {
  const [, full] = FULL_PATH.exec(path) ?? [];
  const known = full && places.length ? [...typed, full] : typed;
  return known.find((place) => realTarget(place) !== undefined);
}

/** How many refusals a line tells of: one, but for a program that prints a list of them. */
const timesRefused = (line: string): number => Math.max(1, line.match(REFUSED)?.length ?? 0);

/** Whether the one refusal that a line tells of is of a change (CHANGES). */
const isOfChange = (line: string): boolean => timesRefused(line) === 1 && CHANGES.test(line);

/** Whether the one refusal that a line tells of kept nothing from being read or changed. */
const touchesNothing = (line: string, o: RunFacts): boolean =>
  timesRefused(line) === 1 && (TOUCHES_NOTHING.test(line) || (!!o.offline && NETWORK.test(line)));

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
  const paths = fewOf([...strong, ...weak, ...npmPaths].flatMap(pathsIn));
  // One that quail can't follow can lead to something else than a write.
  const named = paths.filter((path) => realTarget(path) !== undefined);
  const closed = named.filter(blocks);
  // What is guarded is found in every line (sandboxDenial), so here a plain write says more.
  const blocked = closed.find((path) => !isGuarded(path)) ?? closed[0];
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
  const doing = { open: 'opening', change: 'changing', write: 'writing' };
  const guarded = guardedUses(block).map(({ act, what }) => `${doing[act]} ${what}`);
  if (guarded.length)
    return `\n[sandbox: quail's sandbox stopped this command from ${guarded.join(', and from ')}. Don't try to reach it another way; ask the user.]`;
  if (block.unclear && !block.path)
    return "\n[sandbox: quail's sandbox stopped this command from something that may be private. Don't try to reach it another way; ask the user.]";
  const where = block.path ? ` from writing to ${block.path}` : '';
  return `\n[sandbox: quail's sandbox stopped this command${where}. Auto mode only lets commands write inside the project, temp and cache folders. Don't retry it with other flags; ask the user to run it, or to turn off auto mode.]`;
}

/**
 * What the model is told when a command that ran unasked went past something private, or nothing: a total of `du` or a
 * list of `git status` is without it then, and "Operation not permitted" reads like a setting of macOS. `from` is the
 * folder it ran in and `addedUp` are the folders whose sizes it adds up (foldersAddedUp), for a line that throws its
 * errors away. `told` are the locations that the hint about its block names already. What the note says is true as well
 * where a refusal was only the text of a file.
 */
export function leftOutNote(output: string, from: string, addedUp: string[], told: string[] = []): string {
  return inOneLook(() => {
    const refused = linesOf(output).filter((line) => line.match(REFUSED));
    const named = [...withPlaces(refused, from)].flatMap(([line, places]) => privateIn(line, places));
    const leftOut = new Set([...named.flatMap((path) => privateAt(path) ?? []), ...addedUp.flatMap(privateFoldersIn)]);
    for (const location of leftOut) if (told.includes(location.path)) leftOut.delete(location);
    if (!leftOut.size) return '';
    return `\n[note: quail keeps commands that run unasked out of ${whatTheyHold([...leftOut])}. A total or a list is without that; tell the user so. A command that names such a place asks them first.]`;
  });
}
