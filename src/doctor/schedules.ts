import { existsSync } from 'node:fs';
import { dbPath } from '../paths';
import { agentLoaded, type Launchd, macLaunchd } from '../schedule/launchd';
import { noSchedulesHere } from '../schedule/manage';
import { agentProblem, lastRun, lastRunText, lostSchedules } from '../schedule/state';
import { listSchedules, type Schedule } from '../store/schedules';
import { type Surface, surface } from '../util/surface';
import type { Check } from './check';

const NAME = 'schedules';

/**
 * The schedules that won't run (the agent's file is gone, macOS has not loaded it, its program has moved) or whose
 * last run failed, and those macOS starts that the database has lost, a line for each; one line when all are well.
 * Nothing when there are none, or where none can run.
 * It only asks launchd what it has.
 */
export function schedulesCheck(
  at: Surface = surface(),
  { platform = process.platform, launchd = macLaunchd() }: { platform?: NodeJS.Platform; launchd?: Launchd } = {},
): Check[] {
  if (at === 'web' || noSchedulesHere(platform)) return [];
  const schedules = saved();
  if (!schedules) return [];
  const command = at === 'terminal' ? 'quail schedule' : '/schedule';
  const wrong = [
    ...schedules.map((s) => scheduleProblem(s, launchd, command)).filter((c) => c !== undefined),
    ...lostSchedules(launchd, schedules).map((id) => lostProblem(id, command)),
  ];
  if (!schedules.length) return wrong;
  return wrong.length ? wrong : [{ name: NAME, status: 'ok', detail: `${schedules.length}, all known to macOS` }];
}

/** The schedules, or undefined when the database can't be read: dataDirCheck is about that. */
function saved(): Schedule[] | undefined {
  if (!existsSync(dbPath())) return []; // it holds none, and asking would make one
  try {
    return listSchedules();
  } catch {
    return undefined;
  }
}

const lostProblem = (id: number, command: string): Check => ({
  ...{ name: NAME, status: 'warn', detail: `${id}: it is not in quail's database any more, so it can't run` },
  fix: `Remove it with \`${command} rm ${id}\`, then add it again`,
});

function scheduleProblem(s: Schedule, launchd: Launchd, command: string): Check | undefined {
  const warn = (problem: string, fix: string): Check => ({
    ...{ name: NAME, status: 'warn', detail: `${s.id} (${s.timing}): ${problem}`, fix },
  });
  const anew = (remove: 'Remove' | 'remove') => `${remove} it with \`${command} rm ${s.id}\`, then add it again`;
  const broken = agentProblem(launchd, s.id);
  if (broken) return warn(broken, anew('Remove'));
  if (!agentLoaded(launchd, s.id))
    return warn(
      'macOS has not loaded it, so it will not run',
      `See that it is allowed in System Settings ▸ General ▸ Login Items & Extensions, or ${anew('remove')}`,
    );
  const run = lastRun(s);
  if (run !== 'failed' && run !== 'stopped') return undefined;
  const again = `\`${command} run ${s.id}\` tries it again`;
  return warn(lastRunText(s), run === 'failed' ? `Once that is put right, ${again}` : again);
}
