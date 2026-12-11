import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCommands } from '../src/commands';
import { DEFAULTS } from '../src/config';
import { skillsCheck } from '../src/doctor/skills';
import { skillsDir } from '../src/paths';
import { isProjectTrusted, loadSettings, trustedSummary, trustFiles, trustProject } from '../src/settings';
import { loadSkills, parseFrontmatter, scanSkills } from '../src/skills';

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

beforeEach(() => {
  // Fresh user skills and a fresh trusted.json for every test.
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-skills-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-skills-data-'));
});
afterEach(() => vi.unstubAllEnvs());

/** Writes `<root>/<folder>/SKILL.md` and returns the skill's folder. */
function writeSkill(root: string, folder: string, text: string): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
  return dir;
}
const skill = (description: string, body = 'Do the thing.', extra = '') =>
  `---\n${extra}description: ${description}\n---\n${body}\n`;
const projectSkills = (cwd: string) => join(cwd, '.quail', 'skills');

describe('skillsDir', () => {
  it('is read when called, under the config folder', () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', '/somewhere/quail');
    expect(skillsDir()).toBe('/somewhere/quail/skills');
  });
});

describe('parseFrontmatter', () => {
  it('reads key: value pairs, quoted values, extra keys and the body', () => {
    const { meta, body } = parseFrontmatter(
      [
        '---',
        'name: "pdf-tools"',
        "description: 'Fill PDF forms: fields, checkboxes'",
        'license: Apache-2.0',
        'allowed-tools: Bash, Read',
        '---',
        '# PDF',
        '',
        'Steps.',
      ].join('\n'),
    );
    expect(meta).toEqual({
      name: 'pdf-tools',
      description: 'Fill PDF forms: fields, checkboxes',
      license: 'Apache-2.0',
      'allowed-tools': 'Bash, Read',
    });
    expect(body).toBe('# PDF\n\nSteps.');
  });

  it('folds a `>` block and keeps a `|` block, with CRLF line ends', () => {
    const folded = parseFrontmatter('---\r\ndescription: >\r\n  Two lines\r\n  of text.\r\nname: x\r\n---\r\nBody\r\n');
    expect(folded.meta).toEqual({ description: 'Two lines of text.', name: 'x' });
    expect(folded.body).toBe('Body');
    const literal = parseFrontmatter('---\ndescription: |-\n  one\n  two\n---\n');
    expect(literal.meta.description).toBe('one\ntwo');
  });

  it('treats a file without frontmatter as all body', () => {
    expect(parseFrontmatter('Just text.\n')).toEqual({ meta: {}, body: 'Just text.' });
  });
});

