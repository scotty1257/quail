import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudePluginsDir } from '../src/paths';

/**
 * A fabricated `~/.claude/plugins` tree under the test's HOME, for tests of what enabled Claude Code plugins bring.
 * Stub HOME (and QUAIL_CONFIG_DIR) before calling these: every path is read when called.
 */

/** Writes `content` (JSON for anything but a string) at `path`, creating its folders. */
export function put(path: string, content: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

/** What a fake plugin holds: file name to text, per folder, and its .mcp.json. */
export interface FakePlugin {
  skills?: Record<string, string>;
  commands?: Record<string, string>;
  agents?: Record<string, string>;
  mcp?: unknown;
}

/** A plugin folder under the cache with a manifest and the given contents; returns its path. */
export function makePlugin(name: string, contents: FakePlugin = {}, manifest: Record<string, unknown> = { name }) {
  const root = join(claudePluginsDir(), 'cache', 'market', name, '1.0.0');
  put(join(root, '.claude-plugin', 'plugin.json'), manifest);
  for (const [skill, text] of Object.entries(contents.skills ?? {})) put(join(root, 'skills', skill, 'SKILL.md'), text);
  for (const [file, text] of Object.entries(contents.commands ?? {})) put(join(root, 'commands', file), text);
  for (const [file, text] of Object.entries(contents.agents ?? {})) put(join(root, 'agents', file), text);
  if (contents.mcp !== undefined) put(join(root, '.mcp.json'), contents.mcp);
  return root;
}

/** One installed_plugins.json entry. */
export const entry = (installPath: string, scope = 'user') => ({ scope, installPath, version: '1.0.0' });

/** Writes installed_plugins.json listing `entries` by plugin id. */
export function install(entries: Record<string, unknown[]>): void {
  put(join(claudePluginsDir(), 'installed_plugins.json'), { version: 2, plugins: entries });
}

/** Makes and installs plugins `<name>@market`, each with its contents; returns their roots by name. */
export function installPlugins(plugins: Record<string, FakePlugin>): Record<string, string> {
  const roots = Object.fromEntries(Object.entries(plugins).map(([name, c]) => [name, makePlugin(name, c)]));
  install(Object.fromEntries(Object.entries(roots).map(([name, root]) => [`${name}@market`, [entry(root)]])));
  return roots;
}
