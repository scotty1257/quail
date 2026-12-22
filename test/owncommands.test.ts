import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomCommand } from '../src/custom/commands';
import { ownCommandList, ownCommands, ownHelpRows } from '../src/custom/owncommands';
import type { Skill } from '../src/custom/skills';
import type { PromptCommand } from '../src/mcp/prompts';
import { skillsDir } from '../src/paths';
import { trustProject } from '../src/settings';

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

beforeEach(() => {
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-own-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-own-data-'));
});
afterEach(() => vi.unstubAllEnvs());

const skill = (name: string): Skill => ({
  name,
  description: `${name} things`,
  dir: `/skills/${name}`,
  file: `/skills/${name}/SKILL.md`,
  body: 'Do it.',
  source: 'user',
  origin: 'user',
});

const command = (name: string, source: CustomCommand['source'] = 'user'): CustomCommand => ({
  name,
  description: `run ${name}`,
  body: 'Go.',
  source,
});

const prompt = (name: string): PromptCommand =>
  ({ name, description: `prompt ${name}`, prompt: { name }, server: {} }) as unknown as PromptCommand;

/** Writes `<dir>/<name>/SKILL.md` with that name and description. */
function writeSkill(dir: string, name: string, description: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nDo the thing.\n`);
}

describe('ownCommandList', () => {
  it('lists commands, then skills, then MCP prompts, each with its description and source', () => {
    const list = ownCommandList(
      [command('/deploy'), command('/tools:lint', 'plugin')],
      [skill('better-ui'), skill('release')],
      [prompt('/github:issues')],
    );
    expect(list).toEqual([
      { name: '/deploy', help: 'run /deploy', source: 'command' },
      { name: '/tools:lint', help: 'run /tools:lint', source: 'command' },
      { name: '/better-ui', help: 'better-ui things', source: 'skill' },
      { name: '/release', help: 'release things', source: 'skill' },
      { name: '/github:issues', help: 'prompt /github:issues', source: 'mcp' },
    ]);
  });

  it('leaves out a skill a built-in or a custom command takes, and a custom command named like a built-in', () => {
    const list = ownCommandList([command('/release'), command('/model')], [skill('help'), skill('release')], []);
    expect(list).toEqual([{ name: '/release', help: 'run /release', source: 'command' }]);
  });
});

describe('ownHelpRows', () => {
  it("marks each row with where it came from, a custom command by its folder, in command.list's order", () => {
    const rows = ownHelpRows(
      [command('/deploy', 'project'), command('/tools:lint', 'plugin'), command('/help')],
      [skill('release'), skill('model')],
      [prompt('/github:issues')],
    );
    expect(rows).toEqual([
      ['/deploy', 'run /deploy (project)'],
      ['/tools:lint', 'run /tools:lint (plugin)'],
      ['/release', 'release things (skill)'],
      ['/github:issues', 'prompt /github:issues (mcp)'],
    ]);
  });
});

describe('ownCommands', () => {
  let project: string;
  beforeEach(() => {
    writeSkill(skillsDir(), 'demo', 'A user skill.');
    project = temp('quail-own-proj-');
    writeSkill(join(project, '.quail', 'skills'), 'proj', 'A project skill.');
  });

  const names = (cwd: string | undefined) => ownCommands(cwd).map((c) => c.name);

  it("lists the user's skills and no project's outside a conversation", () => {
    expect(names(undefined)).toEqual(['/demo']);
  });

  it("lists a project's skills only once the project is trusted", () => {
    expect(names(project)).toEqual(['/demo']);
    trustProject(project);
    expect(names(project)).toEqual(['/demo', '/proj']);
  });

  it("lists a project's commands in its conversation, and not outside one", () => {
    mkdirSync(join(project, '.quail', 'commands'), { recursive: true });
    writeFileSync(join(project, '.quail', 'commands', 'ship.md'), 'Ship it.\n');
    expect(names(project)).toContain('/ship');
    expect(names(undefined)).not.toContain('/ship');
  });
});
