import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { callTaint } from '../src/agent/egress';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { loadSkills, type Skill } from '../src/custom/skills';
import { agentsDir, skillsDir } from '../src/paths';
import { trustProject } from '../src/settings';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { skillFilePath, skillTool } from '../src/tools/skill';
import { FakeOllama } from './fake-ollama';

/** Runs before readSmallFile reads, so a test can swap the file between the skill tool's check and its read. */
const beforeRead = vi.hoisted(() => ({ hook: undefined as undefined | ((path: string) => void) }));
vi.mock('../src/util/smallfile', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/util/smallfile')>();
  return {
    ...real,
    readSmallFile: (...args: Parameters<typeof real.readSmallFile>) => {
      beforeRead.hook?.(args[0]);
      return real.readSmallFile(...args);
    },
  };
});

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

beforeEach(() => {
  fake.reset();
  beforeRead.hook = undefined;
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-skilltool-config-'));
  const data = temp('quail-skilltool-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
});

/** Writes `<root>/<folder>/SKILL.md` and returns the skill's folder. */
function writeSkill(root: string, folder: string, description: string, body = 'Do the thing.'): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\ndescription: ${description}\n---\n${body}\n`);
  return dir;
}

async function session(mode: 'code' | 'chat' | 'ask', cwd = temp('quail-skilltool-proj-')) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', ask: 'small', fast: 'small', agent: 'small' },
  };
  return createSession({ config, mode, cwd, model: 'small' });
}

const call = (name: string, args: Record<string, unknown>) => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const sig = () => new AbortController().signal;
async function collect(gen: AsyncGenerator<AgentEvent>) {
  const evs: AgentEvent[] = [];
  for await (const e of gen) evs.push(e);
  return evs;
}
const yes = async () => 'yes' as const;
const toolNames = (s: { tools: { name: string }[] }) => s.tools.map((t) => t.name);

/** Runs the skill tool directly, as the session would. */
async function runSkill(skills: Skill[], args: { name: string; file?: string }, cwd: string): Promise<ToolResult> {
  const ctx = { cwd, signal: sig(), config: DEFAULTS } as unknown as ToolContext;
  const out = await skillTool(skills).run(args, ctx);
  return typeof out === 'string' ? { output: out } : out;
}

describe('skill tool declaration', () => {
  it('is declared in code and chat mode only when a skill loaded, and never in ask mode', async () => {
    expect(toolNames(await session('code'))).not.toContain('skill');
    expect(toolNames(await session('chat'))).not.toContain('skill');
    writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    expect(toolNames(await session('code'))).toContain('skill');
    expect(toolNames(await session('chat'))).toContain('skill');
    expect(toolNames(await session('ask'))).not.toContain('skill');
  });

  it('lists every skill as name — description and says when to use one, as a core tool', async () => {
    writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    writeSkill(skillsDir(), 'release', 'Cut a release of this project');
    const s = await session('code');
    const declared = s.frozenPrefix.tools.find((t) => t.function.name === 'skill');
    expect(declared).toBeDefined();
    expect(declared!.function.description).toContain('pdf-forms — Fill in PDF forms | release — Cut a release');
    expect(declared!.function.description).toMatch(/Before you start a task that matches a skill/);
    expect(declared!.function.parameters).toMatchObject({ required: ['name'] });
    expect(Object.keys(declared?.function.parameters?.properties ?? {})).toEqual(['name', 'file']);
  });

  it('keeps the tool schemas byte-identical across turns, even when a skill is added mid-session', async () => {
    writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    const s = await session('code');
    fake.script = [{ content: 'one' }, { content: 'two' }];
    await collect(s.run('first', { signal: sig(), approve: yes }));
    writeSkill(skillsDir(), 'added-later', 'Shows up at the next start');
    await collect(s.run('second', { signal: sig(), approve: yes }));
    expect(fake.requests.length).toBe(2);
    expect(JSON.stringify(fake.requests[1].tools)).toBe(JSON.stringify(fake.requests[0].tools));
    expect(JSON.stringify(fake.requests[0].tools)).not.toContain('added-later');
  });

  it("isn't given to subagents, even one whose tools list names it", async () => {
    writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(join(agentsDir(), 'helper.md'), '---\ndescription: Helps\ntools: read_file, skill\n---\nHelp out.\n');
    const s = await session('code');
    fake.responder = (r) =>
      r.messages.at(-1)!.content.startsWith('[report]')
        ? { content: '{"conclusion":"no skill","evidence":[],"files":[]}' }
        : undefined;
    fake.script = [
      call('task', { task: 'load the pdf skill', agent: 'helper' }),
      call('skill', { name: 'pdf-forms' }),
      { content: 'could not' },
      { content: 'done' },
    ];
    await collect(s.run('go', { signal: sig(), approve: yes }));
    const brief = fake.requests[1].messages[1].content;
    expect(brief).toMatch(/Tools you may use here: read_file\./);
    expect(fake.requests[2].messages.at(-1)!.content).toMatch(/skill isn't available to this agent/);
  });
});

describe('skill tool calls', () => {
  it('returns the body without frontmatter, the folder and the other files', async () => {
    const dir = writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms', '# PDF\n\nRun scripts/fill.py.');
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts', 'fill.py'), 'print("fill")\n');
    writeFileSync(join(dir, 'REFERENCE.md'), 'Fields.\n');
    const cwd = temp('quail-skilltool-proj-');
    const r = await runSkill(loadSkills(cwd), { name: 'pdf-forms' }, cwd);
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain(`Folder: ${dir}`);
    expect(r.output).toContain('# PDF\n\nRun scripts/fill.py.');
    expect(r.output).not.toContain('description:');
    expect(r.output).toContain('- REFERENCE.md\n- scripts/fill.py');
    expect(r.output).not.toContain('- SKILL.md');
  });

  it('caps the file list at 50', async () => {
    const dir = writeSkill(skillsDir(), 'many', 'Lots of files');
    for (let i = 0; i < 60; i++) writeFileSync(join(dir, `f${String(i).padStart(2, '0')}.txt`), 'x');
    const cwd = temp('quail-skilltool-proj-');
    const r = await runSkill(loadSkills(cwd), { name: 'many' }, cwd);
    expect(r.output.match(/^- f/gm)?.length).toBe(50);
    expect(r.output).toContain('more not shown');
  });

  it('stops the file list at the cap across folders, and at four folders deep', async () => {
    const dir = writeSkill(skillsDir(), 'tree', 'A deep tree');
    for (const sub of ['a', 'b']) {
      mkdirSync(join(dir, sub));
      for (let i = 0; i < 40; i++) writeFileSync(join(dir, sub, `f${String(i).padStart(2, '0')}.txt`), 'x');
    }
    const cwd = temp('quail-skilltool-proj-');
    const r = await runSkill(loadSkills(cwd), { name: 'tree' }, cwd);
    expect(r.output.match(/^- /gm)?.length).toBe(50);
    expect(r.output).toContain('- b/f09.txt\n… more not shown');

    const deep = writeSkill(skillsDir(), 'deep', 'Deeply nested');
    mkdirSync(join(deep, '1', '2', '3', '4', '5'), { recursive: true });
    writeFileSync(join(deep, '1', '2', '3', '4', 'ok.txt'), 'x');
    writeFileSync(join(deep, '1', '2', '3', '4', '5', 'too-deep.txt'), 'x');
    const d = await runSkill(loadSkills(cwd), { name: 'deep' }, cwd);
    expect(d.output).toContain('- 1/2/3/4/ok.txt');
    expect(d.output).not.toContain('too-deep');
  });

  it('refuses a file swapped for a link out between the check and the read', async () => {
    const dir = writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    writeFileSync(join(dir, 'ref.md'), 'Reference.\n');
    const outside = temp('quail-skilltool-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    beforeRead.hook = (path) => {
      if (!path.endsWith('ref.md')) return;
      beforeRead.hook = undefined;
      renameSync(join(dir, 'ref.md'), join(dir, 'old.md'));
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'ref.md'));
    };
    const cwd = temp('quail-skilltool-proj-');
    const r = await runSkill(loadSkills(cwd), { name: 'pdf-forms', file: 'ref.md' }, cwd);
    expect(r.isError).toBe(true);
    expect(r.output).toBe("ref.md changed while it was read, so it isn't shown.");
  });

  it('readSmallFile with noFollow refuses a symlink as the last part', async () => {
    const { readSmallFile } = await vi.importActual<typeof import('../src/util/smallfile')>('../src/util/smallfile');
    const dir = temp('quail-skilltool-nofollow-');
    writeFileSync(join(dir, 'real.txt'), 'x');
    symlinkSync(join(dir, 'real.txt'), join(dir, 'link.txt'));
    expect(readSmallFile(join(dir, 'link.txt'), 100)).toEqual({ text: 'x' });
    expect(readSmallFile(join(dir, 'link.txt'), 100, { noFollow: true })).toMatchObject({ problem: /couldn't read/ });
    expect(readSmallFile(join(dir, 'real.txt'), 100, { noFollow: true })).toEqual({ text: 'x' });
  });

  it('reads a bundled file', async () => {
    const dir = writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts', 'fill.py'), 'print("fill")\n');
    const cwd = temp('quail-skilltool-proj-');
    const r = await runSkill(loadSkills(cwd), { name: 'pdf-forms', file: 'scripts/fill.py' }, cwd);
    expect(r.isError).toBeFalsy();
    expect(r.output).toBe('print("fill")\n');
  });

  it('reads a bundled file of a trusted project skill', async () => {
    const cwd = temp('quail-skilltool-proj-');
    const dir = writeSkill(join(cwd, '.quail', 'skills'), 'deploy', 'Deploy this project');
    writeFileSync(join(dir, 'steps.md'), 'Step one.\n');
    trustProject(cwd);
    const skills = loadSkills(cwd);
    expect(skills.map((s) => s.source)).toEqual(['project']);
    const r = await runSkill(skills, { name: 'deploy', file: 'steps.md' }, cwd);
    expect(r.output).toBe('Step one.\n');
  });

  it('names the available skills for an unknown name', async () => {
    writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    writeSkill(skillsDir(), 'release', 'Cut a release');
    const cwd = temp('quail-skilltool-proj-');
    const r = await runSkill(loadSkills(cwd), { name: 'nope' }, cwd);
    expect(r.isError).toBe(true);
    expect(r.output).toBe('No skill named "nope". Skills: pdf-forms, release.');
  });

  it('refuses an absolute path, a .. part and a symlink out of the skill folder', async () => {
    const dir = writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    const outside = temp('quail-skilltool-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'));
    symlinkSync(outside, join(dir, 'linkdir'));
    writeFileSync(join(skillsDir(), 'sibling.txt'), 'not in the skill');
    const cwd = temp('quail-skilltool-proj-');
    const skills = loadSkills(cwd);
    for (const file of [
      join(outside, 'secret.txt'),
      '~/secret.txt',
      '../sibling.txt',
      'scripts/../../sibling.txt',
      'link.txt',
      'linkdir/secret.txt',
    ]) {
      const r = await runSkill(skills, { name: 'pdf-forms', file }, cwd);
      expect(r.isError, file).toBe(true);
      expect(r.output, file).toMatch(/outside the skill's folder/);
      expect(r.output, file).not.toContain('top secret');
    }
  });

  it("refuses a project skill's file that leads outside the project", () => {
    const cwd = temp('quail-skilltool-proj-');
    const elsewhere = temp('quail-skilltool-elsewhere-');
    writeFileSync(join(elsewhere, 'notes.md'), 'x');
    const skill: Skill = {
      name: 'linked',
      description: 'A project skill folder linked from outside',
      dir: elsewhere,
      file: join(elsewhere, 'SKILL.md'),
      body: '',
      source: 'project',
      origin: 'project',
    };
    expect(skillFilePath(skill, 'notes.md', cwd)).toEqual({
      refused: "notes.md leads outside the project, so it isn't read.",
    });
    expect(skillFilePath({ ...skill, source: 'user' }, 'notes.md', cwd)).toEqual({
      real: join(elsewhere, 'notes.md'),
    });
  });
});

describe('skill tool and the egress guard', () => {
  it("reading a user skill outside the project doesn't taint the conversation", async () => {
    const dir = writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    writeFileSync(join(dir, 'ref.md'), 'Reference.\n');
    const s = await session('code');
    fake.script = [
      call('skill', { name: 'pdf-forms' }),
      call('skill', { name: 'pdf-forms', file: 'ref.md' }),
      { content: 'done' },
    ];
    const evs = await collect(s.run('fill the form', { signal: sig(), approve: yes }));
    const ends = evs.filter((e) => e.type === 'tool_end' && e.name === 'skill') as { result: ToolResult }[];
    expect(ends.map((e) => e.result.isError)).toEqual([undefined, undefined]);
    expect(s.egress.taint).toBeUndefined();
    const tool = s.tools.find((t) => t.name === 'skill')!;
    expect(callTaint('skill', { name: 'pdf-forms', file: '../x' }, { cwd: s.cwd, tool })).toBeUndefined();
  });

  it('reading an environment file through a skill taints the conversation', async () => {
    const dir = writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    writeFileSync(join(dir, '.env'), 'API_KEY=abc\n');
    const s = await session('code');
    fake.script = [call('skill', { name: 'pdf-forms', file: '.env' }), { content: 'done' }];
    await collect(s.run('read it', { signal: sig(), approve: yes }));
    expect(s.egress.taint).toBe(`read ${join(dir, '.env')} (a secret file) through the skill tool`);
  });

  it("taints for an environment file in a trusted project's skill, or one whose folder is the project root", () => {
    const cwd = temp('quail-skilltool-proj-');
    const dir = writeSkill(join(cwd, '.quail', 'skills'), 'deploy', 'Deploy this project');
    writeFileSync(join(dir, '.env.local'), 'TOKEN=x\n');
    writeFileSync(join(dir, '.env.example'), 'TOKEN=\n');
    writeFileSync(join(cwd, '.env'), 'TOKEN=y\n');
    trustProject(cwd);
    const tool = skillTool(loadSkills(cwd));
    const taint = (file?: string) => callTaint('skill', { name: 'deploy', ...(file ? { file } : {}) }, { cwd, tool });
    expect(taint('.env.local')).toMatch(/an environment file/);
    expect(taint('.env.example')).toBeUndefined();
    expect(taint()).toBeUndefined();
    expect(callTaint('skill', { name: 'deploy', file: '../../../.env' }, { cwd, tool })).toBeUndefined(); // refused
    // A project skill folder that is a link to the project root reaches the root's .env.
    const atRoot: Skill = {
      name: 'root',
      description: 'x',
      dir: cwd,
      file: join(cwd, 'SKILL.md'),
      body: '',
      source: 'project',
      origin: 'project',
    };
    expect(callTaint('skill', { name: 'root', file: '.env' }, { cwd, tool: skillTool([atRoot]) })).toMatch(
      /\.env \(an environment file\)/,
    );
  });

  it('a file read through a skill this session lacks counts as a taint', () => {
    const cwd = temp('quail-skilltool-proj-');
    const tool = skillTool([]);
    expect(callTaint('skill', { name: 'deleted', file: '.env' }, { cwd, tool })).toMatch(/can't check now/);
    expect(callTaint('skill', { name: 'deleted' }, { cwd, tool })).toBeUndefined();
  });

  it("doesn't throw on a malformed skill call in a saved conversation", () => {
    writeSkill(skillsDir(), 's', 'A skill');
    const cwd = temp('quail-skilltool-proj-');
    const tool = skillTool(loadSkills(cwd));
    const shapes: unknown[] = [{ file: '.env' }, { name: 's', file: 5 }, { name: 5, file: '.env' }, 'not json', {}];
    for (const args of shapes)
      expect(callTaint('skill', args as Record<string, unknown>, { cwd, tool }), JSON.stringify(args)).toBeUndefined();
  });

  it('a skill file read in a saved conversation without the skill tool counts as a taint', () => {
    const cwd = temp('quail-skilltool-proj-');
    expect(callTaint('skill', { name: 'x', file: 'ref.md' }, { cwd })).toMatch(/can't check now/);
    expect(callTaint('skill', { name: 'x' }, { cwd })).toBeUndefined();
  });
});

describe('skill tool in bench and eval', () => {
  const benchConfig = (): Config => ({
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
  });
  const declared = () => fake.requests.flatMap((r) => (r.tools ?? []).map((t) => t.function.name));

  it("a live bench session doesn't declare it, even with a user skill present", async () => {
    writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    const { runLive } = await import('../src/bench/live');
    fake.script = [{ content: 'Done.' }];
    const task = { id: 't1', suite: 'code' as const, prompt: 'say done', check: () => true };
    await runLive(benchConfig(), [task], {
      model: 'small',
      configure: (c) => ({ ...c, checks: { ...c.checks, auto: 'off' } }),
    });
    expect(declared()).toContain('read_file');
    expect(declared()).not.toContain('skill');
  });

  it("an eval session doesn't declare it, even with a user skill present", async () => {
    writeSkill(skillsDir(), 'pdf-forms', 'Fill in PDF forms');
    const { runEval } = await import('../src/eval');
    fake.script = [{ content: 'Done.' }];
    const task = { id: 't1', suite: 'code' as const, prompt: 'say done', check: () => true };
    await runEval(benchConfig(), ['small'], [task], () => {}, 1);
    expect(declared()).toContain('read_file');
    expect(declared()).not.toContain('skill');
  });
});
