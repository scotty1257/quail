import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { z } from 'zod';
import type { EffectDraft } from '../autonomy/effect';
import { join, type Label, UNLABELLED } from '../autonomy/label';
import { hasHidden, waitSaid } from '../autonomy/said';
import { placeSaid } from '../autonomy/words';
import { gatedKinds, leftOutFor } from '../llm/share';
import { realTarget } from '../pathutil';
import {
  type CommandGroup,
  canSandbox,
  MAX_TIMER_MS,
  type Offline,
  type SandboxedOptions,
  type SandboxedRun,
  sandboxBlocksWrite,
  sandboxRootProblem,
  spawnSandboxed,
} from '../sandbox';
import { countOf } from '../util/count';
import { isBlank, lastLine, shownOutput, tailText, unseenIn, writtenOut } from '../util/text';
import { AMPERSAND_HINT, classifyCommand, foldersAddedUp, gitStartFolder, startFolder } from './classify';
import type { EnvValues } from './envvalues';
import { outputCard } from './outputshape';
import { defineTool, givenNumber, keptOf, type ToolContext, traitsFor, truncate } from './registry';
import { leftOutNote, type SandboxBlock, sandboxDenial, sandboxHint } from './sandboxdenial';
import { cdHint, hasBackgroundAmpersand, partialCloneHint, serverHint, setupHints } from './setuphints';
import { parseShellLine } from './shellwords';
import { summarizeTestOutput } from './testoutput';

// ── stopping commands ───────────────────────────────────────────────────────

/** The processes of foreground run_command calls still running. */
const foregroundGroups = new Set<CommandGroup>();

/**
 * The environment every run_command and background job gets: no colour, no pager, CI mode. CDPATH is cleared because
 * it would send a relative `cd` somewhere other than the folder classifyCommand resolved it to. The editors are set to
 * `false` because a command has no terminal: an editor (vi, say, for `git commit` without -m) waits forever on the
 * pipe and the call only ends at its timeout. With `false` git fails at once, and its message says to use -m.
 */
const COMMAND_ENV = {
  CI: '1',
  FORCE_COLOR: '0',
  NO_COLOR: '1',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  CDPATH: '',
  GIT_EDITOR: 'false',
  VISUAL: 'false',
  EDITOR: 'false',
};

/** Whether a sandboxed command's output shows quail's sandbox blocked a write (see sandboxDenial). */
function sandboxBlockIn(out: string, cwd: string, offline: boolean, command: string, isCut = false) {
  const { commands, redirects } = parseShellLine(command);
  const words = commands.map((c) => c.argv);
  return sandboxDenial(out, (p) => sandboxBlocksWrite(cwd, p), {
    offline,
    programs: words.map(([program]) => program ?? ''),
    own: [...words, ...redirects.map((r) => ['sh', r.target])],
    from: startFolder(command, cwd),
    isCut,
  });
}

/**
 * What the model is told of the private places that a sandboxed command went past (leftOutNote), besides those that the
 * hint about its block names already.
 */
const leftOutOf = (command: string, out: string, cwd: string, { path = '', also = [] }: SandboxBlock = {}): string =>
  leftOutNote(out, startFolder(command, cwd), foldersAddedUp(command, cwd), [path, ...also]);

/**
 * What a sandboxed command's output gets after a block: the hint, or for a run cut off from the network the offline
 * note (which says why and how to let it out). `offlineNote` is added separately for any failed offline run, so it is
 * left out here when that will happen.
 */
function blockNote(block: SandboxBlock, offlineNote: string | undefined, failed: boolean): string {
  if (block.offline && offlineNote) return failed ? '' : offlineNote;
  return sandboxHint(block);
}

/** The setup hints for a command's output (see setupHints); Homebrew lines only on macOS. */
const hintsFor = (out: string) => setupHints(out, { brew: process.platform === 'darwin' }).join('');

// ── background jobs ─────────────────────────────────────────────────────────

