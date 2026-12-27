import { type ChildProcessByStdio, spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { realTarget, within } from './pathutil';
import { childEnv } from './util/childenv';
import { startProblem } from './util/program';

/**
 * The macOS sandbox that auto mode runs shell commands in, and the one way quail spawns a shell command: run_command,
 * background jobs, hooks and checks all go through spawnSandboxed, so they share the process-group stop and the
 * Seatbelt profile. MCP servers share the stop alone (spawnGuarded). It lives outside src/tools so settings.ts (hooks
 * and checks) doesn't depend on a tool.
 */

// ── the sandbox profile ─────────────────────────────────────────────────────

/** Where a path really is (see realTarget), or the path itself when that can't be worked out. */
const realish = (p: string) => realTarget(resolve(p)) ?? resolve(p);

/** Folders under home that sandboxed commands may write: package-manager caches and toolchain stores. */
const CACHE_DIRS = [
  ...['.npm', '.cache', '.pnpm-store', 'Library/Caches', 'Library/pnpm', '.bun', '.cargo/registry', '.cargo/git'],
  ...['go/pkg', '.gradle', '.m2', '.yarn', '.local/share/pnpm', '.local/share/uv', '.rustup', '.node-gyp', '.deno'],
  ...['.pyenv', '.config/yarn'],
];

/** Whether `p` is inside (or is) `root`, ignoring case as the macOS disk does. */
const inside = (root: string, p: string) => within(root.toLowerCase(), p.toLowerCase());

/**
 * The PATH folders a sandboxed command must not write, by real path: every absolute PATH entry inside an area the
 * sandbox lets it write, since a program planted there would later run outside the sandbox whenever its name is
 * typed. A missing entry counts too (the command could create it). The project's own package-manager folders
 * (`node_modules/.bin`, an activated `.venv/bin` or `venv/bin`) stay writable: installs fill them, and they only run in
 * that project, from code the model can already edit. Folders that outlive the project (`~/.bun/bin`) and a plain
 * `bin/` stay protected. Relative entries are
 * skipped: they name a different folder in every directory, so no rule can cover them.
 */
/** Package-manager bin folders inside the project that installs must be able to write (see protectedPathDirs). */
const PROJECT_TOOL_BINS = /\/(?:node_modules\/\.bin|\.?venv\/bin)$/;

function protectedPathDirs(writable: string[], project: string): string[] {
  const entries = (process.env.PATH ?? '').split(':').filter((entry) => entry.startsWith('/'));
  const dirs = new Set<string>();
  for (const dir of entries.map(realish)) {
    if (!writable.some((area) => inside(area, dir))) continue;
    if (inside(project, dir) && PROJECT_TOOL_BINS.test(dir)) continue;
    dirs.add(dir);
  }
  return [...dirs];
}

/**
 * The folders above each protected PATH folder that the sandbox lets a command write. They are denied as literals:
 * files can still be made inside them, but they can't be renamed or replaced, which would swap in a new PATH folder.
 */
function writableAncestors(dirs: string[], writable: string[]): string[] {
  const found = new Set<string>();
  for (const dir of dirs)
    for (let up = dirname(dir); ; up = dirname(up)) {
      if (writable.some((area) => inside(area, up))) found.add(up);
      if (up === dirname(up)) break;
    }
  return [...found];
}

/**
 * A sandbox with the network off, which the egress guard asks for once a conversation has read a secret. `note` is
 * what a command that fails in it is told (why, and how to let it out); `localPorts` are the ports of local services
 * quail knows forward data off the machine (the model server, a local provider, SearXNG, an HTTP MCP server).
 */
export interface Offline {
  note: string;
  localPorts: number[];
}

/**
 * The rules for a sandbox with the network off, checked with sandbox-exec on macOS 27:
 * - every outgoing connection is denied, unix sockets included: mDNSResponder answers DNS through one, and a DNS
 *   name can carry data out. curl, node's DNS lookups and a connection to 192.0.2.1 fail; node, python, tsc and
 *   vitest run as usual.
 * - Launch Services and Apple Events are denied, so `open "https://…?d=…"` and `osascript` telling a browser or Mail
 *   to open a URL fail (error -13056 and -600) instead of sending the data through another app.
 * - localhost stays reachable for test suites' own servers, but only when no known local service listens there.
 *   Seatbelt can't deny one localhost port beside an allow of the rest: with `(remote ip "localhost:*")` anywhere in
 *   the profile, a rule for `localhost:11434` is ignored, whatever the order, and a profile that lists every other
 *   port fails to compile. So with a local model server (Ollama's default), localhost is denied as well. Other
 *   localhost services quail doesn't know of stay reachable when localhost is allowed.
 */
function offlineRules(localPorts: number[]): string {
  const localhost = localPorts.length ? '' : '\n(allow network-outbound (remote ip "localhost:*"))';
  return `
(deny network-outbound)${localhost}
(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.quarantine-resolver"))
(deny appleevent-send)`;
}

/** The folders the profile lets a command write, and the PATH folders (and the folders above them) it still denies. */
function writeAreas(cwd: string): { writable: string[]; pathDirs: string[]; ancestors: string[] } {
  const project = realish(cwd);
  const writable = [
    project,
    realish(tmpdir()),
    '/private/tmp',
    '/private/var/folders',
    ...CACHE_DIRS.map((d) => realish(join(homedir(), d))),
  ];
  const pathDirs = protectedPathDirs(writable, project);
  return { writable, pathDirs, ancestors: writableAncestors(pathDirs, writable) };
}

/**
 * Whether a PATH folder is one a sandboxed command could have written a program into: inside the project (its
 * `node_modules/.bin` and `.venv/bin` stay writable, see protectedPathDirs), a temp folder, or a relative entry (which
 * names a folder under wherever the command runs). Then a bare `npm` may be a file the model wrote, so the rerun
 * dialog offers no "don't ask again" (src/agent/rerun.ts).
 */
export function pathRunsFromWritable(cwd: string): boolean {
  const project = realish(cwd);
  const temp = [realish(tmpdir()), '/private/tmp', '/private/var/folders'];
  return (process.env.PATH ?? '').split(':').some((entry) => {
    if (!entry.startsWith('/')) return true;
    const dir = realish(entry);
    return inside(project, dir) || temp.some((t) => inside(t, dir));
  });
}

/** The devices sandboxProfile lets every command write: /dev/null, /dev/zero, /dev/dtracehelper, terminals, /dev/fd. */
const DEVICE_WRITES = /^\/dev\/(?:null|zero|dtracehelper)$|^\/dev\/tty|^\/dev\/fd\//;

/**
 * Whether sandboxProfile(cwd) refuses a write to `path` (absolute, as a command printed it): it lies outside every
 * writable area, or in a protected PATH folder. The denial check in src/tools/sandboxdenial.ts uses it to tell a
 * sandbox block from an ordinary permission error inside the project.
 */
export function sandboxBlocksWrite(cwd: string, path: string): boolean {
  // The devices the profile allows (its literal and regex rules), checked by name: realpath would turn /dev/fd/1 into
  // whatever the descriptor is.
  if (DEVICE_WRITES.test(resolve(path))) return false;
  const { writable, pathDirs, ancestors } = writeAreas(cwd);
  const p = realish(path);
  if (pathDirs.some((d) => inside(d, p)) || ancestors.some((a) => a.toLowerCase() === p.toLowerCase())) return true;
  return !writable.some((area) => inside(area, p));
}

/**
 * macOS Seatbelt profile: everything is allowed except file writes outside the project, temp directories and common
 * package-manager caches, and writes to PATH folders inside those (protectedPathDirs). Network stays on (installs
 * need it) unless `offline` (offlineRules), which the egress guard asks for once a conversation has read a secret.
 * Seatbelt applies the last rule that matches, so the PATH denials come after the allow list.
 */
export function sandboxProfile(cwd: string, offline?: Pick<Offline, 'localPorts'>): string {
  const { writable, pathDirs, ancestors } = writeAreas(cwd);
  const q = (p: string) => JSON.stringify(p);
  const denied = [...pathDirs.map((p) => `(subpath ${q(p)})`), ...ancestors.map((p) => `(literal ${q(p)})`)];
  const denyPath = denied.length ? `\n(deny file-write*\n  ${denied.join('\n  ')})` : '';
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  ${writable.map((p) => `(subpath ${q(p)})`).join('\n  ')}
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")
  (regex #"^/dev/tty") (regex #"^/dev/fd/"))${denyPath}${offline ? offlineRules(offline.localPorts) : ''}`;
}

/**
 * Why a folder can't be the project for sandboxed auto mode: the sandbox lets commands write anywhere in the project,
 * so with home (or a folder holding it, `/`, or a top-level folder such as /Users) that is nearly everything. It
 * refuses the folders checkpoints refuse to snapshot, compared by real path too. Undefined for a project folder.
 */
export function sandboxRootProblem(cwd: string): string | undefined {
  const home = realish(homedir());
  const forms = [resolve(cwd), realish(cwd)];
  const tooBroad = (p: string) => p === '/' || p.split('/').length <= 2 || inside(p, home);
  if (!forms.some(tooBroad)) return;
  const where = forms.some((p) => p.toLowerCase() === home.toLowerCase())
    ? 'your home folder'
    : `${resolve(cwd)}, a folder above your projects`;
  return `Auto mode won't run commands unasked in ${where}: the sandbox lets commands write anywhere in the project folder, so here they could change almost anything. Run quail in a project folder (cd into it first), or approve each command yourself.`;
}

export const canSandbox = process.platform === 'darwin';

// ── stopping commands ───────────────────────────────────────────────────────

/** How long a stopped command gets to exit after SIGTERM before its whole process group gets SIGKILL. */
export const KILL_GRACE_MS = 2000;
/**
 * The grace period as a shell command, by its path. The guard runs outside the command's sandbox, and PATH may hold a
 * folder the command can write (`.venv/bin`): a `sleep` put there would run without the sandbox. A server's PATH may
 * have none at all.
 */
const GRACE = `/bin/sleep ${KILL_GRACE_MS / 1000}`;

/**
 * How long until quail looks again at a group that the system could not tell about (lookForGroup). The guard stays for
 * that long.
 */
export const LOOK_AGAIN_MS = 1000;

/** Send a signal to a process, or with a negative number to a whole process group; false when it is already gone. */
function sendSignal(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Send a signal to a whole process group; false when the group is already gone. */
const signalGroup = (pgid: number, signal: NodeJS.Signals): boolean => sendSignal(-pgid, signal);

/**
 * Stop a process group that has lost its guard: SIGTERM now, and SIGKILL after the grace period from a shell that
 * outlives quail, as the guard would have.
 */
function stopUnguarded(pgid: number) {
  if (!signalGroup(pgid, 'SIGTERM')) return;
  const kill = () => signalGroup(pgid, 'SIGKILL');
  try {
    const reaper = spawn(GUARD_SHELL, ['-p', '-c', `${GRACE}; kill -s KILL -- -${pgid}`], {
      detached: true,
      stdio: 'ignore',
    });
    // Without a shell to wait, kill now rather than leave the group running.
    reaper.on('error', kill);
    reaper.unref();
  } catch {
    kill();
  }
}

// ── guarding commands ───────────────────────────────────────────────────────

/**
 * The shell that starts commands and MCP servers and guards them. Its `set -m` works without a terminal, which not
 * every sh's does.
 */
const GUARD_SHELL = '/bin/bash';

/** The descriptor of a guard's pipe to quail, after the command's stdin, stdout and stderr. */
const GUARD_FD = 3;

/**
 * The part of a guard that sends SIGTERM to what is left of the process group $1 once its leader, which got one first,
 * has ended. A leader that is still there after the grace period gets SIGKILL.
 */
const REST_AFTER_LEADER = [
  // `{1..20}` of a tenth of a second: the grace period.
  `for n in {1..${KILL_GRACE_MS / 100}}; do kill -s 0 "$1" || break; /bin/sleep 0.1 ${GUARD_FD}<&-; done`,
  'kill -s KILL "$1"',
  'kill -s TERM -- "-$1"',
];

/**
 * What the guard of a command or MCP server runs, so that it ends with quail however quail ends: an engine that is
 * stuck, crashes or is killed stops nothing itself. The guard waits for quail's word on the process group $1: `leave`
 * to let it be, or `kill` when quail has sent SIGTERM and only the SIGKILL is left to do. Many programs save on the
 * first SIGTERM and end at once on a second, so they get one. When the guard's pipe closes without a word, quail is
 * gone, and the guard does both. The guard's own word, `killed`, tells quail that its work is done: a guard that ends
 * without it was killed.
 *
 * With `leaderFirst` the SIGTERM goes to the leader alone, and to the rest once it has ended. npx, npm exec and uv run
 * stay as the parent of the MCP server they start and pass the signal on, so one to the whole group reached the server
 * twice. Quail's word `rest` says that it has told the leader.
 */
const guardScript = (leaderFirst: boolean) =>
  [
    // A command that stops others by name (`killall bash`) should not take away its own guard.
    'trap "" HUP INT TERM',
    // bash gives up a read after $TMOUT seconds, which would look like a quail that is gone.
    'unset TMOUT',
    `read -r word <&${GUARD_FD}`,
    '[ "$word" = leave ] && exit',
    `[ "$word" ] || kill -s TERM -- "${leaderFirst ? '' : '-'}$1"`,
    ...(leaderFirst ? ['if [ "$word" != kill ]; then', ...REST_AFTER_LEADER, 'fi'] : []),
    // Without the pipe, so that quail hears it at once when the guard is killed while it waits here.
    `${GRACE} ${GUARD_FD}<&-`,
    'kill -s KILL -- "-$1"',
    `echo killed >&${GUARD_FD}`,
  ].join('\n');

/**
 * Leaves the guard ($1), then becomes the command (after the --), so the command keeps the process id and exit code
 * quail waits for. `set -m` puts the guard in a process group of its own: the command's group is empty once the command
 * and all it started have ended. The guard is still in the command's session, and a system gives no new process a
 * number that a session has, so while the guard is there the group's number can't become another program's.
 *
 * What bash itself has to say on the way stays out of the command's stderr, which waits as descriptor 4: with `set -m`
 * about one start in a hundred says "child setpgid: Operation not permitted", as the shell and its child both make the
 * new group and one of them comes second.
 */
const START = [
  'exec 4>&2 2>/dev/null',
  // Reached only when bash gives up: it could not start the guard's process, and does not go on to the command.
  `trap 'echo "quail: the command was not started, because the computer can start no more processes. Quit something and try again." >&4' EXIT`,
  // A stop this early ends the shell as it would the command. Without this, bash would run the trap above first.
  `trap 'trap - EXIT TERM; kill -s TERM "$$"' TERM`,
  'set -m',
  // From a subshell that ends, so it is no child of the command: a program may wait for all the children it has.
  `(${GUARD_SHELL} -p -c "$1" quail-guard "$$" </dev/null >/dev/null 4>&- &)`,
  'set +m',
  'trap - EXIT TERM',
  // An exec of its own: with these on the last one, the bash of macOS leaves the program a copy of the pipe.
  `exec 2>&4 4>&- ${GUARD_FD}<&-`,
  'shift',
  // Variables to set, up to a --: see spawnGuarded.
  'while [ "$1" != -- ]; do export "$1"; shift; done; shift',
  // Its own --: the name of a program may begin with a dash.
  'exec -- "$@"',
].join('\n');

/**
 * What there is of a process group. EPERM, `unsure`, is what the system says of processes that quail may not signal
 * (sudo). macOS also says it of the last processes of a group that ended together, until the system has cleared them
 * away: of a test runner that kills its workers and exits.
 */
function lookForGroup(pgid: number): 'alive' | 'unsure' | 'gone' {
  try {
    process.kill(-pgid, 0);
    return 'alive';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'unsure' : 'gone';
  }
}

/**
 * The processes of one command or MCP server: itself and all it started, also what it left behind. Their group's
 * number is only safe to signal while the guard is there, so every stop goes through here.
 */
export class CommandGroup {
  /** `over`: its processes have ended or were let go, so its number may be another program's: never use it again. */
  private state: 'guarded' | 'stopping' | 'over' = 'guarded';
  /** The guard has sent the SIGKILL, so the number is no longer the group's. */
  private killed = false;
  /** quail's own SIGKILL, for a guard that sends none: a command can freeze its guard. */
  private lastResort?: NodeJS.Timeout;
  /** The next look at a group that may be gone, so its guard doesn't stay until somebody asks. */
  private nextLook?: NodeJS.Timeout;

  constructor(
    private pgid: number,
    private guard: Socket,
    private leaderFirst = false,
  ) {
    guard.on('error', () => {});
    guard.on('data', () => (this.killed = true));
    guard.on('close', () => this.guardEnded());
    // The pipe is open for as long as the command runs; it never keeps quail open by itself.
    guard.unref();
  }

  /** Whether one of its processes still runs. When none does, the guard goes too. */
  alive(): boolean {
    if (this.state === 'over') return false;
    const found = lookForGroup(this.pgid);
    if (found === 'gone') {
      this.leave();
      this.state = 'over';
    }
    if (found === 'unsure') this.lookAgain();
    return found !== 'gone';
  }

  private lookAgain() {
    this.nextLook ??= setTimeout(() => {
      this.nextLook = undefined;
      this.alive();
    }, LOOK_AGAIN_MS).unref();
  }

  /**
   * Stop all its processes: SIGTERM now, and SIGKILL from the guard after the grace period, so a process that ignores
   * SIGTERM can't outlive the stop, nor quail. With `leaderFirst` the guard tells the others, unless the leader has
   * ended already (guardScript). False when there is nothing to stop.
   */
  stop(): boolean {
    if (this.state === 'guarded') {
      const leaderTold = this.leaderFirst && sendSignal(this.pgid, 'SIGTERM');
      if (leaderTold || signalGroup(this.pgid, 'SIGTERM')) {
        this.state = 'stopping';
        this.guard.end(leaderTold ? 'rest\n' : 'kill\n');
        this.killLater(leaderTold ? 2 : 1);
        // One that may not be signalled keeps its guard for as long as it runs.
      } else this.alive();
    }
    return this.state === 'stopping';
  }

  /** Quail is done with it: the guard goes, and what still runs is left alone. A stop that has begun goes on. */
  leave() {
    if (this.state !== 'guarded') return;
    this.guard.end('leave\n');
    this.state = 'over';
  }

  /**
   * A guard that ends without a word from either side was killed: fail closed and end the group. Its number is the
   * group's for as long as one of its processes runs, and a system comes back to a number that is free only after all
   * the others.
   */
  private guardEnded() {
    if (this.state === 'guarded') {
      this.state = 'stopping';
      stopUnguarded(this.pgid);
      this.killLater();
      return;
    }
    clearTimeout(this.lastResort);
    this.kill();
    this.state = 'over';
  }

  /**
   * Has quail send the SIGKILL itself soon after the guard, or the shell that stands in for it, should have: after so
   * many grace periods, each with half a second to spare.
   */
  private killLater(periods = 1) {
    // Not from the timer itself: after quail was stuck it may come before the guard's word, which is already there.
    this.lastResort = setTimeout(() => setImmediate(() => this.kill()), periods * (KILL_GRACE_MS + 500)).unref();
  }

  private kill() {
    if (this.state === 'stopping' && !this.killed) signalGroup(this.pgid, 'SIGKILL');
  }
}

/** A program started by spawnGuarded. */
export interface GuardedProcess {
  /** Its `close` event also waits for the guard, so use onEnded. */
  child: ChildProcessByStdio<Writable | null, Readable, Readable>;
  /** Its processes; undefined when it failed to start. The caller stops or leaves them once it has ended. */
  group: CommandGroup | undefined;
  /** Calls `then` with the exit code or signal once it has ended and its output has been read (whenEnded). */
  onEnded: (then: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
}

/**
 * Start a program as the leader of its own process group, so a stop reaches every process it starts, and with a guard
 * that stops the group when quail is gone (guardScript). One that can't be started gives the child an `error` event, as
 * with Node's own spawn.
 */
export function spawnGuarded(
  command: string,
  args: string[],
  o: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    stdin?: 'pipe' | 'ignore';
    /** Stops the program itself first, and what it started once it has ended: for one that may pass the signal on. */
    leaderFirst?: boolean;
  },
): GuardedProcess {
  // macOS takes these from a program of its own such as the shell, which sets them again.
  const kept = Object.entries(o.env).flatMap(([name, value]) => (/^DYLD_\w+$/.test(name) ? [`${name}=${value}`] : []));
  // -p: bash leaves BASH_ENV and the functions in the environment to the program.
  const guard = guardScript(!!o.leaderFirst);
  const start = [GUARD_SHELL, '-p', '-c', START, 'quail', guard, ...kept, '--', command, ...args];
  // A program that can't be started is asked for by itself, for Node's own error: bash's words would name bash.
  const [file, ...rest] = startProblem(command, o.env.PATH, o.cwd) ? [command, ...args] : start;
  const child = spawn(file!, rest, {
    cwd: o.cwd,
    detached: true,
    env: o.env,
    stdio: [o.stdin ?? 'ignore', 'pipe', 'pipe', 'pipe'],
    // A stdin chosen at run time defeats spawn's overloads; stdout and stderr are always pipes.
  }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
  const pipe = child.stdio[GUARD_FD] as unknown as Socket;
  const group = child.pid ? new CommandGroup(child.pid, pipe, o.leaderFirst) : undefined;
  return { child, group, onEnded: whenEnded(child, group) };
}

/** How often quail looks whether a command that has ended left a process of its own, in ms. */
const LOOK_MS = 50;
/** How often quail reads on when there still was something to read, before it takes the rest for a daemon's. */
const LAST_READS = 10;

/**
 * GuardedProcess.onEnded. A command has ended when its program has and its output is closed. A daemon it started may
 * keep the output open for as long as it lives. It has a session of its own, so no stop reaches it either: once none of
 * the command's own processes is left, quail reads what is in the pipes and waits no longer.
 */
function whenEnded(child: GuardedProcess['child'], group: CommandGroup | undefined): GuardedProcess['onEnded'] {
  const outputs = [child.stdout, child.stderr];
  const waiting: Parameters<GuardedProcess['onEnded']>[0][] = [];
  let open = 1 + outputs.length;
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    for (const then of waiting) then(child.exitCode, child.signalCode);
  };
  const closed = () => {
    if (--open === 0) end();
  };
  const look = () => {
    setTimeout(() => {
      if (over) return;
      if (group?.alive()) return look();
      void readRest(outputs).then(() => {
        if (!over) for (const output of outputs) leaveOpen(output);
        end();
      });
    }, LOOK_MS);
  };
  return (then) => {
    // An MCP server's end is its owner's to see: only a command that is waited for is looked after.
    if (waiting.push(then) > 1) return;
    child.on('exit', () => {
      closed();
      if (!over) look();
    });
    for (const output of outputs) output.on('close', closed);
  };
}

/**
 * Waits until what is in the pipes has gone to their readers. Node reads a pipe empty each time it comes to it, also
 * after quail was busy, so once it has come to them and found nothing, all that was written before has been read. A
 * daemon that writes all the time ends the wait too.
 */
async function readRest(outputs: Readable[]): Promise<void> {
  for (let n = 0; n < LAST_READS; n++) {
    let read = false;
    const heard = () => {
      read = true;
    };
    for (const output of outputs) output.on('data', heard);
    // Timers run before the pipes are read, and setImmediate after.
    await new Promise<void>((resolve) => setTimeout(() => setImmediate(resolve), 20));
    for (const output of outputs) output.off('data', heard);
    if (!read) return;
  }
}

/**
 * Lets a daemon keep the output it was given: a closed pipe would end it at its next word. What it writes is thrown
 * away, and quail can quit. The listeners go, since they would keep the command and all it wrote for as long as the
 * daemon lives.
 */
function leaveOpen(output: Readable) {
  output.removeAllListeners('data');
  output.removeAllListeners('close');
  output.resume();
  (output as Socket).unref();
}

// ── spawning ────────────────────────────────────────────────────────────────

/** The longest delay a Node timer takes (about 24 days). Asked for more, setTimeout fires after 1 ms instead. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Options for spawnSandboxed. */
export interface SandboxedOptions {
  cwd: string;
  /** What the shell gets after the command: `$0`, then the positional parameters `$1`… */
  args?: string[];
  /** Run inside sandboxProfile(cwd); ignored where canSandbox is false. */
  sandbox?: boolean;
  /** With sandbox: the network off as well (see offlineRules). */
  offline?: Pick<Offline, 'localPorts'>;
  /** Variables set over quail's own environment. */
  env?: Record<string, string>;
  /** Stops the command's process group when it aborts. */
  signal?: AbortSignal;
  /** Stops the command's process group after this long, or after MAX_TIMER_MS when that is sooner. */
  timeoutMs?: number;
  /** 'pipe' when the caller writes the command's stdin (hooks get a JSON payload); 'ignore' by default. */
  stdin?: 'pipe' | 'ignore';
}

/** A started command and why quail stopped it, if it did. */
export interface SandboxedRun extends GuardedProcess {
  /** The timeout fired (it stays true even if an abort follows). */
  readonly timedOut: boolean;
  /** The latest reason quail stopped the command. */
  readonly stoppedFor: 'timeout' | 'abort' | undefined;
}

/**
 * Start `$SHELL -c command` (wrapped in sandbox-exec when sandboxed) with a process group and a guard of its own
 * (spawnGuarded). A timeout or abort stops the group with SIGTERM, then SIGKILL after the grace period; the timer and
 * abort listener are removed once the command ends or fails to start. Its stdout and stderr deliver UTF-8 text, not
 * buffers.
 */
export function spawnSandboxed(command: string, o: SandboxedOptions): SandboxedRun {
  const shell = process.env.SHELL || '/bin/bash';
  const sandboxed = o.sandbox && canSandbox ? ['/usr/bin/sandbox-exec', '-p', sandboxProfile(o.cwd, o.offline)] : [];
  const [program, ...args] = [...sandboxed, shell, '-c', command, ...(o.args ?? [])];
  const { child, group, onEnded } = spawnGuarded(program!, args, { cwd: o.cwd, env: childEnv(o.env), stdin: o.stdin });
  // One decoder per pipe: 'data' then delivers text, and a multi-byte character that a chunk boundary splits comes
  // through whole. Decoding each chunk on its own turned both halves into U+FFFD (é, ✓ and emoji in long output).
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let timedOut = false;
  let stoppedFor: SandboxedRun['stoppedFor'];
  const stop = (why: 'timeout' | 'abort') => {
    // It has ended by itself, and quail only reads the last of its output: the result is its own.
    if ((child.exitCode ?? child.signalCode) !== null && !group?.alive()) return;
    stoppedFor = why;
    if (why === 'timeout') timedOut = true;
    group?.stop();
  };
  const timer =
    o.timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), Math.min(o.timeoutMs, MAX_TIMER_MS));
  const onAbort = () => stop('abort');
  o.signal?.addEventListener('abort', onAbort, { once: true });
  // A signal that fired before now tells its new listeners nothing.
  if (o.signal?.aborted) onAbort();
  const done = () => {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
  };
  child.on('error', done);
  onEnded(done);
  return {
    child,
    group,
    onEnded,
    get timedOut() {
      return timedOut;
    },
    get stoppedFor() {
      return stoppedFor;
    },
  };
}
