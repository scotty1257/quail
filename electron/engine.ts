import { homedir } from 'node:os';
import { type Config, loadConfig } from '../src/config';
import { closeMoneyDb } from '../src/money/db';
import { closeDb, getDb } from '../src/store/db';
import { messagePortFrames, type ParentChannel, runEngineProcess } from './engine-core';
import { asMainToEngine } from './messages';

/**
 * The engine's entry point: the file the desktop app's main process forks as a utility process. It only wires
 * Electron to electron/engine-core.ts, which holds the logic and the tests. What it writes to stderr is what the app
 * shows when the engine stops, so a failure to start says why there and exits 1.
 */

function main(): void {
  const config = startupConfig();
  openStore();
  runEngineProcess(
    {
      config,
      roots: [homedir()],
      closeDb: closeDatabases,
      parent: parentChannel(),
    },
    {
      exit: (code) => process.exit(code),
      onTerminate: (fn) => {
        process.on('SIGTERM', fn);
        process.on('SIGINT', fn);
      },
    },
  );
}

/** The config as the CLI loads it: a config.toml that can't be read, or a missing profile, stops the engine. */
function startupConfig(): Config {
  let config: Config;
  try {
    config = loadConfig();
  } catch (e) {
    return stop(e instanceof Error ? e.message : String(e));
  }
  for (const issue of config.configIssues ?? []) process.stderr.write(`quail: config ${issue.path} ${issue.message}\n`);
  if (config.profileError) return stop(config.profileError);
  return config;
}

/**
 * Opens the database before a window asks for anything: right after an update this can wait for another quail
 * (LockedDatabase), and the engine answers nobody while it does. When it can't be had the engine starts all the same,
 * and each request that needs it says so.
 */
function openStore(): void {
  try {
    getDb();
  } catch (e) {
    process.stderr.write(`quail: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

/** One that can't be closed doesn't keep the other open. */
function closeDatabases(): void {
  try {
    closeMoneyDb();
  } finally {
    closeDb();
  }
}

function stop(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/**
 * process.parentPort as the engine's ParentChannel. A message the engine doesn't know is dropped, and a port that
 * isn't the one a `connect` carries is closed, so a window waiting on it learns at once instead of hanging.
 */
function parentChannel(): ParentChannel {
  const parentPort = process.parentPort;
  return {
    post: (msg) => parentPort.postMessage(msg),
    onMessage: (fn) => {
      parentPort.on('message', (e) => {
        const msg = asMainToEngine(e.data);
        const served = msg?.type === 'connect' && e.ports.length === 1 ? e.ports[0] : undefined;
        for (const p of e.ports) if (p !== served) p.close();
        if (msg) fn(msg, served ? messagePortFrames(served) : undefined);
      });
    },
  };
}

main();