export interface Job {
  id: number;
  command: string;
  cwd: string;
  pid?: number;
  /** Its processes; undefined when it failed to start. */
  group?: CommandGroup;
  out: string;
  /** Output already returned to the model by `jobs output`. */
  readTo: number;
  started: number;
  exitCode?: number | null;
  /** The model has been told that the job ended. */
  reported: boolean;
  sandboxed: boolean;
  /** In either sandbox, also the one for commands that only read. */
  isConfined: boolean;
  /** Ran with the network off after a taint, and does more than read: the note a failed job's output gets. */
  offline?: string;
  /** What shows that it printed an environment file it found as it started; dropped once its last output is read. */
  envAtStart?: EnvValues;
  /** What the conversation that started it had read by then: its command line can repeat some of that. */
  hasRead?: Label;
  /** That conversation held the owner's money records by then (Session.holdsMoney): no other one is told of the job. */
  holdsMoney?: boolean;
}

const jobs = new Map<number, Job>();
let nextJobId = 1;

/**
 * The background jobs started in `cwd`, or every job when no folder is given. A job belongs to the folder it was
 * started in: quail web, the desktop app and quail serve run several conversations in one process, and one project's
 * model must not be told about, read or stop another project's job. Sessions in the same folder share its jobs.
 */
export const listJobs = (cwd?: string) => [...jobs.values()].filter((j) => cwd === undefined || j.cwd === cwd);

/**
 * A job runs until its process group is gone, not until its shell exits: `server > log 2>&1 &` closes the job's pipes
 * at once, and the job has its exitCode while the server keeps running.
 */
const isRunning = (j: Job): boolean => j.exitCode === undefined || !!j.group?.alive();
/** The jobs still running, in `cwd` or everywhere (see listJobs). */
export const runningJobs = (cwd?: string) => listJobs(cwd).filter(isRunning);

/**
 * Start a background job; `offline` (set after a taint) runs one in either sandbox with the network off, and
 * `envAtStart` is what the project's environment files hold now.
 */
