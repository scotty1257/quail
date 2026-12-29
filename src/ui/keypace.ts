import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { KeyPace } from '../interaction/heldkey';

const run = promisify(execFile);

/** The unit of both settings: `KeyRepeat = 2` is 30 ms. */
const UNIT_MS = 15;

/** The slowest that System Settings offers for either. Above it the repeat is off, or set by hand to who knows what. */
const SLOWEST = 120;

/**
 * How a Mac repeats a key when nobody has moved the two sliders: the settings hold neither, and the keyboard driver
 * uses its own. Read from it on macOS 27 (`hidutil property --get HIDInitialKeyRepeat`, and HIDKeyRepeat): 500 ms and
 * 83.3 ms.
 */
const UNSET: KeyPace = { first: 500, every: 84 };

/** All of the user's global settings, in one read: a setting that isn't there can then be told from a failed read. */
async function globalSettings(): Promise<string> {
  const { stdout } = await run('/usr/bin/defaults', ['read', '-g'], { timeout: 5000 });
  return stdout;
}

/** One of the settings in ms: `unset` when it isn't there, undefined when it says nothing that can be relied on. */
function setting(settings: string, name: string, unset: number): number | undefined {
  const value = settings.match(new RegExp(`^ {4}${name} = "?([^";]*)"?;$`, 'm'))?.[1];
  if (value === undefined) return unset;
  const units = /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.POSITIVE_INFINITY;
  return units <= SLOWEST ? units * UNIT_MS : undefined;
}

/**
 * How this Mac's keyboard repeats a key held down, for telling a repeat from a new press in a terminal, which doesn't
 * say. Undefined when it can't be known: on another system, over SSH (the keyboard is on another machine), or when the
 * settings can't be read.
 */
export async function readKeyPace(
  o: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; read?: () => Promise<string> } = {},
): Promise<KeyPace | undefined> {
  const { platform = process.platform, env = process.env, read = globalSettings } = o;
  if (platform !== 'darwin' || env.SSH_CONNECTION) return undefined;
  const settings = await read().catch(() => '');
  if (!settings.trimStart().startsWith('{')) return undefined;
  const first = setting(settings, 'InitialKeyRepeat', UNSET.first);
  const every = setting(settings, 'KeyRepeat', UNSET.every);
  return first === undefined || every === undefined ? undefined : { first, every };
}
