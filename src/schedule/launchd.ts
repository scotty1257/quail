import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { notOwnersHome } from '../util/ownhome';
import { writeFileAtomically } from './files';

/**
 * launchd, macOS's own keeper of programs that start at set times: each schedule is one of its agents, so nothing of
 * quail's has to stay running, and one missed while the Mac slept is made up for when it wakes.
 */

const LABEL = 'fly.quail.schedule.';

/** The name launchd knows a schedule by. */
export const agentLabel = (id: number) => `${LABEL}${id}`;

/** What `launchctl` answered: nothing when it did as told, else what it said. */
type Answer = { problem?: string; code: number | null };

/** The parts of the Mac a schedule touches, which a test replaces. */
export interface Launchd {
  /** Where agents are kept (`~/Library/LaunchAgents`). */
  folder: string;
  /** Runs launchctl with these arguments. */
  launchctl: (args: string[]) => Answer;
  /** The part of launchd that starts things for the person logged in to the Mac's desktop. */
  domain: string;
}

/** QUAIL_LAUNCHCTL_BIN is for tests, which must never change the Mac they run on (test/setup.ts). */
const launchctlBin = () => process.env.QUAIL_LAUNCHCTL_BIN || '/bin/launchctl';

/** How long launchctl may take. */
const LAUNCHCTL_TIMEOUT_MS = 30_000;

/**
 * How long it may take to end an agent. It waits for a run that is going on to save, and all of the engine waits with
 * it, every conversation in the app. Nobody needs that answer (removeAgent), so it is not waited for.
 */
const BOOTOUT_TIMEOUT_MS = 3000;

const timeoutOf = ([verb]: string[]) => (verb === 'bootout' ? BOOTOUT_TIMEOUT_MS : LAUNCHCTL_TIMEOUT_MS);

/** Not asked with another HOME: agents would be loaded from there now, and be gone at the next login. */
function runLaunchctl(args: string[]): Answer {
  const problem = process.env.QUAIL_LAUNCHCTL_BIN ? undefined : notOwnersHome();
  if (problem) return { code: null, problem };
  const r = spawnSync(launchctlBin(), args, { encoding: 'utf8', timeout: timeoutOf(args) });
  if (r.status === 0) return { code: 0 };
  const said = r.error?.message ?? [r.stderr, r.stdout].find((s) => s?.trim())?.trim();
  return { code: r.status, problem: said?.split('\n')[0] || `launchctl ended with ${r.status ?? r.signal}` };
}

/** This Mac's launchd. */
export const macLaunchd = (): Launchd => ({
  folder: join(homedir(), 'Library', 'LaunchAgents'),
  launchctl: runLaunchctl,
  domain: `gui/${process.getuid?.() ?? 0}`,
});

/** The file a schedule's agent is kept in. */
export const agentPath = (d: Launchd, id: number) => join(d.folder, `${agentLabel(id)}.plist`);

/** The text of a schedule's file, or undefined when it is gone or can't be read. */
export function readAgent(d: Launchd, id: number): string | undefined {
  try {
    return readFileSync(agentPath(d, id), 'utf8');
  } catch {
    return undefined;
  }
}

/** The numbers of the schedules that have a file in the folder: also those of another data folder's. */
export function agentNumbers(d: Launchd): number[] {
  if (!existsSync(d.folder)) return [];
  const numbers = readdirSync(d.folder).map((name) => /^fly\.quail\.schedule\.(\d+)\.plist$/.exec(name)?.[1]);
  return numbers.map(Number).filter(Number.isSafeInteger);
}

/** Writes a schedule's file and has launchd read it. Throws, with nothing of it left, when launchd won't. */
export function installAgent(d: Launchd, id: number, plist: string): void {
  const path = agentPath(d, id);
  try {
    writeFileAtomically(path, plist);
    const { problem } = d.launchctl(['bootstrap', d.domain, path]);
    if (problem) throw new Error(`macOS would not take the schedule (${problem}).`);
  } catch (e) {
    try {
      removeAgent(d, id);
    } catch {} // why it was not taken matters more
    throw e;
  }
}

/**
 * Takes a schedule's agent away: the file first, since launchd would read it again at the next login, then the agent,
 * which ends a run that is going on. Either may be gone already. Ending the agent a run belongs to ends that run, so
 * nothing after this is sure to happen there.
 *
 * The run may still be ending when this returns, or go on when launchctl was given up on before launchd heard of it.
 * With its file gone nothing starts the agent after the next login. With its row gone, which goes before this, the run
 * tells nobody how it went, and takes the agent away itself when it is done (fireSchedule).
 */
export function removeAgent(d: Launchd, id: number): void {
  rmSync(agentPath(d, id), { force: true });
  d.launchctl(['bootout', `${d.domain}/${agentLabel(id)}`]);
}

/** Has launchd start a schedule now, as it would at its time. Returns why it can't. */
export const startAgent = (d: Launchd, id: number): string | undefined =>
  d.launchctl(['kickstart', `${d.domain}/${agentLabel(id)}`]).problem;

/** Whether launchd has a schedule's agent. Only asks. */
export const agentLoaded = (d: Launchd, id: number): boolean =>
  d.launchctl(['print', `${d.domain}/${agentLabel(id)}`]).code === 0;
