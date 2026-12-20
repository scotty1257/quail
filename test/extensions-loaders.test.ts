import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMcpServers } from '../src/cli/mcp';
import { type Config, DEFAULTS } from '../src/config';
import { loadAgents } from '../src/custom/agents';
import { expandCommand, loadCommands } from '../src/custom/commands';
import { loadSkills, scanSkills } from '../src/custom/skills';
import { effectiveMcpServers, mergeMcpServers } from '../src/extensions/mcpservers';
import { setItemEnabled, setPluginEnabled, skillItemId } from '../src/extensions/state';
import { mcpClients, stopMcp } from '../src/mcp';
import type { McpServerConfig } from '../src/mcp/transport';
import { commandsDir, skillsDir } from '../src/paths';
import { trustProject } from '../src/settings';
import { installPlugins } from './fake-plugins';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let home: string;
beforeEach(() => {
  home = temp('quail-ext-home-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-ext-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-ext-data-'));
});
afterEach(() => vi.unstubAllEnvs());

const skill = (description: string, body = 'Do it.') => `---\ndescription: ${description}\n---\n${body}\n`;

function writeSkill(root: string, name: string, description: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), skill(description));
}

const configWith = (servers: Record<string, McpServerConfig>): Config => ({ ...DEFAULTS, mcp: { servers } });

const fakeMcpScript = join(__dirname, 'fixtures', 'fake-mcp.mjs');

describe('skills from plugins and the on/off switches', () => {
  it('loads origins for each user folder and an enabled plugin, sorted after the user folders', () => {
    writeSkill(skillsDir(), 'mine', 'quail skill');
    writeSkill(join(home, '.claude', 'skills'), 'claudes', 'claude skill');
    writeSkill(join(home, '.agents', 'skills'), 'agents', 'agents skill');
    installPlugins({ sp: { skills: { tdd: skill('plugin skill') } } });
    setPluginEnabled('sp@market', true);
    const byName = Object.fromEntries(loadSkills(temp('quail-ext-cwd-')).map((s) => [s.name, [s.origin, s.source]]));
    expect(byName).toEqual({
      mine: ['user', 'user'],
      claudes: ['claude', 'user'],
      agents: ['agents', 'user'],
      tdd: ['plugin:sp@market', 'plugin'],
    });
  });

  it('brings nothing from a plugin that is installed but not turned on', () => {
    installPlugins({
      sp: {
        skills: { tdd: skill('plugin skill') },
        commands: { 'go.md': 'Go.' },
        agents: { 'rev.md': 'Review.' },
        mcp: { db: { command: 'node' } },
      },
    });
    const cwd = temp('quail-ext-cwd-');
    expect(loadSkills(cwd)).toEqual([]);
    expect(loadCommands(cwd)).toEqual([]);
    expect(loadAgents(cwd).map((a) => a.source)).toEqual(['builtin', 'builtin']);
    expect(effectiveMcpServers(configWith({}))).toEqual([]);
  });

  it('lets a user skill win a clash with a plugin skill, and lists the plugin one as shadowed', () => {
    writeSkill(skillsDir(), 'tdd', 'mine');
    installPlugins({ sp: { skills: { tdd: skill('plugin skill') } } });
    setPluginEnabled('sp@market', true);
    const scan = scanSkills(temp('quail-ext-cwd-'));
    expect(scan.skills.map((s) => [s.name, s.origin])).toEqual([['tdd', 'user']]);
    expect(scan.shadowed).toEqual([
      { skill: expect.objectContaining({ origin: 'plugin:sp@market' }), reason: expect.stringMatching(/already/) },
    ]);
  });

  it('drops a disabled skill before clashes, so the next folder’s skill of that name loads', () => {
    writeSkill(skillsDir(), 'tdd', 'mine');
    writeSkill(join(home, '.claude', 'skills'), 'tdd', 'claude one');
    installPlugins({ sp: { skills: { tdd: skill('plugin skill') } } });
    setPluginEnabled('sp@market', true);
    setItemEnabled(skillItemId('user', 'tdd'), false);
    const cwd = temp('quail-ext-cwd-');
    expect(loadSkills(cwd).map((s) => [s.name, s.origin, s.description])).toEqual([['tdd', 'claude', 'claude one']]);
    setItemEnabled(skillItemId('claude', 'tdd'), false);
    const scan = scanSkills(cwd);
    expect(scan.skills.map((s) => s.origin)).toEqual(['plugin:sp@market']);
    expect(scan.disabled.map((s) => s.origin)).toEqual(['user', 'claude']);
    // Turned off is not broken: doctor's skipped list stays empty.
    expect(scan.skipped).toEqual([]);
  });

  it('still keeps project skills waiting for /trust, and a trusted one replaces a plugin skill', () => {
    installPlugins({ sp: { skills: { tdd: skill('plugin skill') } } });
    setPluginEnabled('sp@market', true);
    const cwd = temp('quail-ext-cwd-');
    writeSkill(join(cwd, '.quail', 'skills'), 'tdd', 'project one');
    const before = scanSkills(cwd);
    expect(before.waiting).toEqual([join(cwd, '.quail', 'skills', 'tdd', 'SKILL.md')]);
    expect(before.skills.map((s) => s.origin)).toEqual(['plugin:sp@market']);
    trustProject(cwd);
    const after = scanSkills(cwd);
    expect(after.skills.map((s) => [s.origin, s.source])).toEqual([['project', 'project']]);
    expect(after.shadowed).toEqual([
      { skill: expect.objectContaining({ origin: 'plugin:sp@market' }), reason: expect.stringMatching(/project/) },
    ]);
  });

  it('lets a disabled project skill give way to the user skill of that name', () => {
    writeSkill(skillsDir(), 'tdd', 'mine');
    const cwd = temp('quail-ext-cwd-');
    writeSkill(join(cwd, '.quail', 'skills'), 'tdd', 'project one');
    trustProject(cwd);
    setItemEnabled(skillItemId('project', 'tdd'), false);
    expect(loadSkills(cwd).map((s) => s.origin)).toEqual(['user']);
  });
});

