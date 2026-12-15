/**
 * Telling from a sandboxed command's output that quail's sandbox stopped it writing somewhere. macOS's sandbox writes
 * its denials to the unified log, which takes seconds to read back, so this reads what the command printed instead.
 * It runs for sandboxed runs only, and regardless of the exit code: `npm install -g x 2>&1 | tail -8` exits 0 through
 * the pipe while npm failed (seen with ornith-1.5:9b, which then retried with --force because nothing told it quail had
 * blocked the write).
 *
 * The outputs it is tested with were taken from real commands under sandbox-exec on macOS 27 (test/sandbox-denial.test.ts).
 */

/**
 * A sandbox block: the path the command tried to write, when its output named one, or `offline` when a run with the
 * network cut off (after a taint) was refused something without a path, which is the network far more often than a
 * write.
 */
export interface SandboxBlock {
  path?: string;
  offline?: true;
  /** The program the sandbox refused to start (setuid programs such as `ps` and `top`), not a write. */
  launch?: string;
}

/** Lines that mean the kernel refused an operation the way the sandbox does (EPERM). */
const DENIED = [
  /operation not permitted/i, // touch, mkdir, cp, ln, bash, zsh (lowercase), python, pip, node
  /read-only file system/i,
  /\bEPERM\b/,
  /rejected by your operating system/i, // npm's summary of an EPERM
  /sandbox_apply|sandbox-exec:/i, // the sandbox itself could not start
];
/**
 * Lines that only count when they are a write to a path the sandbox refuses. Seatbelt answers a denied write with
 * EPERM, so EACCES is nearly always an ordinary permission error, and a read never is the sandbox (it allows reads).
 */
const DENIED_IF_PATH = [/\bEACCES\b/, /permission denied/i];
/** The write operations an EACCES line must name to count (node's `EACCES: permission denied, mkdir '/x'`). */
const WRITE_OP = /\b(?:mkdir|rename|unlink|rmdir|symlink|link|copyfile|chmod|chown|utime|write)\b/;
/**
 * A refused read: macOS privacy controls answer reads with EPERM too (`ls ~/Library/Mail`), which the sandbox never
 * does. `open` isn't here: node opens a file to write it.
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
/** npm names the path on a line of its own (`npm error path /opt/…`, or `path: '/opt/…'` in an error object). */
const NPM_PATH = /^npm (?:error|ERR!)\s+(?:path:?\s)/;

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

/**
 * Whether a sandboxed command's output shows the sandbox blocked a write, and where. `blocks` says whether the sandbox
 * refuses a write to a path (sandboxBlocksWrite for the project): a refusal inside the writable areas is an ordinary
 * permission error and isn't reported, and a path-less denial counts only for the strongest signs. `offline`: the run
 * had the network cut off, so a path-less denial is reported as that instead. `programs` are the programs the command
 * runs, as written: a refusal that names one of them is a program the sandbox won't start, not a write.
 */
export function sandboxDenial(
  output: string,
  blocks: (path: string) => boolean,
  o: { offline?: boolean; programs?: string[] } = {},
): SandboxBlock | undefined {
  const all = output.split(/\r?\n/).filter((l) => !READ_DENIAL.test(l));
  const launches = all.map((l) => refusedProgram(l, o.programs ?? []));
  const lines = all.filter((_, i) => !launches[i]);
  const launch = launches.find(Boolean);
  const block = writeBlock(lines, blocks, o);
  if (block) return block;
  if (launch) return { launch };
}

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
function writeBlock(
  lines: string[],
  blocks: (path: string) => boolean,
  o: { offline?: boolean },
): SandboxBlock | undefined {
  const strong = lines.filter((l) => DENIED.some((re) => re.test(l)));
  const weak = lines.filter((l) => DENIED_IF_PATH.some((re) => re.test(l)) && WRITE_OP.test(l));
  if (!strong.length && !weak.length) return;
  const npmPaths = strong.length ? lines.filter((l) => NPM_PATH.test(l)) : [];
  const named = [...strong, ...weak, ...npmPaths].flatMap(pathsIn);
  const blocked = named.find(blocks);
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
  const where = block.path ? ` from writing to ${block.path}` : '';
  return `\n[sandbox: quail's sandbox stopped this command${where}. Auto mode only lets commands write inside the project, temp and cache folders. Don't retry it with other flags; ask the user to run it, or to turn off auto mode.]`;
}
