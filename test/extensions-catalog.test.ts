import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { loadSkills } from '../src/custom/skills';
import { buildCatalog } from '../src/extensions/catalog';
import { effectiveMcpServers } from '../src/extensions/mcpservers';
import { setItemEnabled, setPluginEnabled, skillItemId } from '../src/extensions/state';
import type { McpServerConfig } from '../src/mcp/transport';
import { extensionsStatePath, skillsDir } from '../src/paths';
import { tildify } from '../src/util/format';
import { installPlugins, put } from './fake-plugins';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let home: string;
beforeEach(() => {
  home = temp('quail-catalog-home-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-catalog-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-catalog-data-'));
});
afterEach(() => vi.unstubAllEnvs());

const skill = (description: string) => `---\ndescription: ${description}\n---\nDo it.\n`;

function writeSkill(root: string, name: string, text: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), text);
}

const configWith = (servers: Record<string, McpServerConfig>): Config => ({ ...DEFAULTS, mcp: { servers } });

/** A setup with one of every kind of row. */
function fixture() {
  writeSkill(skillsDir(), 'mine', skill('My own'));
  writeSkill(skillsDir(), 'tdd', skill('Mine wins'));
  writeSkill(skillsDir(), 'off', skill('Turned off'));
  writeSkill(skillsDir(), 'broken', '---\nname: broken\n---\nNo description.');
  writeSkill(join(home, '.claude', 'skills'), 'claudes', skill('From Claude'));
  installPlugins({
    sp: {
      skills: { tdd: skill('Plugin tdd'), brain: skill('Plugin brain') },
      commands: { 'go.md': 'Go.' },
      agents: { 'rev.md': 'Review.', 'two.md': 'Two.' },
      mcp: {
        db: { command: 'node', args: ['db.js', '--token=SECRET-PLUGIN-ARG'], env: { TOKEN: 'SECRET-PLUGIN-ENV' } },
        mine: { command: 'node' },
        web: {
          type: 'http',
          url: 'https://x.test/SECRET-URL-PATH',
          headers: { Authorization: 'Bearer SECRET-PLUGIN-HEADER' },
        },
      },
    },
    idle: { skills: { nap: skill('Never loads') }, mcp: { s: { command: 'x' } } },
  });
  setPluginEnabled('sp@market', true);
  setItemEnabled(skillItemId('user', 'off'), false);
  setItemEnabled('mcp:sp-web', false);
  const config = configWith({
    remote: {
      url: 'https://user:SECRET-USERINFO@api.test/mcp?key=SECRET-QUERY',
      headers: { 'X-Key': 'SECRET-HEADER-VALUE' },
    },
    local: {
      command: '/usr/local/bin/srv',
      args: ['--port', '1', '--api-key=SECRET-ARG'],
      env: { API_KEY: 'SECRET-ENV-VALUE' },
      trust: true,
    },
    'sp-mine': { command: 'mine' },
  });
  const cwd = temp('quail-catalog-cwd-');
  writeSkill(join(cwd, '.quail', 'skills'), 'waiting', skill('Project skill'));
  return { config, cwd };
}

