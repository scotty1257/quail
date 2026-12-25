import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { TestProject } from 'vitest/node';
import { changedPaths, realQuailDirs, snapshotTrees } from './home-guard';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The developer's real quail folders, so test/isolation.test.ts can check no test file resolves into them. */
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

/**
 * Fails the run when any test wrote to the developer's real ~/.config/quail or ~/.local/share/quail: snapshot them
 * before the tests start, compare after they finish. test/setup.ts points every test file somewhere else, so a
 * change here means a code path still reads a real location (a path computed at import time, a hardcoded ~).
 */
export default function setup(project: TestProject) {
  const dirs = realQuailDirs();
  project.provide('realQuailDirs', dirs);
  const before = snapshotTrees(dirs);
  const removeTemp = ownTempFolder();
  return () => {
    removeTemp();
    const changes = changedPaths(before, snapshotTrees(dirs));
    if (!changes.length) return;
    throw new Error(
      [
        `The tests wrote to your real quail folders (${changes.length} change${changes.length === 1 ? '' : 's'}):`,
        ...changes.slice(0, 50).map((c) => `  ${c}`),
        ...(changes.length > 50 ? [`  … and ${changes.length - 50} more`] : []),
        'Find the code path that reads the location at import time or from the real HOME, and make it use src/paths.ts.',
        'If quail itself was running while the tests ran, its own writes show up here too: close it and run again.',
      ].join('\n'),
    );
  };
}
