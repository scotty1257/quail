import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverPlugins, enabledPlugins, mapClaudeTools, translatePluginMcp } from '../src/extensions/plugins';
import { setPluginEnabled } from '../src/extensions/state';
import { claudePluginsDir } from '../src/paths';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let home: string;
beforeEach(() => {
  home = temp('quail-plugins-home-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-plugins-config-'));
});
afterEach(() => vi.unstubAllEnvs());

/** Writes `text` (or JSON for an object) at `path`, creating its folders. */
function put(path: string, content: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

/** A plugin folder under the cache with a manifest; returns its path. */
function makePlugin(name: string, manifest: Record<string, unknown> = { name }): string {
  const root = join(claudePluginsDir(), 'cache', 'market', name, '1.0.0');
  put(join(root, '.claude-plugin', 'plugin.json'), manifest);
  return root;
}

function install(entries: Record<string, unknown[]>): void {
  put(join(claudePluginsDir(), 'installed_plugins.json'), { version: 2, plugins: entries });
}

const entry = (installPath: string, scope = 'user') => ({ scope, installPath, version: '1.0.0', extra: 1 });

describe('claudePluginsDir', () => {
  it('is read when called, under HOME', () => {
    expect(claudePluginsDir()).toBe(join(home, '.claude', 'plugins'));
  });
});

describe('discoverPlugins', () => {
  it('finds nothing when Claude Code has no plugins', () => {
    expect(discoverPlugins()).toEqual({ plugins: [], skipped: [] });
  });

  it('reads a full plugin: manifest, folders and MCP servers', () => {
    const root = makePlugin('sp', {
      name: 'sp',
      description: 'Super powers',
      version: '2.0.0',
      author: { name: 'Ada' },
      unknown: true,
    });
    put(join(root, 'skills', 'tdd', 'SKILL.md'), '---\ndescription: d\n---\n');
    put(join(root, 'commands', 'go.md'), 'go');
    put(join(root, 'agents', 'a.md'), 'a');
    put(join(root, '.mcp.json'), { db: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/x'] } });
    install({ 'sp@market': [entry(root)] });

    const scan = discoverPlugins();
    expect(scan.skipped).toEqual([]);
    expect(scan.plugins).toEqual([
      {
        id: 'sp@market',
        name: 'sp',
        description: 'Super powers',
        version: '2.0.0',
        author: 'Ada',
        root,
        skillsDir: join(root, 'skills'),
        commandsDir: join(root, 'commands'),
        agentsDir: join(root, 'agents'),
        mcp: { 'sp-db': { command: 'node', args: [`${root}/bin/x`] } },
        problems: [],
      },
    ]);
  });

  it('leaves out folders that are missing, and falls back to the id for the name', () => {
    const root = makePlugin('bare', {});
    install({ 'bare@market': [entry(root)] });
    const [p] = discoverPlugins().plugins;
    expect(p.name).toBe('bare');
    expect(p.version).toBe('1.0.0');
    expect(p.skillsDir).toBeUndefined();
    expect(p.commandsDir).toBeUndefined();
    expect(p.agentsDir).toBeUndefined();
    expect(p.mcp).toEqual({});
  });

  it('uses the user-scope entry when there are several', () => {
    const project = makePlugin('one');
    const user = join(claudePluginsDir(), 'cache', 'market', 'one', '2.0.0');
    put(join(user, '.claude-plugin', 'plugin.json'), { name: 'one' });
    install({ 'one@market': [entry(project, 'project'), entry(user, 'user')] });
    expect(discoverPlugins().plugins[0].root).toBe(user);
  });

  it('notes that hooks are ignored', () => {
    const root = makePlugin('hooky');
    put(join(root, 'hooks', 'hooks.json'), {});
    install({ 'hooky@market': [entry(root)] });
    expect(discoverPlugins().plugins[0].problems).toContain('hooks are not supported in quail; they are ignored');
  });

  it('skips a plugin whose install path is outside the plugins folder', () => {
    const outside = temp('quail-plugins-outside-');
    put(join(outside, '.claude-plugin', 'plugin.json'), { name: 'evil' });
    install({ 'evil@market': [entry(outside)] });
    const scan = discoverPlugins();
    expect(scan.plugins).toEqual([]);
    expect(scan.skipped).toEqual([{ id: 'evil@market', reason: expect.stringMatching(/outside/) }]);
  });

  it('skips a plugin whose install path is a symlink pointing outside', () => {
    const outside = temp('quail-plugins-outside-');
    put(join(outside, '.claude-plugin', 'plugin.json'), { name: 'evil' });
    const link = join(claudePluginsDir(), 'cache', 'evil');
    mkdirSync(join(link, '..'), { recursive: true });
    symlinkSync(outside, link);
    install({ 'evil@market': [entry(link)] });
    const scan = discoverPlugins();
    expect(scan.plugins).toEqual([]);
    expect(scan.skipped[0].reason).toMatch(/outside/);
  });

  it('does not follow a skills folder that is a symlink out of the plugin', () => {
    const root = makePlugin('sneaky');
    const outside = temp('quail-plugins-outside-');
    symlinkSync(outside, join(root, 'skills'));
    install({ 'sneaky@market': [entry(root)] });
    expect(discoverPlugins().plugins[0].skillsDir).toBeUndefined();
  });

  it('skips a plugin with no plugin.json', () => {
    const root = join(claudePluginsDir(), 'cache', 'market', 'nomani', '1.0.0');
    mkdirSync(root, { recursive: true });
    install({ 'nomani@market': [entry(root)] });
    const scan = discoverPlugins();
    expect(scan.plugins).toEqual([]);
    expect(scan.skipped[0]).toEqual({ id: 'nomani@market', reason: expect.stringMatching(/plugin\.json/) });
  });

  it('skips one malformed entry and keeps the rest', () => {
    const root = makePlugin('good');
    install({ 'bad@market': [{ scope: 'user' }], 'good@market': [entry(root)] });
    const scan = discoverPlugins();
    expect(scan.plugins.map((p) => p.id)).toEqual(['good@market']);
    expect(scan.skipped.map((s) => s.id)).toEqual(['bad@market']);
  });

  it('reads a corrupt installed_plugins.json as no plugins, without throwing', () => {
    put(join(claudePluginsDir(), 'installed_plugins.json'), '{ not json');
    expect(discoverPlugins().plugins).toEqual([]);
  });

  it('reads an installed_plugins.json of the wrong shape as no plugins', () => {
    put(join(claudePluginsDir(), 'installed_plugins.json'), { version: 2, plugins: [1, 2] });
    expect(discoverPlugins().plugins).toEqual([]);
  });
});

describe('plugin MCP servers', () => {
  it('reads servers declared inline in plugin.json and merges them with .mcp.json', () => {
    const root = makePlugin('cd', { name: 'cd', mcpServers: { devtools: { command: 'npx', args: ['x'] } } });
    put(join(root, '.mcp.json'), { db: { command: 'node' }, devtools: { command: 'other' } });
    install({ 'cd@market': [entry(root)] });
    const [p] = discoverPlugins().plugins;
    expect(p.mcp).toEqual({ 'cd-db': { command: 'node' }, 'cd-devtools': { command: 'other' } });
    expect(p.problems).toEqual([expect.stringMatching(/cd-devtools is declared twice/)]);
  });

  it('reads plugin.json mcpServers given as a path inside the plugin', () => {
    const root = makePlugin('cd', { name: 'cd', mcpServers: './config/servers.json' });
    put(join(root, 'config', 'servers.json'), { mcpServers: { s: { command: 'node' } } });
    install({ 'cd@market': [entry(root)] });
    expect(discoverPlugins().plugins[0].mcp).toEqual({ 'cd-s': { command: 'node' } });
  });

  it('refuses a plugin.json mcpServers path that leads out of the plugin', () => {
    const outside = temp('quail-plugins-outside-');
    put(join(outside, 'servers.json'), { s: { command: 'node' } });
    const root = makePlugin('cd', {
      name: 'cd',
      mcpServers: `../../../../../../../../../../..${outside}/servers.json`,
    });
    install({ 'cd@market': [entry(root)] });
    const [p] = discoverPlugins().plugins;
    expect(p.mcp).toEqual({});
    expect(p.problems).toEqual([expect.stringMatching(/outside the plugin/)]);
  });

  it('notes a plugin.json mcpServers that is neither an object nor a path', () => {
    const root = makePlugin('cd', { name: 'cd', mcpServers: 3 });
    install({ 'cd@market': [entry(root)] });
    expect(discoverPlugins().plugins[0].problems).toEqual([expect.stringMatching(/mcpServers/)]);
  });

  it('gives a server name two plugins share to the one earlier by id', () => {
    const a = makePlugin('a', { name: 'a' });
    put(join(a, '.mcp.json'), { 'b-c': { command: 'one' } });
    const ab = makePlugin('a-b', { name: 'a-b' });
    put(join(ab, '.mcp.json'), { c: { command: 'two' }, d: { command: 'three' } });
    install({ 'a-b@market': [entry(ab)], 'a@market': [entry(a)] });
    const [first, second] = discoverPlugins().plugins;
    expect(first.id).toBe('a-b@market');
    expect(first.mcp).toEqual({ 'a-b-c': { command: 'two' }, 'a-b-d': { command: 'three' } });
    expect(second.mcp).toEqual({});
    expect(second.problems).toEqual([expect.stringMatching(/a-b-c: plugin a-b@market already uses that name/)]);
  });
});

describe('enabledPlugins', () => {
  it('is only the plugins turned on in quail, sorted by id', () => {
    const a = makePlugin('a');
    const b = makePlugin('b');
    const c = makePlugin('c');
    install({ 'c@market': [entry(c)], 'a@market': [entry(a)], 'b@market': [entry(b)] });
    expect(enabledPlugins()).toEqual([]);
    setPluginEnabled('c@market', true);
    setPluginEnabled('a@market', true);
    expect(enabledPlugins().map((p) => p.id)).toEqual(['a@market', 'c@market']);
    expect(enabledPlugins({ version: 1, plugins: ['b@market'], disabled: [] }).map((p) => p.id)).toEqual(['b@market']);
  });
});

describe('translatePluginMcp', () => {
  const root = '/plugins/sp';

  it('reads the flat form and the wrapped form alike', () => {
    const server = { command: 'node', args: ['x'], env: { A: '1' } };
    const want = { servers: { 'sp-db': { command: 'node', args: ['x'], env: { A: '1' } } }, problems: [] };
    expect(translatePluginMcp('sp', root, { db: server })).toEqual(want);
    expect(translatePluginMcp('sp', root, { mcpServers: { db: server } })).toEqual(want);
  });

  it('turns an http server and its ${VAR} headers into quail references', () => {
    const raw = { api: { type: 'http', url: 'https://x.test/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } } };
    expect(translatePluginMcp('sp', root, raw)).toEqual({
      servers: { 'sp-api': { url: 'https://x.test/mcp', headers: { Authorization: 'Bearer $TOKEN' } } },
      problems: [],
    });
  });

  it('treats an sse server as a url', () => {
    expect(translatePluginMcp('sp', root, { s: { type: 'sse', url: 'https://x.test/sse' } }).servers).toEqual({
      'sp-s': { url: 'https://x.test/sse' },
    });
  });

  it('replaces ${CLAUDE_PLUGIN_ROOT} with the plugin folder', () => {
    const raw = { x: { command: '${CLAUDE_PLUGIN_ROOT}/bin/x', env: { DIR: '${CLAUDE_PLUGIN_ROOT}' } } };
    expect(translatePluginMcp('sp', root, raw).servers['sp-x']).toEqual({
      command: '/plugins/sp/bin/x',
      env: { DIR: '/plugins/sp' },
    });
  });

  it.each([
    ['a default', '${X:-y}'],
    ['a lower-case name', '${token}'],
    ['a name run into more text', '${A}B'],
    ['an unclosed reference', '${A'],
  ])('drops a server that uses %s, with a problem', (_, value) => {
    const out = translatePluginMcp('sp', root, { bad: { command: 'node', env: { V: value } }, ok: { command: 'ok' } });
    expect(Object.keys(out.servers)).toEqual(['sp-ok']);
    expect(out.problems).toHaveLength(1);
    expect(out.problems[0]).toMatch(/bad/);
    // The reason goes to read-only browsers too, so it never quotes the value, which may be a secret.
    if (value !== '${A') expect(out.problems[0]).not.toContain(value);
  });

  it.each([
    ['an env value', { command: 'node', env: { H: '$HOME/x' } }],
    ['a header', { type: 'http', url: 'https://x.test', headers: { Authorization: '$GITHUB_TOKEN' } }],
    ['an argument', { command: 'node', args: ['--token=$TOKEN'] }],
  ])('drops a server with a bare $NAME in %s, which quail would expand', (_, def) => {
    const out = translatePluginMcp('sp', root, { bad: def });
    expect(out.servers).toEqual({});
    expect(out.problems).toEqual([expect.stringMatching(/bad: .*\$ before a name/)]);
  });

  it.each([
    ['an argument', { command: 'node', args: ['--token=${TOKEN}'] }, /command line/],
    ['the command', { command: '${BIN}' }, /command line/],
    ['a url', { url: 'https://x.test/${PATH_PART}' }, /url/],
  ])('drops a server with ${VAR} in %s, which quail never expands', (_, def, where) => {
    const out = translatePluginMcp('sp', root, { bad: def });
    expect(out.servers).toEqual({});
    expect(out.problems[0]).toMatch(/can't pass/);
    expect(out.problems[0]).toMatch(where);
    expect(out.problems[0]).not.toMatch(/TOKEN|BIN|PATH_PART/);
  });

  it('allows ${CLAUDE_PLUGIN_ROOT} in a url', () => {
    expect(translatePluginMcp('sp', root, { u: { url: 'file://${CLAUDE_PLUGIN_ROOT}/x' } }).servers).toEqual({
      'sp-u': { url: 'file:///plugins/sp/x' },
    });
  });

  it('drops servers it cannot read, with a problem each', () => {
    const out = translatePluginMcp('sp', root, {
      a: 'nope',
      b: { type: 'ws', url: 'wss://x' },
      c: { args: ['x'] },
      d: { type: 'http' },
    });
    expect(out.servers).toEqual({});
    expect(out.problems).toHaveLength(4);
  });

  it('sanitizes and shortens server names, and never sets trust', () => {
    const out = translatePluginMcp('my plugin.v2', root, {
      'a very long server name indeed': { command: 'x', trust: true },
    });
    const [name] = Object.keys(out.servers);
    expect(name).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(name.startsWith('my-plugin-v2-a-very')).toBe(true);
    expect(out.servers[name].trust).toBeUndefined();
  });

  it('reads a non-object as no servers, with a problem', () => {
    expect(translatePluginMcp('sp', root, [1])).toEqual({ servers: {}, problems: [expect.any(String)] });
  });
});

describe('mapClaudeTools', () => {
  it('maps Claude tool names to quail tools and drops the rest', () => {
    expect(
      mapClaudeTools(['Read', 'Grep', 'Glob', 'LS', 'Bash', 'Edit', 'MultiEdit', 'Write', 'WebFetch', 'WebSearch']),
    ).toEqual(['read_file', 'grep', 'list_dir', 'run_command', 'edit_file', 'write_file', 'fetch_url', 'web_search']);
    expect(mapClaudeTools(['Task', 'TodoWrite', ' Read ', 'Bash(git:*)'])).toEqual(['read_file']);
    expect(mapClaudeTools([])).toEqual([]);
  });
});