describe('buildCatalog', () => {
  it('marks active exactly the skills loadSkills loads', () => {
    const { config, cwd } = fixture();
    const catalog = buildCatalog(cwd, undefined, config);
    const active = catalog.skills.filter((s) => s.active).map((s) => [s.name, s.origin]);
    expect(active).toEqual(loadSkills(cwd).map((s) => [s.name, s.origin]));
    expect(active).toEqual([
      ['brain', 'plugin:sp@market'],
      ['claudes', 'claude'],
      ['mine', 'user'],
      ['tdd', 'user'],
    ]);
  });

  it('lists turned-off, shadowed, broken and waiting skills with why', () => {
    const { config, cwd } = fixture();
    const rows = buildCatalog(cwd, undefined, config).skills.filter((s) => !s.active);
    expect(rows).toEqual([
      expect.objectContaining({
        name: 'broken',
        enabled: true,
        note: expect.stringMatching(/^skipped: no description/),
      }),
      expect.objectContaining({
        name: 'off',
        origin: 'user',
        enabled: false,
        editable: true,
        file: expect.any(String),
      }),
      expect.objectContaining({
        name: 'tdd',
        origin: 'plugin:sp@market',
        source: 'plugin',
        enabled: true,
        editable: false,
        note: expect.stringMatching(/already loaded from .*skills$/),
      }),
      expect.objectContaining({ name: 'waiting', origin: 'project', note: expect.stringMatching(/\/trust/) }),
    ]);
    expect(rows.find((r) => r.name === 'off')?.note).toBeUndefined();
  });

  it('shows skill files with the home folder as ~', () => {
    const { config, cwd } = fixture();
    const claudes = buildCatalog(cwd, undefined, config).skills.find((s) => s.name === 'claudes');
    expect(claudes?.file).toBe('~/.claude/skills/claudes/SKILL.md');
  });

  it('lists only user and plugin skills without a project', () => {
    const { config } = fixture();
    expect(buildCatalog(undefined, undefined, config).skills.some((s) => s.origin === 'project')).toBe(false);
  });

  it('marks active exactly the enabled servers effectiveMcpServers would start, and lists the others with why', () => {
    const { config } = fixture();
    const catalog = buildCatalog(undefined, undefined, config);
    const enabled = effectiveMcpServers(config).filter((s) => s.cfg.enabled !== false);
    expect(catalog.servers.filter((s) => s.active).map((s) => [s.name, s.origin])).toEqual(
      enabled.map((s) => [s.name, s.origin]),
    );
    expect(catalog.servers.map((s) => [s.name, s.origin, s.enabled, s.active, s.editable])).toEqual([
      ['remote', 'config', true, true, true],
      ['local', 'config', true, true, true],
      ['sp-mine', 'config', true, true, true],
      ['sp-db', 'plugin:sp@market', true, true, false],
      ['sp-web', 'plugin:sp@market', false, false, false],
      ['sp-mine', 'plugin:sp@market', true, false, false],
    ]);
    expect(catalog.servers[5].note).toMatch(/config\.toml has a server named sp-mine/);
  });

  it('describes each server by transport, command or url, trust and keys', () => {
    const { config } = fixture();
    const [remote, local, , db, web] = buildCatalog(undefined, undefined, config).servers;
    expect(remote).toMatchObject({ transport: 'http', summary: 'https://api.test/…', headerKeys: ['X-Key'] });
    expect(local).toMatchObject({
      transport: 'stdio',
      summary: 'srv · 3 arguments',
      trust: true,
      envKeys: ['API_KEY'],
    });
    expect(db).toMatchObject({ trust: false, envKeys: ['TOKEN'] });
    expect(web).toMatchObject({ transport: 'http', summary: 'https://x.test/…', headerKeys: ['Authorization'] });
    expect(
      buildCatalog(undefined, undefined, configWith({ a: { url: 'http://localhost:9000/' } })).servers[0],
    ).toMatchObject({ summary: 'http://localhost:9000' });
  });

  it('never holds an env or header value, an argument, or a url path, query or user part', () => {
    const { config, cwd } = fixture();
    const text = JSON.stringify(buildCatalog(cwd, undefined, config));
    expect(text).not.toMatch(/SECRET/);
  });

  it('joins the running state of servers when given', () => {
    const { config } = fixture();
    const status = [
      { name: 'local', state: 'running' as const, tools: 3, resources: 0, prompts: 0, warnings: [] },
      { name: 'sp-db', state: 'failed' as const, error: 'boom', tools: 0, resources: 0, prompts: 0, warnings: [] },
    ];
    const servers = buildCatalog(undefined, status, config).servers;
    expect(servers.find((s) => s.name === 'local')).toMatchObject({ state: 'running', tools: 3 });
    expect(servers.find((s) => s.name === 'sp-db')).toMatchObject({ state: 'failed', error: 'boom', tools: 0 });
    expect(servers.find((s) => s.name === 'remote')?.state).toBeUndefined();
  });

  it('lists every plugin with what it brings, on or off', () => {
    const { config } = fixture();
    const { plugins } = buildCatalog(undefined, undefined, config);
    expect(plugins.map((p) => [p.id, p.enabled, p.counts])).toEqual([
      ['idle@market', false, { skills: 1, commands: 0, agents: 0, servers: 1 }],
      ['sp@market', true, { skills: 2, commands: 1, agents: 2, servers: 3 }],
    ]);
  });

  it('lists skipped plugins and says when extensions.json is broken', () => {
    put(join(home, '.claude', 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { 'gone@market': [{ scope: 'user', installPath: join(home, 'nowhere') }] },
    });
    put(extensionsStatePath(), '{not json');
    const catalog = buildCatalog(undefined, undefined, configWith({}));
    expect(catalog.skippedPlugins).toEqual([{ id: 'gone@market', reason: expect.any(String) }]);
    expect(catalog.broken).toBe(
      [
        `Quail can't use ${tildify(extensionsStatePath())}: it isn't valid JSON.`,
        'Fix or delete it, then open this page again.',
        'Until then every plugin is off, and the skills you turned off are on.',
      ].join(' '),
    );
  });
});