describe('commands from plugins', () => {
  it('names them /<plugin>:<file>, after user commands and before the project', () => {
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'mine.md'), 'Mine.');
    installPlugins({ 'Super Powers': { commands: { 'Brain Storm.md': '---\ndescription: Think\n---\nThink hard.' } } });
    setPluginEnabled('Super Powers@market', true);
    const cmds = loadCommands(temp('quail-ext-cwd-'));
    expect(cmds.map((c) => [c.name, c.source, c.description])).toEqual([
      ['/mine', 'user', 'Mine.'],
      ['/super-powers:brain-storm', 'plugin', 'Think'],
    ]);
  });

  it('runs a plugin command’s shell parts like a user command’s, without /trust', async () => {
    installPlugins({ sp: { commands: { 'say.md': 'Out: !`echo plugin-ran`' } } });
    setPluginEnabled('sp@market', true);
    const cwd = temp('quail-ext-cwd-');
    const [cmd] = loadCommands(cwd);
    const out = await expandCommand(cmd, '', cwd);
    expect(out.notice).toBeUndefined();
    expect(out.text).toContain('plugin-ran');
  });
});

describe('agents from plugins', () => {
  it('names them <plugin>:<file>, maps Claude tool names and ignores the model', () => {
    installPlugins({
      sp: {
        agents: {
          'reviewer.md':
            '---\ndescription: Reviews\ntools: Read, Grep, Bash(git:*), Glob, Nope\nmodel: opus\n---\nReview.',
          'plain.md': '---\ndescription: Plain\ntools: Nope\n---\nPlain.',
        },
      },
    });
    setPluginEnabled('sp@market', true);
    const agents = loadAgents(temp('quail-ext-cwd-'));
    const reviewer = agents.find((a) => a.name === 'sp:reviewer');
    expect(reviewer).toMatchObject({ source: 'plugin', tools: ['read_file', 'grep', 'list_dir'], prompt: 'Review.' });
    expect(reviewer?.model).toBeUndefined();
    const plain = agents.find((a) => a.name === 'sp:plain');
    expect(plain?.tools).toEqual(agents.find((a) => a.name === 'explore')?.tools);
  });
});

describe('effectiveMcpServers', () => {
  it('merges config servers with enabled plugins’ servers, never trusting a plugin one', () => {
    installPlugins({ sp: { mcp: { db: { command: 'node', args: ['x'] } } } });
    setPluginEnabled('sp@market', true);
    const servers = effectiveMcpServers(configWith({ mine: { command: 'mine', trust: true } }));
    expect(servers).toEqual([
      { name: 'mine', cfg: { command: 'mine', trust: true }, origin: 'config' },
      { name: 'sp-db', cfg: { command: 'node', args: ['x'], trust: false }, origin: 'plugin:sp@market' },
    ]);
  });

  it('lets a config server win a name clash and says why the plugin one is left out', () => {
    installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
    setPluginEnabled('sp@market', true);
    const { servers, shadowed } = mergeMcpServers(configWith({ 'sp-db': { command: 'mine' } }));
    expect(servers).toEqual([{ name: 'sp-db', cfg: { command: 'mine' }, origin: 'config' }]);
    expect(shadowed).toEqual([
      expect.objectContaining({ name: 'sp-db', origin: 'plugin:sp@market', reason: expect.stringMatching(/config/) }),
    ]);
  });

  it('lists a turned-off plugin server with enabled false, and a config server keeps its own flag', () => {
    installPlugins({ sp: { mcp: { db: { command: 'node' } } } });
    setPluginEnabled('sp@market', true);
    setItemEnabled('mcp:sp-db', false);
    setItemEnabled('mcp:mine', false); // only plugin servers read this
    const servers = effectiveMcpServers(configWith({ mine: { command: 'mine' } }));
    expect(servers.map((s) => [s.name, s.cfg.enabled])).toEqual([
      ['mine', undefined],
      ['sp-db', false],
    ]);
  });
});

describe('startMcpServers', () => {
  afterEach(() => stopMcp());

  it('starts a plugin’s server when config.toml has none', async () => {
    installPlugins({ sp: { mcp: { fake: { command: process.execPath, args: [fakeMcpScript] } } } });
    setPluginEnabled('sp@market', true);
    await startMcpServers(configWith({}), true);
    expect(mcpClients().map((c) => [c.name, c.alive])).toEqual([['sp-fake', true]]);
  });

  it('starts nothing for a turned-off plugin server', async () => {
    installPlugins({ sp: { mcp: { fake: { command: process.execPath, args: [fakeMcpScript] } } } });
    setPluginEnabled('sp@market', true);
    setItemEnabled('mcp:sp-fake', false);
    await startMcpServers(configWith({}), true);
    expect(mcpClients()).toEqual([]);
  });
});