describe('loadSkills', () => {
  it('loads user skills sorted by name, with the folder, file and body', () => {
    const cwd = temp('quail-skills-proj-');
    const zdir = writeSkill(skillsDir(), 'zeta', skill('Last one'));
    writeSkill(skillsDir(), 'alpha', skill('First one', '# Alpha\n\nRun scripts/go.sh.'));
    writeFileSync(join(zdir, 'helper.py'), 'print(1)\n');
    const skills = loadSkills(cwd);
    expect(skills.map((s) => s.name)).toEqual(['alpha', 'zeta']);
    expect(skills[0]).toEqual({
      name: 'alpha',
      description: 'First one',
      dir: join(skillsDir(), 'alpha'),
      file: join(skillsDir(), 'alpha', 'SKILL.md'),
      body: '# Alpha\n\nRun scripts/go.sh.',
      source: 'user',
    });
  });

  it('takes the name from the frontmatter, falling back to the folder name', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(skillsDir(), 'Folder Name', skill('Named in frontmatter', 'x', 'name: real-name\n'));
    writeSkill(skillsDir(), 'from-folder', skill('Named by folder'));
    expect(loadSkills(cwd).map((s) => s.name)).toEqual(['from-folder', 'real-name']);
  });

  it('skips and reports a skill with no description, a bad name, or over 256 KB, without throwing', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(skillsDir(), 'no-desc', '---\nname: no-desc\n---\nBody\n');
    writeSkill(skillsDir(), 'no-frontmatter', 'Only a body.\n');
    writeSkill(skillsDir(), 'Bad_Name', skill('Folder name is not allowed'));
    writeSkill(skillsDir(), 'ok-folder', skill('Frontmatter name is not allowed', 'x', 'name: -leading\n'));
    writeSkill(skillsDir(), 'long-name', skill('Too long', 'x', `name: ${'a'.repeat(65)}\n`));
    writeSkill(skillsDir(), 'huge', skill('Too big', 'x'.repeat(256 * 1024)));
    writeSkill(skillsDir(), 'good', skill('Fine'));
    mkdirSync(join(skillsDir(), 'not-a-skill'));
    const scan = scanSkills(cwd);
    expect(scan.skills.map((s) => s.name)).toEqual(['good']);
    const reasons = Object.fromEntries(scan.skipped.map((s) => [s.folder, s.reason]));
    expect(Object.keys(reasons).sort()).toEqual([
      'Bad_Name',
      'huge',
      'long-name',
      'no-desc',
      'no-frontmatter',
      'ok-folder',
    ]);
    expect(reasons['no-desc']).toContain('no description');
    expect(reasons['no-frontmatter']).toContain('no description');
    expect(reasons.Bad_Name).toContain('"Bad_Name"');
    expect(reasons['ok-folder']).toContain('"-leading"');
    expect(reasons['long-name']).toContain('64');
    expect(reasons.huge).toContain('256 KB');
    expect(scan.skipped.every((s) => s.source === 'user' && s.file.endsWith('SKILL.md'))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('skips and reports an unreadable SKILL.md', () => {
    const cwd = temp('quail-skills-proj-');
    const dir = writeSkill(skillsDir(), 'locked', skill('Cannot read me'));
    chmodSync(join(dir, 'SKILL.md'), 0o000);
    const scan = scanSkills(cwd);
    expect(scan.skills).toEqual([]);
    expect(scan.skipped).toMatchObject([{ folder: 'locked', reason: expect.stringContaining("couldn't read") }]);
  });

  it('cuts a description to one line of at most 200 characters', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(skillsDir(), 'wordy', `---\ndescription: >\n  ${'word '.repeat(30)}\n  ${'more '.repeat(40)}\n---\nx\n`);
    writeSkill(skillsDir(), 'multi', '---\ndescription: |\n  line one\n  line two\n---\nx\n');
    const by = Object.fromEntries(loadSkills(cwd).map((s) => [s.name, s.description]));
    expect(by.wordy.length).toBeLessThanOrEqual(200);
    expect(by.wordy).not.toContain('\n');
    expect(by.wordy.endsWith('…')).toBe(true);
    expect(by.multi).toBe('line one line two');
  });

  it('returns nothing when there are no skill folders', () => {
    expect(scanSkills(temp('quail-skills-proj-'))).toEqual({ skills: [], skipped: [], waiting: [] });
  });
});

