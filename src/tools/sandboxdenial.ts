/**
 * Telling from a sandboxed command's output that quail's sandbox stopped it writing somewhere. macOS's sandbox writes
 * its denials to the unified log, which takes seconds to read back, so this reads what the command printed instead.
 * It runs for sandboxed runs only, and regardless of the exit code: `npm install -g x 2>&1 | tail -8` exits 0 through
 * the pipe while npm failed (seen with ornith-1.5:9b, which then retried with --force because nothing told it quail had
 * blocked the write).
 *
 * The outputs it is tested with were taken from real commands under sandbox-exec on macOS 27 (test/sandbox-denial.test.ts).
 */

/** A sandbox block: the path the command tried to write, when its output named one. */
export interface SandboxBlock {
  path?: string;
}

/** Lines that mean the kernel refused an operation the way the sandbox does (EPERM). */
const DENIED = [
  /operation not permitted/i, // touch, mkdir, cp, ln, bash, zsh (lowercase), python, pip, node
  /read-only file system/i,
  /\bEPERM\b/,
  /rejected by your operating system/i, // npm's summary of an EPERM
  /sandbox_apply|sandbox-exec:/i, // the sandbox itself could not start
];
/** Lines that only count when the path they name is one the sandbox refuses: EACCES is also a plain permission error. */
const DENIED_IF_PATH = [/\bEACCES\b/, /permission denied/i];
/** Signs strong enough to count as a block when the output names no path at all. */
const DENIED_WITHOUT_PATH = [
  /operation not permitted/i,
  /read-only file system/i,
  /rejected by your operating system/i,
  /sandbox_apply/i,
];
/** npm names the path on a line of its own (`npm error path /opt/…`, or `path: '/opt/…'` in an error object). */
const NPM_PATH = /^npm (?:error|ERR!)\s+(?:path:?\s)/;

/** Absolute paths in a line, without the quotes and punctuation that tools put around them. */
function pathsIn(line: string): string[] {
  const found: string[] = [];
  for (const m of line.matchAll(/(?:^|[\s'"`(=,])(\/[^\s'"`:,)]+)/g)) {
    const path = m[1].replace(/[.;]+$/, '');
    if (path.length > 1) found.push(path);
  }
  return found;
}

/**
 * Whether a sandboxed command's output shows the sandbox blocked a write, and where. `blocks` says whether the sandbox
 * refuses a write to a path (sandboxBlocksWrite for the project): a refusal inside the writable areas is an ordinary
 * permission error and isn't reported, and a path-less denial counts only for the strongest signs.
 */
export function sandboxDenial(output: string, blocks: (path: string) => boolean): SandboxBlock | undefined {
  const lines = output.split(/\r?\n/);
  const strong = lines.filter((l) => DENIED.some((re) => re.test(l)));
  const weak = lines.filter((l) => DENIED_IF_PATH.some((re) => re.test(l)));
  if (!strong.length && !weak.length) return;
  const named = [...strong, ...weak, ...lines.filter((l) => NPM_PATH.test(l))].flatMap(pathsIn);
  const blocked = named.find(blocks);
  if (blocked) return { path: blocked };
  if (named.length) return;
  return strong.some((l) => DENIED_WITHOUT_PATH.some((re) => re.test(l))) ? {} : undefined;
}

/** What the model is told after a block, naming the path when it is known. */
export function sandboxHint(block: SandboxBlock): string {
  const where = block.path ? ` from writing to ${block.path}` : '';
  return `\n[sandbox: quail's sandbox stopped this command${where}. Auto mode only lets commands write inside the project, temp and cache folders. Don't retry it with other flags; ask the user to run it, or to turn off auto mode.]`;
}
