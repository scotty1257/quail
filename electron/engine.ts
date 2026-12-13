import { homedir } from 'node:os';
import { type Config, loadConfig } from '../src/config';
import { closeDb } from '../src/store/db';
import { speak, speakable } from '../src/voice';
import { messagePortFrames, type ParentChannel, startEngine } from './engine-core';
import { asMainToEngine } from './messages';

/**
 * The engine's entry point: the file the desktop app's main process forks as a utility process. It only wires
 * Electron to electron/engine-core.ts, which holds the logic and the tests. What it writes to stderr is what the app
 * shows when the engine stops, so a failure to start says why there and exits 1.
 */

/** How long shutdown may take before the engine exits anyway, as the stdio helper allows. */
const SHUTDOWN_GUARD_MS = 5_000;

function main(): void {
  const config = startupConfig();
  const parent = parentChannel();
  startEngine({
    config,
    roots: [homedir()],
    speak: (md) => {
      speak(speakable(md), { voice: config.voice.name, rate: config.voice.rate });
    },
    closeDb,
    parent: {
      post: (msg) => {
        parent.post(msg);
        // On the next turn of the event loop, not in this call, so the parent port has taken `closed` first.
        if (msg.type === 'closed') setImmediate(() => process.exit(0));
      },
      onMessage: (fn) =>
        parent.onMessage((msg, port) => {
          // Ref'd on purpose, as the helper's guard is: it must fire even while a conversation's save hangs. A second
          // shutdown adds a later timer, which never matters: the first one exits.
          if (msg.type === 'shutdown') setTimeout(() => process.exit(0), SHUTDOWN_GUARD_MS);
          fn(msg, port);
        }),
    },
  });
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