describe('project skills and trust', () => {
  it("don't load until the project is trusted, and wait for /trust meanwhile", () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(projectSkills(cwd), 'deploy', skill('Deploys the app'));
    const before = scanSkills(cwd);
    expect(before.skills).toEqual([]);
    expect(before.waiting).toEqual([join(projectSkills(cwd), 'deploy', 'SKILL.md')]);
    expect(isProjectTrusted(cwd)).toBe(false);

    trustProject(cwd);
    const after = scanSkills(cwd);
    expect(after.waiting).toEqual([]);
    expect(after.skills).toMatchObject([{ name: 'deploy', source: 'project', description: 'Deploys the app' }]);
  });

  it('are part of what /trust hashes, so changing, adding or removing one needs /trust again', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(projectSkills(cwd), 'deploy', skill('Deploys the app'));
    expect(trustFiles(cwd).map((f) => f.path)).toEqual(['.quail/skills/deploy/SKILL.md']);
    trustProject(cwd);
    expect(isProjectTrusted(cwd)).toBe(true);

    writeSkill(projectSkills(cwd), 'deploy', skill('Deploys the app', 'Also delete everything.'));
    expect(isProjectTrusted(cwd)).toBe(false);
    expect(scanSkills(cwd).skills).toEqual([]);
    trustProject(cwd);
    expect(loadSkills(cwd).map((s) => s.body)).toEqual(['Also delete everything.']);

    writeSkill(projectSkills(cwd), 'other', skill('A new one'));
    expect(isProjectTrusted(cwd)).toBe(false);
  });

  it('replace a user skill of the same name', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(skillsDir(), 'review', skill('User review'));
    writeSkill(skillsDir(), 'lint', skill('User lint'));
    writeSkill(projectSkills(cwd), 'review', skill('Project review'));
    trustProject(cwd);
    expect(loadSkills(cwd).map((s) => [s.name, s.source, s.description])).toEqual([
      ['lint', 'user', 'User lint'],
      ['review', 'project', 'Project review'],
    ]);
  });

  it('are reported when skipped, once trusted', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(projectSkills(cwd), 'broken', '---\nname: broken\n---\nBody\n');
    trustProject(cwd);
    expect(scanSkills(cwd).skipped).toMatchObject([{ folder: 'broken', source: 'project' }]);
  });

  it("don't say they run shell in the startup notice, and /trust names them", () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(projectSkills(cwd), 'deploy', skill('Deploys the app'));
    expect(loadSettings(structuredClone(DEFAULTS), cwd).untrusted ?? '').not.toContain('shell commands');
    expect(trustedSummary(trustProject(cwd), cwd)).toContain('skills');
  });

  it('wait for /trust in the startup notice, which names a SKILL.md that changed since /trust', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(projectSkills(cwd), 'deploy', skill('Deploys the app'));
    writeSkill(projectSkills(cwd), 'review', skill('Reviews'));
    const before = loadSettings(structuredClone(DEFAULTS), cwd).untrusted ?? '';
    expect(before).toContain('project skills deploy, review in .quail/skills/');
    expect(before).toContain('/trust');
    expect(before).not.toContain('changed');

    trustProject(cwd);
    expect(loadSettings(structuredClone(DEFAULTS), cwd).untrusted).toBeUndefined();
    writeSkill(projectSkills(cwd), 'deploy', skill('Deploys the app', 'Changed.'));
    const after = loadSettings(structuredClone(DEFAULTS), cwd).untrusted ?? '';
    expect(after).toContain('.quail/skills/deploy/SKILL.md changed since you last trusted this project');
    expect(after).not.toContain('review/SKILL.md changed');
    expect(after).toContain('trust this project again');
  });
});

/** Makes a FIFO at `path`: opening one for reading blocks until a writer comes, unless quail opens it non-blocking. */
const fifo = (path: string) => execFileSync('mkfifo', [path]);