export function startJob(
  command: string,
  cwd: string,
  sandbox: boolean | 'reads',
  offline?: Offline,
  envAtStart?: EnvValues,
): Job {
  const sandboxed = sandbox === true;
  const run = spawnSandboxed(command, {
    cwd,
    sandbox,
    offline,
    gitFolder: gitStartFolder(command, cwd),
    env: COMMAND_ENV,
  });
  const { child, group } = run;
  const job: Job = {
    id: nextJobId++,
    command,
    cwd,
    pid: child.pid,
    group,
    out: '',
    readTo: 0,
    started: Date.now(),
    reported: false,
    sandboxed,
    isConfined: !!sandbox,
    offline: sandboxed ? offline?.note : undefined,
    envAtStart,
  };
  const onData = (d: string) => {
    job.out += d;
    if (job.out.length > 400_000) {
      // tailText, not slice: a cut inside an emoji would leave half of it at the start (#195).
      const kept = tailText(job.out, 200_000);
      const cut = job.out.length - kept.length;
      job.out = kept;
      job.readTo = Math.max(0, job.readTo - cut);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => {
    job.out += `\nFailed to start: ${e.message}`;
    job.exitCode = 127;
  });
  run.onEnded((code, sig) => {
    job.exitCode = code ?? (sig ? 128 : 1);
    // Its guard goes now, not when somebody next asks for the job, unless the command left a process behind.
    group?.alive();
  });
  jobs.set(job.id, job);
  return job;
}

/**
 * Stop a running job's whole process group; false when the job is not running (see isRunning) or, with `cwd`, was
 * started in another folder.
 */
export function killJob(id: number, cwd?: string): boolean {
  const j = jobs.get(id);
  if (!j || (cwd !== undefined && j.cwd !== cwd) || !isRunning(j)) return false;
  return !!j.group?.stop();
}

/**
 * Stop the background jobs started in `cwd` and drop them from the list, for a session that is done with its folder.
 * A running job's pipes keep the process alive, and its output means nothing to a later session elsewhere.
 */
export function killJobsIn(cwd: string) {
  for (const j of listJobs())
    if (j.cwd === cwd) {
      j.group?.stop();
      jobs.delete(j.id);
    }
}

/**
 * Stop every running job and foreground command because quail is leaving. Safe to call from an `exit` handler: the
 * SIGKILL that follows the grace period comes from each command's guard, since quail's own timers never fire once it
 * exits. A command that is stopped twice gets one SIGTERM.
 */
export function killAllJobs() {
  for (const j of jobs.values()) j.group?.stop();
  for (const group of foregroundGroups) group.stop();
}
process.once('exit', killAllJobs);

/**
 * Jobs started in `cwd` that finished since the model last heard about them (marks them reported). Another folder's
 * jobs are left for a session there: taking them would tell this model about a job it never started, and the
 * conversation that started it would never hear that it ended.
 */
export function takeJobNotices(cwd: string): string[] {
  // Nobody labels a notice, so a command line that may repeat what a chat is held to is left to `jobs`, which does.
  const lineOf = (j: Job) => (j.holdsMoney || (j.hasRead && gatedKinds(j.hasRead).length) ? '' : ` (\`${j.command}\`)`);
  const out: string[] = [];
  for (const j of listJobs(cwd)) {
    if (isRunning(j) || j.reported) continue;
    j.reported = true;
    out.push(
      `Background job #${j.id}${lineOf(j)} exited with code ${j.exitCode}. Use jobs output ${j.id} to see its output.`,
    );
  }
  return out;
}

/** "running" or "exited <code>", by the process group, so `/jobs` and the `jobs` tool agree. */
export const jobState = (j: Job) => (isRunning(j) ? 'running' : `exited ${j.exitCode}`);

const jobLine = (j: Job, what = j.command) =>
  `#${j.id} ${jobState(j)} · ${Math.round((Date.now() - j.started) / 1000)}s · ${what}`;

/** What a model reads in place of a job's command line and output, when it may not have what these can hold. */
function jobLeftOut(j: Job, ctx: ToolContext): string | undefined {
  if (j.holdsMoney && !ctx.holdsMoney)
    return "Left out: the conversation that started it has the user's money records in it.";
  const kinds = keptOf(j.hasRead ?? UNLABELLED, ctx);
  if (!kinds.length) return undefined;
  return leftOutFor(kinds, ctx.model ?? 'this model', 'the conversation that started it holds');
}

/** What a conversation has read once it is told of these jobs, whichever conversation in the folder started them. */
const broughtBy = (told: Job[]): Label => join(UNLABELLED, ...told.map((j) => j.hasRead ?? UNLABELLED));

export const jobsTool = defineTool({
  name: 'jobs',
  description:
    'Manage background commands started with run_command background=true: list them, read new output, or kill one.',
  schema: z.object({
    action: z.enum(['list', 'output', 'kill']).describe('list | output | kill'),
    id: z.number().optional().describe('Job number (for output and kill)'),
  }),
  risk: 'safe',
  traits: traitsFor({}),
  label: (a) => `${a.action}${a.id ? ` #${a.id}` : ''}`,
  async run({ action, id: sentId }, ctx) {
    const id = givenNumber(sentId);
    // Only this folder's jobs: another conversation's job is not this model's to read or stop (see listJobs).
    const mine = listJobs(ctx.cwd);
    if (action === 'list') {
      return {
        output: mine.length ? mine.map((j) => jobLine(j, jobLeftOut(j, ctx))).join('\n') : 'No background jobs.',
        summary: `${runningJobs(ctx.cwd).length} running`,
        brings: broughtBy(mine.filter((j) => !jobLeftOut(j, ctx))),
      };
    }
    const jobs = `Jobs: ${mine.map((x) => `#${x.id}`).join(', ') || 'none'}`;
    // A kill has to name its job: the newest one may be another conversation's.
    if (action === 'kill' && id === undefined)
      return { output: `id is required to kill a job. ${jobs}`, isError: true, summary: 'no id' };
    const j = id !== undefined ? mine.find((x) => x.id === id) : runningJobs(ctx.cwd).at(-1);
    if (!j) {
      const missing = id !== undefined ? `No job ${id}.` : 'No job is running. id is required to read one that ended.';
      return {
        output: `${missing} ${jobs}`,
        isError: true,
        summary: id !== undefined ? 'no such job' : 'none running',
      };
    }
    if (action === 'kill') {
      const ok = killJob(j.id);
      return {
        output: ok ? `Stopped job #${j.id}.` : `Job #${j.id} is not running.`,
        summary: ok ? 'stopped' : 'not running',
      };
    }
    // Before anything of it counts as read: a conversation that may have it can still ask.
    const leftOut = jobLeftOut(j, ctx);
    if (leftOut) return { output: leftOut, summary: 'left out' };
    const fresh = j.out.slice(j.readTo);
    j.readTo = j.out.length;
    const running = isRunning(j);
    if (!running) {
      j.reported = true;
      j.envAtStart = undefined;
    }
    let body = truncate(fresh.trim(), 12000) || '(no new output)';
    const blocked = j.sandboxed ? sandboxBlockIn(fresh, j.cwd, !!j.offline, j.command) : undefined;
    const failed = !running && j.exitCode !== 0;
    if (blocked) body += blockNote(blocked, j.offline, failed);
    if (j.isConfined && fresh.trim()) body += leftOutOf(j.command, fresh, j.cwd, blocked);
    body += hintsFor(fresh);
    if (j.offline && failed) body += j.offline;
    return {
      output: `${body}\n[${jobLine(j)}]`,
      summary: `${countOf(fresh.trim() ? fresh.trim().split('\n').length : 0, 'new line')} · ${running ? 'running' : `exit ${j.exitCode}`}`,
      progressed: running || !!fresh.trim(),
      idle: running && !fresh.trim(),
      brings: broughtBy([j]),
    };
  },
  // Its totals start again after a poll that moved on, so a dev server can be watched for as long as it runs.
  rereads: (a) => a.action === 'output',
});

/** Told to the model when a command ended with a process it started still running, which quail then stopped. */
const LEFTOVER_NOTE =
  'quail stopped a process this command left running in the background. To keep a server running, call run_command again with background=true';

/** How long a foreground command may run when the call gives no timeout; the schema tells the model this number. */
const DEFAULT_TIMEOUT_SEC = 120;

/** The longest timeout a foreground command can have, in whole seconds. */
const MAX_TIMEOUT_SEC = Math.floor(MAX_TIMER_MS / 1000);

/** The seconds a foreground command may run, for the timeout_sec its call sent. 0 or less means the default. */
export function timeoutSeconds(asked: number | undefined): number {
  return Math.min(givenNumber(asked) ?? DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC);
}

/** A foreground command that ended, or was stopped. */
interface Ended {
  code: number | null;
  /** What ended it, when that was a signal. */
  signal: NodeJS.Signals | null;
  out: string;
  /** It printed so much that only the last part was kept. */
  isCut: boolean;
  stoppedFor: SandboxedRun['stoppedFor'];
  /** It left a process of its own running, which quail stopped. */
  leftover: boolean;
}

/** Runs a command and waits for its end. `problem`: why it couldn't start. `heard` gets all it has printed so far. */
function runToEnd(
  command: string,
  o: Omit<SandboxedOptions, 'env'>,
  heard?: (out: string) => void,
): Promise<Ended | { problem: string }> {
  return new Promise((resolve) => {
    const run = spawnSandboxed(command, { ...o, env: COMMAND_ENV });
    const { child, group } = run;
    let out = '';
    let isCut = false;
    const onData = (d: string) => {
      out += d;
      if (out.length > 2_000_000) {
        out = tailText(out, 1_000_000);
        isCut = true;
      }
      heard?.(out);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    if (group) foregroundGroups.add(group);
    child.on('error', (e) => {
      if (group) foregroundGroups.delete(group);
      resolve({ problem: e.message });
    });
    run.onEnded((code, signal) => {
      if (group) foregroundGroups.delete(group);
      // A process the script started with `&` partway through is still in the command's group: stop it, or it
      // outlives the command and quail, holding a port the next turn's server needs (#109). A real server belongs
      // in background=true, which runs as a job instead.
      const leftover = !run.stoppedFor && !!group?.stop();
      resolve({ code, signal, out, isCut, stoppedFor: run.stoppedFor, leftover });
    });
  });
}

// ── commands quail proposes ─────────────────────────────────────────────────

/** The longest command quail proposes. All of it is on the card, and of a longer one nobody reads every word. */
const LONGEST_PROPOSED = 4000;

/** The most seconds one may take: whoever said yes waits for what comes of it. */
export const MOST_PROPOSED_SEC = 1800;

/** A title has no longer command than this, since one that is cut there would read as another one. */
const TITLE_COMMAND = 80;

/**
 * The time limit on the card. It doesn't hold for a daemon, which no stop reaches (whenEnded in src/sandbox.ts), nor for
 * an app that macOS started.
 */
const limitSaid = (seconds: number): string =>
  `${waitSaid(seconds * 1000)}. A service or an app that it starts can go on after that.`;

/**
 * What sandboxProfile lets it do. On the card since in a chat the owner's yes takes a command out of the sandbox. The
 * sandbox now also blocks a command from having macOS open or control another app (`open`, `osascript`), which used to
 * run outside it; a service it leaves running is still sandboxed, and only outlives the time limit (see limitSaid).
 */
const SANDBOX_SAID = [
  'It can read most files and use the network.',
  'It can write only in this folder, temporary folders and package caches.',
  "It can't make macOS open or control another app for it: quail's sandbox blocks that too.",
].join(' ');

const scopeOf = (folder: string): string => `folder:${folder}`;

/** The folder a proposed command runs in, by the scope of its effect. Undefined for a scope that names none. */
export const proposedFolder = (scope: string): string | undefined =>
  scope.startsWith('folder:/') ? scope.slice('folder:'.length) : undefined;

/** A folder as the owner reads it: `~/Quail/boiler`. */
export const folderSaid = (folder: string): string => placeSaid(scopeOf(folder), homedir());

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Why quail doesn't run this command in `folder` for the owner, for the model or for them. Undefined when it may. */
function proposedProblem(command: string, folder: string): string | undefined {
  if (!canSandbox) return 'Quail runs commands for the user only in the macOS sandbox, and there is none here.';
  if (writtenOut(command) !== command)
    return `command holds characters that nobody can see (${unseenIn(command).join(', ')}). Write it without them.`;
  // After a backslash one makes the next line a command of its own, where the card seems to show a single command.
  if (/[\t ]$/m.test(command))
    return 'command has a space or a tab at the end of a line, which nobody can see. Write it without that.';
  const said = folderSaid(folder);
  if (hasHidden(folder)) return `The name of the folder ${said} holds characters that nobody can see. Rename it.`;
  if (!isFolder(folder)) return `The folder ${said} isn't there.`;
  if (realTarget(folder) !== folder) return `The folder ${said} leads to another one now.`;
  if (sandboxRootProblem(folder))
    return `Quail runs no command in ${said}: it could change almost anything there. It needs a folder for one project.`;
  return undefined;
}

/** What a call would run in the background, as the owner is asked about it. */
function proposedCommand(
  { command: given, timeout_sec, background }: { command: string; timeout_sec?: number; background?: boolean },
  cwd: string,
): EffectDraft | { problem: string } {
  const command = given.trim();
  if (isBlank(command)) return { problem: 'command is required: there is nothing to run.' };
  if (background)
    return {
      problem: "background=true can't be proposed: a command that quail runs for the user has to end. Leave it out.",
    };
  if (command.length > LONGEST_PROPOSED)
    return { problem: 'command is over 4,000 characters, more than anyone reads on a card. Shorten it.' };
  const folder = realTarget(cwd) ?? cwd;
  const problem = proposedProblem(command, folder);
  if (problem) return { problem };
  const seconds = Math.min(Math.ceil(timeoutSeconds(timeout_sec)), MOST_PROPOSED_SEC);
  const isWholeInTitle = command.length <= TITLE_COMMAND && !/[\t\n]/.test(command);
  return {
    ...{ kind: 'command.run', scope: scopeOf(folder), recipients: [], args: { command, timeout_sec: seconds } },
    shown: {
      title: isWholeInTitle ? `Run a command: ${command}` : `Run a command in ${folderSaid(folder)}`,
      rows: [
        { label: 'Folder', value: folderSaid(folder) },
        { label: 'Time limit', value: limitSaid(seconds) },
        { label: 'Sandbox', value: SANDBOX_SAID },
      ],
      body: command,
    },
  };
}

/** How a proposed command ended. What it printed is not kept: nobody would be shown it, and it can be a key. */
export interface ProposedEnd extends Pick<Ended, 'code' | 'signal' | 'stoppedFor' | 'leftover'> {
  /** The sandbox kept it from writing somewhere. */
  isBlocked: boolean;
}

/**
 * Runs a command the owner said yes to, always in the sandbox, and waits for its end. `problem`: why it was not begun.
 * What stood in the way of proposing it is asked again, since the card may have waited for a week.
 */
export async function runProposed(
  command: string,
  o: { folder: string; seconds: number; signal: AbortSignal },
): Promise<ProposedEnd | { problem: string }> {
  const { folder, seconds, signal } = o;
  const problem = proposedProblem(command, folder);
  if (problem) return { problem };
  const ended = await runToEnd(command, { cwd: folder, sandbox: true, signal, timeoutMs: seconds * 1000 });
  if ('problem' in ended) return { problem: `Quail couldn't start it: ${ended.problem}` };
  const { out, isCut, ...how } = ended;
  return { ...how, isBlocked: sandboxBlockIn(out, folder, false, command, isCut) !== undefined };
}

/** Ends a summarised test run's output; the session's line naming the saved file comes after the result. */
const SUMMARISED_NOTE = '[test output summarised: the full output is in the saved file named below]';

export const runCommandTool = defineTool({
  name: 'run_command',
  description:
    'Run a shell command in the working directory and return its output. Use for tests, builds, git, and installing deps. Set background=true for servers and watchers that keep running; then use the jobs tool to read their output.',
  schema: z.object({
    command: z.string().describe('The shell command'),
    timeout_sec: z.number().optional().describe('Timeout in seconds (default 120)'),
    background: z.boolean().optional().describe('Keep running in the background (dev servers, watchers)'),
  }),
  // A replay has no tool context (src/ui/transcript.ts), so fall back to judging the words alone.
  risk: (a, ctx) => (classifyCommand(a.command, ctx?.cwd).safe ? 'safe' : 'exec'),
  traits: traitsFor({ runsCommand: true }),
  alwaysAsk: (a, ctx) => {
    // What the background proposes runs later, always in the sandbox, and no file history brings back what it deletes.
    const isProposed = !!ctx.background;
    const sandboxed = (isProposed || !!ctx.config?.sandbox) && canSandbox;
    const deleteRecoverable = isProposed ? undefined : ctx.deleteRecoverable;
    return classifyCommand(a.command, ctx.cwd, { deleteRecoverable, sandboxed }).danger;
  },
  label: (a) => (a.background ? `${a.command} &` : a.command),
  effect: (a, ctx) => (ctx.background ? proposedCommand(a, ctx.cwd) : undefined),
  async run({ command, timeout_sec, background }, ctx) {
    const sandbox = canSandbox && (ctx.sandbox ?? false);
    // Not for `'reads'`: what such a command prints of a refusal can be the text of a file, and it has no write of its
    // own to be stopped from. A program that another command planted may have one, which nobody is to be asked to allow.
    const sandboxed = sandbox === true;
    // Fails closed: approvalFor already asks in such a folder, so this only catches a caller that skipped it.
    const rootProblem = sandboxed ? sandboxRootProblem(ctx.cwd) : undefined;
    if (rootProblem) return { output: rootProblem, isError: true, summary: 'not run: not a project folder' };
    if (background) {
      const job = startJob(command, ctx.cwd, sandbox, ctx.offline, ctx.envAtStart);
      job.hasRead = ctx.hasRead;
      job.holdsMoney = ctx.holdsMoney;
      // Give it a moment so the model sees startup errors or the "listening on" line.
      const until = Date.now() + 3000;
      while (
        Date.now() < until &&
        job.exitCode === undefined &&
        !/listening|ready|started|localhost:\d+|http:\/\//i.test(job.out)
      )
        await new Promise((r) => setTimeout(r, 100));
      const first = job.out.trim();
      job.readTo = job.out.length;
      // The start window ends early when the shell exits, so a job whose group still lives is running, not exited.
      const running = isRunning(job);
      const state = running ? 'running' : `exited with code ${job.exitCode}`;
      if (!running) {
        job.reported = true;
        job.envAtStart = undefined;
      }
      const leftOut = first && sandbox ? leftOutOf(command, first, ctx.cwd) : '';
      return {
        output: `Started background job #${job.id} (${state}).${first ? `\nOutput so far:\n${truncate(first, 4000)}` : ''}${leftOut}\nRead more with jobs action=output id=${job.id}; stop it with action=kill.`,
        isError: !running && job.exitCode !== 0,
        summary: `job #${job.id} · ${state}${sandboxed ? ' · sandboxed' : ''}`,
        display: first ? first.split('\n').slice(-6).join('\n') : undefined,
      };
    }
    const limit = timeoutSeconds(timeout_sec);
    const { progress } = ctx;
    let lastProgress = 0;
    // Show the latest output line while it runs (at most a few times a second).
    const showProgress = (out: string) => {
      const now = Date.now();
      if (!progress || now - lastProgress <= 200) return;
      const line = lastLine(out.slice(-2000));
      if (!line) return;
      lastProgress = now;
      progress(line.slice(0, 200));
    };
    // Passed for every sandboxed command, reads mode included; spawnSandboxed applies it only where there is a sandbox.
    const offline = ctx.offline;
    const gitRunsIn = gitStartFolder(command, ctx.cwd);
    const ended = await runToEnd(
      command,
      {
        cwd: ctx.cwd,
        sandbox,
        offline,
        gitFolder: gitRunsIn,
        signal: ctx.signal,
        timeoutMs: limit * 1000,
      },
      showProgress,
    );
    if ('problem' in ended) return { output: `Failed to start: ${ended.problem}`, isError: true };
    const { code, out, isCut, stoppedFor, leftover } = ended;
    const stopped = stoppedFor ? { timeout: `timed out after ${limit}s`, abort: 'interrupted' }[stoppedFor] : '';
    // No truncation here: the session caps every tool result and keeps the full output in a scratch file.
    const full = shownOutput(out) || '(no output)';
    // A long failing test run gives the model each failure's error and frame, not pages of stack traces; the
    // session saves the whole output and names the file. Only the command's own output is summarised: the notes
    // and hints below still read all of it and still reach the model.
    const summary = summarizeTestOutput(out);
    const body = summary ? `${summary}\n${SUMMARISED_NOTE}` : full;
    let notes = '';
    if (leftover) notes += `\n[note: ${LEFTOVER_NOTE}]`;
    if (timeout_sec !== undefined && timeout_sec > limit)
      notes += `\n[note: timeout_sec ${timeout_sec} is too long; the limit was ${limit} seconds]`;
    // Checked whatever the exit code: a pipe (`npm i -g x 2>&1 | tail`) hides a blocked command's failure.
    const offlineNote = sandboxed ? offline?.note : undefined;
    const blocked = sandboxed ? sandboxBlockIn(out, ctx.cwd, !!offlineNote, command, isCut) : undefined;
    if (blocked) notes += blockNote(blocked, offlineNote, code !== 0);
    if (sandbox) notes += leftOutOf(command, out, ctx.cwd, blocked);
    notes += hintsFor(out);
    // A partial clone that can't reach its promisor remote in reads mode: say how to get what it lacks.
    const isGitReading = sandbox === 'reads' && gitRunsIn !== undefined;
    const clone = isGitReading ? partialCloneHint(out, { planMode: !!ctx.planMode }) : undefined;
    if (clone) notes += `\n[hint: ${clone}]`;
    const server = stoppedFor === 'timeout' ? serverHint(out) : undefined;
    if (server) notes += `\n[hint: ${server}]`;
    // The command's own `&` kept the output pipe open, so the wait was for the timeout, not for the command.
    if (stoppedFor === 'timeout' && hasBackgroundAmpersand(command)) notes += `\n[hint: ${AMPERSAND_HINT}]`;
    const cd = code === 0 && !stopped ? cdHint(command) : undefined;
    if (cd) notes += `\n[hint: ${cd}]`;
    if (offlineNote && code !== 0) notes += offlineNote;
    const status = stopped ? `[${stopped}]` : `[exit ${code}]`;
    const lines = out.trim() ? out.trim().split('\n').length : 0;
    return {
      output: `${body}${notes}\n${status}`,
      ...(summary && { fullOutput: `${full}${notes}\n${status}` }),
      isError: !!stopped || code !== 0 || !!blocked,
      summary: `${stopped || `exit ${code}`} · ${countOf(lines, 'line')}${sandboxed ? ' · sandboxed' : ''}`,
      display: out.trim() ? out.trim().split('\n').slice(-8).join('\n') : undefined,
      sandboxBlocked: blocked,
      // Display only. A test summary wins, and a stopped command printed only part of what it would have.
      card: summary || stoppedFor ? undefined : outputCard(command, out, code !== 0 || !!blocked),
    };
  },
});
