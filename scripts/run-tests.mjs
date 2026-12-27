#!/usr/bin/env node
// Runs the vitest suite where no test can write to your real quail folders. `npm test` and the last step of
// `npm run check` start it.
//
//   npm test                            the whole suite
//   npm test -- test/paths.test.ts      one file; whatever follows `--` goes to `vitest run`
//
// On a Mac vitest runs inside sandbox-exec, which refuses every write to those folders. A test that tries fails there
// and then with its own stack, and quail, its app and its assistant can stay open meanwhile. Where that sandbox can't
// be had (Linux, or a run that is itself in quail's sandbox) test/global-setup.ts compares the folders before and after
// instead, as it does for vitest started by hand.

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { constants, homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = realPath(fileURLToPath(import.meta.url));
const repo = dirname(dirname(script));
const SANDBOX = '/usr/bin/sandbox-exec';
const ELECTRON = 'electron/dist/Electron.app/Contents/MacOS/Electron';

/**
 * Where `path` is in node_modules: that of this checkout, or else of a folder above it, where npm and Node look too. So
 * a worktree inside the main checkout can do without its own. Undefined when it is in none.
 */
function inNodeModules(path, folder = repo) {
  const found = join(folder, 'node_modules', path);
  if (existsSync(found)) return found;
  const above = dirname(folder);
  return above === folder ? undefined : inNodeModules(path, above);
}

/** Where one of quail's folders is: the usual place under home, and wherever this shell's variables put it. */
const places = (env, home, own, xdg, usual) => [
  ...new Set([join(home, usual, 'quail'), env[own] || join(env[xdg] || join(home, usual), 'quail')]),
];

/** Where the assistant's lock is kept: what `stateDir()` in src/paths.ts says, before test/setup.ts changes it. */
export const stateFolders = (env = process.env, home = homedir()) =>
  places(env, home, 'QUAIL_STATE_DIR', 'XDG_STATE_HOME', '.local/state');

/**
 * The folders no test may write to: `realQuailDirs()` of test/home-guard.ts, and the state folders. They are worked out
 * here once more because plain Node can't load that file; test/isolation.test.ts compares the two.
 */
export function guardedFolders(env = process.env, home = homedir()) {
  const config = places(env, home, 'QUAIL_CONFIG_DIR', 'XDG_CONFIG_HOME', '.config');
  const data = places(env, home, 'QUAIL_DATA_DIR', 'XDG_DATA_HOME', '.local/share');
  return [...new Set([...config, ...data, ...stateFolders(env, home)])];
}

/**
 * `path` from the root and without a link in it: the sandbox compares nothing else, and says nothing of a rule that can
 * never match. For what isn't there yet, that of the folder above it.
 */
function realPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    const above = dirname(path);
    return above === path ? path : join(realPath(above), basename(path));
  }
}

/** The rule of a sandbox profile for each path, by its name and by its real one. */
const rulesFor = (rule, paths) =>
  [...new Set(paths.flatMap((path) => [path, realPath(path)]))]
    .map((path) => `(${rule} ${JSON.stringify(path)})`)
    .join('\n  ');

/**
 * The sandbox profile of a test run: everything is allowed but writing to `folders`. The programs at the end are let
 * out of it. macOS refuses to start `ps` and `top` in any sandbox, and quail's own sandbox inside a different one, and
 * Chromium starts its own. What a test starts through them is kept away by the temp HOME of test/setup.ts alone.
 */
export function guardProfile(folders, electron = inNodeModules(ELECTRON)) {
  const letOut = [SANDBOX, '/bin/ps', '/usr/bin/top', ...(electron ? [electron] : [])];
  return `(version 1)
(allow default)
(deny file-write*
  ${rulesFor('subpath', folders)})
(allow process-exec* (with no-sandbox)
  ${rulesFor('literal', letOut)})`;
}

/** Why no program can be started with this profile here, or undefined when one can. */
export function guardProblem(profile) {
  if (process.platform !== 'darwin') return 'only macOS has sandbox-exec';
  const tried = spawnSync(SANDBOX, ['-p', profile, '/usr/bin/true'], { encoding: 'utf8' });
  if (tried.status === 0) return undefined;
  return tried.stderr?.trim() || tried.error?.message || 'sandbox-exec failed';
}

/**
 * The command that runs `vitest` with `args`, in the sandbox when there is a `profile`. QUAIL_TESTS_GUARDED tells the
 * tests which it is, so one that this shell happens to have is never passed on to a run without a sandbox.
 */
export function testRun(vitest, args, profile, env = process.env) {
  const { QUAIL_TESTS_GUARDED: _, ...rest } = env;
  if (!profile) return { command: vitest, args: ['run', ...args], env: rest };
  const guarded = ['-p', profile, vitest, 'run', ...args];
  return { command: SANDBOX, args: guarded, env: { ...rest, QUAIL_TESTS_GUARDED: '1' } };
}

/** Says why there was no run and what to do, and returns the exit code for it. */
function notStarted(why) {
  console.error(`The tests didn't start: ${why}. Run npm ci in the main checkout.`);
  console.error('A worktree also needs a link to it: ln -s <main checkout>/node_modules node_modules');
  return 1;
}

/**
 * Runs the command of `testRun` to its end and returns its exit code. A signal that would stop this script (npm passes
 * on its own, and so does whoever runs the check in the background) stops the command instead of leaving it behind.
 */
export async function exitCodeOf({ command, args, env }) {
  let child;
  const passOn = (signal) => child.kill(signal);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  // Before the start: one that came right after it would end this script and leave the command running.
  for (const signal of signals) process.on(signal, passOn);
  try {
    child = spawn(command, args, { cwd: repo, env, stdio: 'inherit' });
    const [code, signal] = await once(child, 'exit');
    return code ?? 128 + constants.signals[signal];
  } catch (error) {
    return notStarted(error.message);
  } finally {
    for (const signal of signals) process.off(signal, passOn);
  }
}

/** Runs the tests with the arguments of this script, and returns the exit code. */
async function main() {
  // Looked for here, because sandbox-exec starts without it and then says only that it can't find a path.
  const vitest = inNodeModules('.bin/vitest');
  if (!vitest) return notStarted("vitest isn't in node_modules");
  const profile = guardProfile(guardedFolders());
  const problem = guardProblem(profile);
  if (problem && process.platform === 'darwin') {
    console.log(`The tests run without a sandbox of their own here (${problem}).`);
    console.log('If a quail that is open writes to its folders meanwhile, the run fails at its end.');
  }
  return exitCodeOf(testRun(vitest, process.argv.slice(2), problem ? undefined : profile));
}

// Both by their real path: started through a link, or with its name in the wrong case, the script would otherwise do
// nothing, and the run would look green.
if (process.argv[1] && realPath(process.argv[1]) === script) process.exitCode = await main();
