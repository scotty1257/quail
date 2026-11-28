import type { TestProject } from 'vitest/node';
import { changedPaths, realQuailDirs, snapshotTrees } from './home-guard';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The developer's real quail folders, so test/isolation.test.ts can check no test file resolves into them. */
    realQuailDirs: string[];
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
  return () => {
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
