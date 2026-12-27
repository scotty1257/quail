import { existsSync } from 'node:fs';
import { listSchedules, type Schedule } from '../store/schedules';
import { plainLine } from '../util/text';
import { isRunning, logPath } from './files';
import { agentNumbers, type Launchd, readAgent } from './launchd';
import { logIn, programIn } from './plist';
import { nextRun, parseTiming } from './when';

/** How a schedule stands: what the list and `quail doctor` say of it. */

/** How the last run went. One that has a start and no end, with nothing running, was cut off before it could say. */
export type LastRun = 'never' | 'running' | 'stopped' | 'failed' | 'answered';

export function lastRun(s: Schedule): LastRun {
  if (s.started === null) return 'never';
  if (s.ended === null) return isRunning(s.id) ? 'running' : 'stopped';
  return s.failure === null ? 'answered' : 'failed';
}

/** Why a schedule won't run, by its file; undefined when nothing is wrong with it. Asks launchd nothing. */
export function agentProblem(d: Launchd, id: number): string | undefined {
  const file = readAgent(d, id);
  if (file === undefined) return 'its file is gone from ~/Library/LaunchAgents, so macOS will not run it';
  const [node, script] = programIn(file);
  const moved = [node, script].find((path) => !path || !existsSync(path));
  return moved === undefined ? undefined : `the program it runs is not there any more (${moved || 'none named'})`;
}

/** Whether a number's file is this data folder's: another one's schedule can have the same number, and its log there. */
export function isOurs(d: Launchd, id: number): boolean {
  const file = readAgent(d, id);
  return file !== undefined && logIn(file) === logPath(id);
}

/** The numbers macOS still starts that no schedule in `known` has: the database was replaced, or set aside as damaged. */
export const lostSchedules = (d: Launchd, known: readonly Schedule[]): number[] =>
  agentNumbers(d)
    .filter((id) => !known.some((s) => s.id === id) && isOurs(d, id))
    .sort((a, b) => a - b);

/** One schedule as the lists show it. */
export interface ScheduleRow {
  id: number;
  timing: string;
  /** On one line. */
  prompt: string;
  /** "next Mon 28 Dec, 08:00", or why it won't run. */
  next: string;
  /** "answered Fri 25 Dec, 08:00". */
  last: string;
  /** The conversation the last run saved. */
  session?: string;
  /** Something is wrong with it: it won't run, or its last run failed. */
  wrong: boolean;
  running?: true;
  /** When the last run started, for a page that waits for the next one to. */
  started?: number;
}

/** "Mon 28 Dec, 08:00", as the owner's language writes it. */
export const shownTime = (at: Date | number): string =>
  new Date(at).toLocaleString(undefined, {
    ...{ weekday: 'short', day: 'numeric', month: 'short' },
    ...{ hour: 'numeric', minute: '2-digit' },
  });

export function lastRunText(s: Schedule): string {
  const run = lastRun(s);
  if (run === 'never') return 'not run yet';
  const at = shownTime(s.started ?? 0);
  if (run === 'running') return `running since ${at}`;
  if (run === 'stopped') return `stopped before it finished, ${at}`;
  return run === 'answered' ? `answered ${at}` : `failed ${at}: ${s.failure}`;
}

/** When a schedule runs next, unless `problem` keeps it from running. */
function nextText(s: Schedule, problem: string | undefined, now: Date): string {
  const timing = parseTiming(s.timing);
  if (problem) return problem;
  return timing ? `next ${shownTime(nextRun(timing, now))}` : 'quail cannot read when it runs';
}

/** Every schedule, for a list. */
export const scheduleRows = (d: Launchd, now = new Date()): ScheduleRow[] =>
  listSchedules().map((s) => {
    const problem = agentProblem(d, s.id);
    const run = lastRun(s);
    return {
      ...{ id: s.id, timing: s.timing, prompt: plainLine(s.prompt) },
      next: nextText(s, problem, now),
      last: lastRunText(s),
      ...(s.session ? { session: s.session } : {}),
      wrong: !!problem || ['failed', 'stopped'].includes(run),
      ...(run === 'running' ? { running: true } : {}),
      ...(s.started === null ? {} : { started: s.started }),
    };
  });
