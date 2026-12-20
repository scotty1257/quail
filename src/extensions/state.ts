import { z } from 'zod';
import { extensionsStatePath } from '../paths';
import { writePrivateFile } from '../privatefs';
import { readSmallFile } from '../util/smallfile';

/**
 * The on/off switches the Extensions page keeps outside config.toml: which Claude Code plugins are turned on (they are
 * off until the user turns them on) and which skills and plugin MCP servers are turned off. `broken` says why the file
 * couldn't be read; the lists are then empty and writes refuse, so a hand-edited file with a typo is never replaced.
 */
export interface ExtensionState {
  version: 1;
  plugins: string[];
  disabled: string[];
  broken?: string;
}

/** The file is a few lines of ids; anything near this is not one quail wrote. */
const MAX_BYTES = 64 * 1024;

const stateSchema = z.object({
  version: z.literal(1),
  plugins: z.array(z.string()),
  disabled: z.array(z.string()),
});

const defaults = (broken?: string): ExtensionState => ({
  version: 1,
  plugins: [],
  disabled: [],
  ...(broken ? { broken } : {}),
});

/** The saved switches; a missing file is the defaults, and a file that can't be read is the defaults with `broken`. */
export function readExtensionState(): ExtensionState {
  const file = readSmallFile(extensionsStatePath(), MAX_BYTES);
  if (!file) return defaults();
  if ('problem' in file) return defaults(file.problem);
  let json: unknown;
  try {
    json = JSON.parse(file.text);
  } catch {
    return defaults("it isn't valid JSON");
  }
  const parsed = stateSchema.safeParse(json);
  if (!parsed.success) return defaults('it should be {"version": 1, "plugins": [...], "disabled": [...]}');
  return { version: 1, plugins: tidy(parsed.data.plugins), disabled: tidy(parsed.data.disabled) };
}

/** Turns a Claude Code plugin (`<name>@<marketplace>`) on or off for new conversations. */
export function setPluginEnabled(id: string, on: boolean): void {
  update((s) => ({ ...s, plugins: toggle(s.plugins, id, on) }));
}

/** Turns a skill (`skill:<origin>/<name>`) or plugin MCP server (`mcp:<server>`) on or off for new conversations. */
export function setItemEnabled(id: string, on: boolean): void {
  update((s) => ({ ...s, disabled: toggle(s.disabled, id, !on) }));
}

/** The id a disabled skill is saved under. */
export const skillItemId = (origin: string, name: string) => `skill:${origin}/${name}`;

/** The id a disabled plugin MCP server is saved under: the name quail runs it as. */
export const mcpItemId = (server: string) => `mcp:${server}`;

/** Reads, changes and atomically rewrites the file; throws a sentence naming the file when it is broken. */
function update(change: (s: ExtensionState) => ExtensionState): void {
  const state = readExtensionState();
  if (state.broken) {
    throw new Error(`Couldn't read ${extensionsStatePath()}: ${state.broken}. Fix or delete it, then try again.`);
  }
  const next = change(state);
  const out = { version: 1, plugins: tidy(next.plugins), disabled: tidy(next.disabled) };
  writePrivateFile(extensionsStatePath(), `${JSON.stringify(out, null, 2)}\n`);
}

/** `list` with `id` added when `present`, removed otherwise. */
const toggle = (list: string[], id: string, present: boolean) =>
  present ? [...list, id] : list.filter((x) => x !== id);

/** Sorted, without duplicates, so the file diffs cleanly. */
const tidy = (list: string[]) => [...new Set(list)].sort();
