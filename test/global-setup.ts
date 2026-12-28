import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type { TestProject } from 'vitest/node';
// @ts-expect-error: a plain .mjs script with no type declarations.
import { stateFolders } from '../scripts/run-tests.mjs';
// @ts-expect-error: the same.
import { buildLauncher } from '../scripts/sense-build.mjs';
import { changedPaths, realQuailDirs, snapshotTrees, type TreeSnapshot } from './home-guard';

declare module 'vitest' {
  export interface ProvidedContext {
    /**
     * The developer's real quail folders, those of its state too, so test/isolation.test.ts can check that no test file
     * resolves into them, or can write there in a run `npm test` started.
     */
    realQuailDirs: string[];
  }
}

/**
 * Gives the run a temp folder of its own, which every test's own folders then land in, and returns what removes it.
 * A run makes a few thousand folders and nothing removed them: with 200,000 of them in the Mac's temp folder, making
 * one took 40 ms and tests timed out. What can't be removed is left: that is no reason to fail a run.
 *
 * The folder is in /tmp, not in the Mac's own temp folder: quail clears scratch files unasked in /tmp and right in the
 * Mac's folder, but not in a folder below that one, so the tests of that rule would fail there.
 * It is named by its real path, because /tmp is a link to /private/tmp on a Mac: quail resolves the paths it writes,
 * so a test that compares one with its own folder would see two names for one place.
 */
export function ownTempFolder(env: NodeJS.ProcessEnv = process.env): () => void {
  const before = env.TMPDIR;
  const own = realpathSync(mkdtempSync(join(insideTmp(before) ?? '/tmp', 'quail-run-')));
  env.TMPDIR = own;
  return () => {
    if (before === undefined) delete env.TMPDIR;
    else env.TMPDIR = before;
    try {
      rmSync(own, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
  };
}

/** `folder` when it exists and is in /tmp, where whoever started the run may have made a place for it. */
function insideTmp(folder: string | undefined): string | undefined {
  try {
    return folder && realpathSync(folder).startsWith(realpathSync('/tmp') + sep) ? folder : undefined;
  } catch {
    return undefined;
  }
}

/** What lies right in quail's folders and changes while one is open: the database, and the file that names it. */
const OPEN_QUAIL_WRITES = /^(?:quail\.db|assistant-[0-9a-f]{8}\.json)/;

/**
 * A snapshot of quail's folders (`roots`) without what a quail that is open writes there by itself: its database, the
 * file beside the settings that says which database it is, and what is in the `state` folders. A folder that holds one
 * of these keeps no time or size, since they change with it. Anything a test makes or removes there still shows by name.
 */
export function withoutKeeperFiles(tree: TreeSnapshot, roots: string[], state: string[]): TreeSnapshot {
  const out: TreeSnapshot = new Map();
  for (const [path, was] of tree) {
    if (state.some((folder) => path === folder || path.startsWith(folder + sep))) continue;
    if (roots.includes(dirname(path)) && OPEN_QUAIL_WRITES.test(basename(path))) continue;
    const holdsThem = roots.includes(path) || state.some((folder) => dirname(folder) === path);
    out.set(path, holdsThem ? 'folder' : was);
  }
  return out;
}

/**
 * Fails the run when any test wrote to the developer's real ~/.config/quail or ~/.local/share/quail: snapshot them
 * before the tests start, compare after they finish. test/setup.ts points every test file somewhere else, so a
 * change here means a code path still reads a real location (a path computed at import time, a hardcoded ~).
 *
 * A run that `npm test` started on a Mac needs none of this: its sandbox refuses such a write (scripts/run-tests.mjs),
 * and what changes there meanwhile is the work of a quail that is open.
 */
export default function setup(project: TestProject) {
  const dirs = realQuailDirs();
  const state: string[] = stateFolders();
  // Without it no MCP server starts, and a checkout that was never built has none.
  buildLauncher();
  project.provide('realQuailDirs', [...dirs, ...state]);
  const removeTemp = ownTempFolder();
  if (process.env.QUAIL_TESTS_GUARDED) return removeTemp;
  const look = () => withoutKeeperFiles(snapshotTrees(dirs), dirs, state);
  const before = look();
  return () => {
    removeTemp();
    const changes = changedPaths(before, look());
    if (!changes.length) return;
    throw new Error(
      [
        `The tests wrote to your real quail folders (${changes.length} change${changes.length === 1 ? '' : 's'}):`,
        ...changes.slice(0, 50).map((c) => `  ${c}`),
        ...(changes.length > 50 ? [`  … and ${changes.length - 50} more`] : []),
        'Find the code path that reads the location at import time or from the real HOME, and make it use src/paths.ts.',
        'If quail itself was running while the tests ran, its own writes show up here too: close it and run again, or',
        'on a Mac use `npm test`, where a sandbox keeps the tests out of them and quail can stay open.',
      ].join('\n'),
    );
  };
}
