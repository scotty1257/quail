#!/usr/bin/env node
// Builds the native programs that quail starts beside itself. For now that is one: the launcher that starts a program
// without quail's permissions (native/quail-disclaim.c), every MCP server among them.
//
//   node scripts/sense-build.mjs      what scripts/build.mjs also does
//
// The Mac's own compiler does it; the Command Line Tools have it, and Xcode isn't needed. Other systems need none of it.

import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));

/** Where the launcher is built. src/sandbox.ts looks for it beside its bundle, and here when it runs from its sources. */
const LAUNCHER = join(repo, 'dist', 'quail-disclaim');

/** What the launcher is built from. */
const LAUNCHER_SOURCE = join(repo, 'native', 'quail-disclaim.c');

/** When a file was last changed, or undefined when it isn't there. */
const changedAt = (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs;

/** Whether `built` is there and no older than its source, so that there is nothing to do. */
function isCurrent(built, source) {
  const at = changedAt(built);
  return at !== undefined && at >= changedAt(source);
}

/**
 * Builds the launcher as `to` when it isn't there or its source is newer, and returns whether it did. It is built under
 * another name and then renamed: macOS ends a program whose file is written over while it runs, and two builds at once
 * (two test runs) would write into one file.
 */
export function buildLauncher(to = LAUNCHER) {
  if (process.platform !== 'darwin' || isCurrent(to, LAUNCHER_SOURCE)) return false;
  mkdirSync(dirname(to), { recursive: true });
  const unfinished = `${to}.${process.pid}`;
  try {
    // For macOS 14 and up, as the app's other native code (scripts/desktop-build.mjs).
    const args = ['-O2', '-Wall', '-Wextra', '-mmacosx-version-min=14.0', '-o', unfinished, LAUNCHER_SOURCE];
    execFileSync('cc', args, { stdio: 'inherit' });
    renameSync(unfinished, to);
  } finally {
    rmSync(unfinished, { force: true });
  }
  return true;
}

// Both by their real path, as in scripts/run-tests.mjs: started through a link it would otherwise do nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) buildLauncher();
