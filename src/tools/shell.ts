import { z } from 'zod';
import {
  type CommandGroup,
  canSandbox,
  MAX_TIMER_MS,
  type Offline,
  sandboxBlocksWrite,
  sandboxRootProblem,
  spawnSandboxed,
} from '../sandbox';
import { countOf } from '../util/count';
import { lastLine, shownOutput, tailText } from '../util/text';
import { AMPERSAND_HINT, classifyCommand, foldersAddedUp, gitStartFolder, startFolder } from './classify';
import type { EnvValues } from './envvalues';
import { outputCard } from './outputshape';
import { defineTool, givenNumber, traitsFor, truncate } from './registry';
import { guardedUses, leftOutNote, type SandboxBlock, sandboxDenial, sandboxHint } from './sandboxdenial';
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
const sandboxBlockIn = (out: string, cwd: string, offline: boolean, command: string) =>
  sandboxDenial(out, (p) => sandboxBlocksWrite(cwd, p), {
    offline,
    programs: parseShellLine(command).commands.map((c) => c.argv[0] ?? ''),
    from: startFolder(command, cwd),
  });

/**
 * What the model is told of the private places that a sandboxed command went past (leftOutNote), unless the hint about
 * its block names them already.
 */
function leftOutOf(command: string, out: string, cwd: string, block?: SandboxBlock): string {
  if (block && guardedUses(block).some(({ act }) => act === 'open')) return '';
  return leftOutNote(out, startFolder(command, cwd), foldersAddedUp(command, cwd));
}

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
  const out: string[] = [];
  for (const j of listJobs(cwd)) {
    if (isRunning(j) || j.reported) continue;
    j.reported = true;
    out.push(
      `Background job #${j.id} (\`${j.command}\`) exited with code ${j.exitCode}. Use jobs output ${j.id} to see its output.`,
    );
  }
  return out;
}

/** "running" or "exited <code>", by the process group, so `/jobs` and the `jobs` tool agree. */
export const jobState = (j: Job) => (isRunning(j) ? 'running' : `exited ${j.exitCode}`);

const jobLine = (j: Job) => `#${j.id} ${jobState(j)} · ${Math.round((Date.now() - j.started) / 1000)}s · ${j.command}`;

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
        output: mine.length ? mine.map(jobLine).join('\n') : 'No background jobs.',
        summary: `${runningJobs(ctx.cwd).length} running`,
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
    const sandboxed = !!ctx.config?.sandbox && canSandbox;
    return classifyCommand(a.command, ctx.cwd, { deleteRecoverable: ctx.deleteRecoverable, sandboxed }).danger;
  },
  label: (a) => (a.background ? `${a.command} &` : a.command),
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
    const gitRunsIn = gitStartFolder(command, ctx.cwd);
    return new Promise((resolve) => {
      const run = spawnSandboxed(command, {
        cwd: ctx.cwd,
        sandbox,
        offline: ctx.offline,
        gitFolder: gitRunsIn,
        env: COMMAND_ENV,
        signal: ctx.signal,
        timeoutMs: limit * 1000,
      });
      const { child, group } = run;
      const stopLabel = { timeout: `timed out after ${limit}s`, abort: 'interrupted' };
      let out = '';
      let lastProgress = 0;
      const onData = (d: string) => {
        out += d;
        if (out.length > 2_000_000) out = tailText(out, 1_000_000);
        // Show the latest output line while it runs (at most a few times a second).
        const now = Date.now();
        if (ctx.progress && now - lastProgress > 200) {
          const line = lastLine(out.slice(-2000));
          if (line) {
            lastProgress = now;
            ctx.progress(line.slice(0, 200));
          }
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      if (group) foregroundGroups.add(group);
      child.on('error', (e) => {
        if (group) foregroundGroups.delete(group);
        resolve({ output: `Failed to start: ${e.message}`, isError: true });
      });
      run.onEnded((code) => {
        if (group) foregroundGroups.delete(group);
        // A process the script started with `&` partway through is still in the command's group: stop it, or it
        // outlives the command and quail, holding a port the next turn's server needs (#109). A real server belongs
        // in background=true, which runs as a job instead.
        const leftover = !run.stoppedFor && !!group?.stop();
        const stopped = run.stoppedFor ? stopLabel[run.stoppedFor] : '';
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
        const offlineNote = sandboxed ? ctx.offline?.note : undefined;
        const blocked = sandboxed ? sandboxBlockIn(out, ctx.cwd, !!offlineNote, command) : undefined;
        if (blocked) notes += blockNote(blocked, offlineNote, code !== 0);
        if (sandbox) notes += leftOutOf(command, out, ctx.cwd, blocked);
        notes += hintsFor(out);
        // Any other program can print a file that holds these words of git's.
        const isGitReading = sandbox === 'reads' && gitRunsIn !== undefined;
        const clone = isGitReading ? partialCloneHint(out, { planMode: !!ctx.planMode }) : undefined;
        if (clone) notes += `\n[hint: ${clone}]`;
        const server = run.stoppedFor === 'timeout' ? serverHint(out) : undefined;
        if (server) notes += `\n[hint: ${server}]`;
        // The command's own `&` kept the output pipe open, so the wait was for the timeout, not for the command.
        if (run.stoppedFor === 'timeout' && hasBackgroundAmpersand(command)) notes += `\n[hint: ${AMPERSAND_HINT}]`;
        const cd = code === 0 && !stopped ? cdHint(command) : undefined;
        if (cd) notes += `\n[hint: ${cd}]`;
        if (offlineNote && code !== 0) notes += offlineNote;
        const status = stopped ? `[${stopped}]` : `[exit ${code}]`;
        const lines = out.trim() ? out.trim().split('\n').length : 0;
        resolve({
          output: `${body}${notes}\n${status}`,
          ...(summary && { fullOutput: `${full}${notes}\n${status}` }),
          isError: !!stopped || code !== 0 || !!blocked,
          summary: `${stopped || `exit ${code}`} · ${countOf(lines, 'line')}${sandboxed ? ' · sandboxed' : ''}`,
          display: out.trim() ? out.trim().split('\n').slice(-8).join('\n') : undefined,
          sandboxBlocked: blocked,
          // Display only. A test summary wins, and a stopped command printed only part of what it would have.
          card: summary || run.stoppedFor ? undefined : outputCard(command, out, code !== 0 || !!blocked),
        });
      });
    });
  },
});
