import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Runs a script that has macOS open a file from anywhere: PDFKit for a PDF, ImageIO for a picture. Both have had holes
 * that a file could use to take over the program that opens it. So the script gets the file through its input and
 * answers through its output, and the sandbox around it keeps it from all files, the network and other programs.
 */

const SANDBOX = '/usr/bin/sandbox-exec';
const OSASCRIPT = '/usr/bin/osascript';

/**
 * Everything is denied but what osascript needs to start and macOS's own frameworks to load (system.sb). That file also
 * lets a program ask some of macOS's services, write to its log, to /dev/null and to /cores, so those are denied after
 * it. They are named as it names them: a rule for all of `mach-lookup` or `file-write*` loses to one for a single name
 * or a single way to write. Without the metadata of /usr osascript crashes. The last two rules are for HEIC and AVIF
 * photos, which macOS decodes in a program of its own, itself in a sandbox.
 */
const PROFILE = [
  '(version 1)',
  '(deny default)',
  '(import "system.sb")',
  '(deny mach-lookup (global-name-prefix "") (local-name-prefix ""))',
  '(deny network-outbound (subpath "/"))',
  '(deny file-write* file-write-data (subpath "/"))',
  `(allow process-exec (literal "${OSASCRIPT}"))`,
  `(allow file-read* (literal "${OSASCRIPT}"))`,
  '(allow file-read-metadata (literal "/usr") (literal "/usr/bin"))',
  '(allow mach-lookup (xpc-service-name "com.apple.coremedia.videodecoder"))',
  '(allow iokit-open-user-client (iokit-user-client-class "IOSurfaceRootUserClient"))',
].join('');

/** How long a script may take unless its caller knows better. */
const TIMEOUT_MS = 60_000;
/** Room for the largest answer: a picture of 20 MB in base64, or the text of a long PDF as JSON. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface MacScript {
  /** JavaScript for Automation with a `run` function that gets `args` and returns the answer. */
  script: string;
  args: string[];
  /** The file, which the script reads from its input. */
  input: Buffer;
  timeoutMs?: number;
}

/** The script gave no answer: it took too long (`isSlow`), or macOS couldn't make sense of the file. */
export class MacScriptError extends Error {
  readonly isSlow: boolean;

  constructor(message: string, isSlow: boolean) {
    super(message);
    this.isSlow = isSlow;
  }
}

/** Whether this computer can run such a script: only macOS has the sandbox, and quail never runs one without it. */
export const hasMacScripts = (): boolean => process.platform === 'darwin' && existsSync(SANDBOX);

const failed = () => new MacScriptError('The script failed.', false);
const slow = () => new MacScriptError('The script took too long.', true);

/**
 * What both ways to run a script hand to Node. The environment is empty, since quail's own holds keys and a script has
 * no use for them. That is no wall: one that was taken over can still ask the kernel for its parent's (the sysctl
 * KERN_PROCARGS2), which no rule of the sandbox was found to stop. All it could do with it is to put it in its answer.
 * SIGKILL is the one signal such a program can't ignore.
 */
function command({ script, args, timeoutMs = TIMEOUT_MS }: MacScript) {
  if (!hasMacScripts()) throw new MacScriptError('Only macOS can run this script.', false);
  const options = { env: {}, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES } as const;
  return { args: ['-p', PROFILE, OSASCRIPT, '-l', 'JavaScript', '-e', script, ...args], options };
}

/** Runs `job` and gives what it printed. Ends with `signal`; throws a MacScriptError when there is no answer. */
export async function runMacScript(job: MacScript, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const { args, options } = command(job);
  return new Promise((resolve, reject) => {
    const child = execFile(SANDBOX, args, { ...options, signal }, (e, stdout) => {
      if (!e) resolve(stdout);
      else if (signal.aborted) reject(signal.reason);
      else reject(e.killed && e.signal === 'SIGKILL' ? slow() : failed());
    });
    // A script may end before it has read all of the file; what it printed is the answer all the same.
    child.stdin?.on('error', () => {});
    child.stdin?.end(job.input);
  });
}

/** The same for a caller that can't wait: nothing else in quail runs until it is done. */
export function runMacScriptSync(job: MacScript): string {
  const { args, options } = command(job);
  const { status, signal, stdout } = spawnSync(SANDBOX, args, { ...options, input: job.input, encoding: 'utf8' });
  if (signal === 'SIGKILL') throw slow();
  if (status !== 0) throw failed();
  return stdout;
}