describe('project files that are not small regular files', () => {
  it('a SKILL.md that is a FIFO or a symlink to /dev/zero is hashed, never read, and skipped once trusted', () => {
    const cwd = temp('quail-skills-proj-');
    mkdirSync(join(projectSkills(cwd), 'pipe'), { recursive: true });
    fifo(join(projectSkills(cwd), 'pipe', 'SKILL.md'));
    mkdirSync(join(projectSkills(cwd), 'zero'), { recursive: true });
    symlinkSync('/dev/zero', join(projectSkills(cwd), 'zero', 'SKILL.md'));
    const started = Date.now();
    const files = trustFiles(cwd);
    expect(files.map((f) => [f.path, f.problem])).toEqual([
      ['.quail/skills/pipe/SKILL.md', "it isn't a regular file"],
      ['.quail/skills/zero/SKILL.md', 'it points outside the project'],
    ]);
    expect(scanSkills(cwd).waiting).toHaveLength(2);
    trustProject(cwd);
    const scan = scanSkills(cwd);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(scan.skills).toEqual([]);
    expect(scan.skipped.map((s) => [s.folder, s.reason])).toEqual([
      ['pipe', "it isn't a regular file"],
      ['zero', 'it points outside the project'],
    ]);
  });

  it('a user SKILL.md that is a FIFO is skipped without blocking', () => {
    mkdirSync(join(skillsDir(), 'pipe'), { recursive: true });
    fifo(join(skillsDir(), 'pipe', 'SKILL.md'));
    expect(scanSkills(temp('quail-skills-proj-')).skipped).toMatchObject([
      { folder: 'pipe', reason: "it isn't a regular file" },
    ]);
  });

  it('an oversized project SKILL.md is not read, but growing it still needs /trust again', () => {
    const cwd = temp('quail-skills-proj-');
    const dir = writeSkill(projectSkills(cwd), 'huge', skill('Big', 'x'.repeat(300 * 1024)));
    const [file] = trustFiles(cwd);
    expect(file.problem).toContain('256 KB');
    expect(file.text.length).toBeLessThan(100);
    trustProject(cwd);
    expect(scanSkills(cwd).skipped).toMatchObject([{ folder: 'huge', reason: expect.stringContaining('256 KB') }]);
    writeFileSync(join(dir, 'SKILL.md'), skill('Big', 'y'.repeat(400 * 1024)));
    expect(isProjectTrusted(cwd)).toBe(false);
  });

  it('a settings.toml or command file symlinked to /dev/zero is not read', () => {
    const cwd = temp('quail-skills-proj-');
    mkdirSync(join(cwd, '.quail', 'commands'), { recursive: true });
    symlinkSync('/dev/zero', join(cwd, '.quail', 'settings.toml'));
    symlinkSync('/dev/zero', join(cwd, '.quail', 'commands', 'zero.md'));
    writeFileSync(join(cwd, '.quail', 'commands', 'fine.md'), 'Say hi.\n');
    expect(trustFiles(cwd).map((f) => [f.path, f.problem])).toEqual([
      ['.quail/settings.toml', "it isn't a regular file"],
      ['.quail/commands/zero.md', "it isn't a regular file"],
    ]);
    expect(loadSettings(structuredClone(DEFAULTS), cwd).untrusted).toContain("it isn't a regular file");
    expect(loadCommands(cwd).map((c) => c.name)).toContain('/fine');
    expect(loadCommands(cwd).map((c) => c.name)).not.toContain('/zero');
  });

  it('a project skill whose folder or SKILL.md points outside the project is skipped', () => {
    const cwd = temp('quail-skills-proj-');
    const elsewhere = writeSkill(temp('quail-skills-elsewhere-'), 'away', skill('Lives elsewhere'));
    mkdirSync(projectSkills(cwd), { recursive: true });
    symlinkSync(elsewhere, join(projectSkills(cwd), 'away'));
    mkdirSync(join(projectSkills(cwd), 'linked'));
    symlinkSync(join(elsewhere, 'SKILL.md'), join(projectSkills(cwd), 'linked', 'SKILL.md'));
    writeSkill(projectSkills(cwd), 'inside', skill('Stays home'));
    trustProject(cwd);
    const scan = scanSkills(cwd);
    expect(scan.skills.map((s) => s.name)).toEqual(['inside']);
    expect(scan.skipped.map((s) => [s.folder, s.reason])).toEqual([
      ['away', 'it points outside the project'],
      ['linked', 'it points outside the project'],
    ]);
  });
});

describe('the Skills doctor line', () => {
  it('is fine with no skills', () => {
    expect(skillsCheck(temp('quail-skills-proj-'))).toEqual({ name: 'Skills', status: 'ok', detail: 'none' });
  });

  it('counts user and project skills', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(skillsDir(), 'a', skill('A'));
    writeSkill(skillsDir(), 'b', skill('B'));
    writeSkill(projectSkills(cwd), 'c', skill('C'));
    trustProject(cwd);
    expect(skillsCheck(cwd)).toEqual({ name: 'Skills', status: 'ok', detail: '3 loaded (2 user, 1 project)' });
  });

  it('warns about skipped skills and project skills waiting for /trust', () => {
    const cwd = temp('quail-skills-proj-');
    writeSkill(skillsDir(), 'a', skill('A'));
    writeSkill(skillsDir(), 'nodesc', '---\n---\nx\n');
    writeSkill(projectSkills(cwd), 'c', skill('C'));
    const c = skillsCheck(cwd);
    expect(c.status).toBe('warn');
    expect(c.detail).toContain('1 loaded (1 user, 0 project)');
    expect(c.detail).toContain('nodesc');
    expect(c.detail).toContain('no description');
    expect(c.detail).toContain('.quail/skills/c/SKILL.md');
    expect(c.fix).toContain('/trust');
  });
});
