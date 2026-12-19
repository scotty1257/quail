import { LIVE_TASKS } from '../bench/tasks';
import { APP_TASKS } from './app';
import { PYTHON_TASKS } from './python';
import { REAL_TASKS } from './real';
import type { Task } from './task';

/**
 * The diff-scored code suites (GitHub issue #5). The name carries the release that froze the task list: results are
 * only comparable over the same tasks, so a later change to the list gets a new suite name rather than quietly
 * moving everyone's baseline. `v06` is all 24 tasks: the 10 live tasks with their bodies unchanged (so their pass
 * rates still compare with earlier runs), 8 JS/TS tasks in one fixture app and 6 Python ones. `v06-small` is the
 * 14-task subset for a 4B model: the 10 live tasks plus the two easiest new tasks of each language. `v07-real` is
 * six harder tasks modelled on sessions where the local model failed, with 40 steps and 15 minutes each, since the
 * local models pass every v06 task and so v06 can't show whether a harness change helps.
 */
const byId = (ids: string[]) => [...APP_TASKS, ...PYTHON_TASKS].filter((t) => ids.includes(t.id));

export const SUITES: Record<string, Task[]> = {
  v06: [...LIVE_TASKS, ...APP_TASKS, ...PYTHON_TASKS],
  'v06-small': [...LIVE_TASKS, ...byId(['app-add-error', 'app-fix-pagination', 'py-fix-price', 'py-add-error'])],
  'v07-real': REAL_TASKS,
};

/** The suite names, for help and error messages. */
export const SUITE_NAMES = Object.keys(SUITES);
