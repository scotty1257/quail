import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Launchd } from '../src/schedule/launchd';
import { tempDir } from './helpers';

/** What a fake launchd has been asked, and what it has. */
export interface FakeLaunchd extends Launchd {
  /** Every call that changes something, as `verb target`. */
  calls: string[];
  /** The labels it has loaded. */
  loaded: Set<string>;
  /** Verbs it refuses, with what it says. */
  refuses: Record<string, string>;
}

/** launchd with a folder of its own: it loads, starts and forgets agents as launchctl's words tell it. */
export function fakeLaunchd(folder = join(tempDir('agents'), 'Library', 'LaunchAgents')): FakeLaunchd {
  const d: FakeLaunchd = {
    ...{ folder, domain: 'gui/501', calls: [], loaded: new Set(), refuses: {} },
    launchctl([verb, ...rest]) {
      const target = rest.at(-1) ?? '';
      const label =
        target
          .split('/')
          .at(-1)
          ?.replace(/\.plist$/, '') ?? '';
      if (verb !== 'print') d.calls.push(`${verb} ${target}`);
      const refused = d.refuses[verb];
      if (refused) return { code: 5, problem: refused };
      if (verb === 'bootstrap') {
        if (!existsSync(target)) return { code: 5, problem: 'no such file' };
        d.loaded.add(label);
      } else if (!d.loaded.has(label)) return { code: 113, problem: `Could not find service "${label}"` };
      if (verb === 'bootout') d.loaded.delete(label);
      return { code: 0 };
    },
  };
  return d;
}
