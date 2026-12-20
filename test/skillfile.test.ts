import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SkillsModule from '../src/custom/skills';
import { loadSkills, parseFrontmatter, scanSkills } from '../src/custom/skills';
import {
  readUserSkill,
  type SkillDraft,
  saveUserSkill,
  serializeSkill,
  skillDraftProblem,
  trashUserSkill,
} from '../src/extensions/skillfile';
import { skillsDir } from '../src/paths';

/** Runs inside saveUserSkill's round-trip check: after the path checks, before the write. */
const hooks = vi.hoisted(() => ({ beforeParse: undefined as undefined | (() => void), tamper: false }));
vi.mock('../src/custom/skills', async (importOriginal) => {
  const real = await importOriginal<typeof SkillsModule>();
  return {
    ...real,
    parseSkill: (...args: Parameters<typeof real.parseSkill>) => {
      hooks.beforeParse?.();
      const loaded = real.parseSkill(...args);
      return hooks.tamper && !('reason' in loaded) ? { ...loaded, description: 'something else' } : loaded;
    },
  };
});

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
let cwd: string;

beforeEach(() => {
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-skillfile-config-'));
  vi.stubEnv('QUAIL_DATA_DIR', temp('quail-skillfile-data-'));
  vi.stubEnv('HOME', temp('quail-skillfile-home-'));
  cwd = temp('quail-skillfile-cwd-');
});
afterEach(() => {
  vi.unstubAllEnvs();
  hooks.beforeParse = undefined;
  hooks.tamper = false;
});

const draft = (over: Partial<SkillDraft> = {}): SkillDraft => ({
  name: 'pdf-tools',
  description: 'Fill PDF forms',
  body: '# PDF\n\nSteps.',
  ...over,
});

describe('serializeSkill', () => {
  const tricky = [
    'Fill forms: fields, checkboxes',
    'Say "hello" and \'bye\'',
    '> not a folded block',
    '# not a comment',
    '| not a literal block',
    'Unicode: café, 日本語, emoji 🦆',
    '- a list item? no',
    'ends with a colon:',
  ];
  for (const description of tricky) {
    it(`round-trips the description ${JSON.stringify(description)}`, () => {
      const text = serializeSkill(draft({ description }));
      const { meta, body } = parseFrontmatter(text);
      expect(meta.name).toBe('pdf-tools');
      expect(meta.description).toBe(description);
      expect(body).toBe('# PDF\n\nSteps.');
    });
  }

  it('writes name, the description as JSON, then the body', () => {
    expect(serializeSkill(draft())).toBe(
      '---\nname: pdf-tools\ndescription: "Fill PDF forms"\n---\n\n# PDF\n\nSteps.\n',
    );
  });

  it('keeps the other frontmatter keys of the previous file verbatim', () => {
    const previous = [
      '---',
      'name: pdf-tools',
      'description: >',
      '  Old folded',
      '  description',
      'license: Apache-2.0',
      'allowed-tools: Bash, Read',
      'metadata:',
      '  owner: me',
      '---',
      'Old body.',
    ].join('\n');
    const text = serializeSkill(draft({ description: 'New one' }), previous);
    expect(text).toBe(
      [
        '---',
        'name: pdf-tools',
        'description: "New one"',
        'license: Apache-2.0',
        'allowed-tools: Bash, Read',
        'metadata:',
        '  owner: me',
        '---',
        '',
        '# PDF',
        '',
        'Steps.',
        '',
      ].join('\n'),
    );
  });
});

describe('skillDraftProblem', () => {
  it('accepts a good draft', () => {
    expect(skillDraftProblem(draft())).toBeUndefined();
  });
  it('refuses bad names', () => {
    for (const name of ['', 'PDF', '-x', '../x', 'a/b', '.hidden', 'x'.repeat(65), 'with space'])
      expect(skillDraftProblem(draft({ name }))).toMatch(/name/i);
  });
  it('refuses an empty, multi-line or too-long description', () => {
    expect(skillDraftProblem(draft({ description: '   ' }))).toMatch(/description/i);
    expect(skillDraftProblem(draft({ description: 'one\ntwo' }))).toMatch(/one line/i);
    expect(skillDraftProblem(draft({ description: 'one\rtwo' }))).toMatch(/one line/i);
    expect(skillDraftProblem(draft({ description: 'x'.repeat(201) }))).toMatch(/200/);
    expect(skillDraftProblem(draft({ description: 'x'.repeat(200) }))).toBeUndefined();
  });
  it('refuses a body over 256 KB', () => {
    expect(skillDraftProblem(draft({ body: 'x'.repeat(257 * 1024) }))).toMatch(/256 KB/);
  });
});

describe('saveUserSkill', () => {
  it('creates a skill that loadSkills loads with the same name, description and body', () => {
    const description = 'Fill forms: "quoted" > # café';
    const { file } = saveUserSkill(draft({ description }), 'create');
    expect(file).toBe(join(skillsDir(), 'pdf-tools', 'SKILL.md'));
    const [skill] = loadSkills(cwd);
    expect(skill).toMatchObject({ name: 'pdf-tools', description, body: '# PDF\n\nSteps.', source: 'user' });
  });

  it('writes the file private', () => {
    const { file } = saveUserSkill(draft(), 'create');
    expect(statSync(file).mode & 0o077).toBe(0);
  });

  it('refuses to create over an existing folder', () => {
    mkdirSync(join(skillsDir(), 'pdf-tools'), { recursive: true });
    expect(() => saveUserSkill(draft(), 'create')).toThrow(/already/);
  });

  it('refuses to update a skill that does not exist', () => {
    expect(() => saveUserSkill(draft(), 'update')).toThrow(/no skill/i);
  });

  it('keeps extra frontmatter keys on update', () => {
    const dir = join(skillsDir(), 'pdf-tools');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      '---\nname: pdf-tools\ndescription: old\nlicense: MIT\nallowed-tools: Bash\n---\nOld.\n',
    );
    saveUserSkill(draft({ description: 'New: one', body: 'New body.' }), 'update');
    const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    expect(text).toContain('license: MIT\nallowed-tools: Bash\n');
    expect(readUserSkill('pdf-tools')).toEqual({
      name: 'pdf-tools',
      description: 'New: one',
      body: 'New body.',
      file: join(dir, 'SKILL.md'),
    });
  });

  it('refuses bad names, ../x included', () => {
    for (const name of ['../x', 'Bad', '.trash'])
      expect(() => saveUserSkill(draft({ name }), 'create')).toThrow(/name/i);
    expect(existsSync(join(skillsDir(), '..', 'x'))).toBe(false);
  });

  it('refuses a too-long or multi-line description', () => {
    expect(() => saveUserSkill(draft({ description: 'x'.repeat(201) }), 'create')).toThrow(/200/);
    expect(() => saveUserSkill(draft({ description: 'a\nb' }), 'create')).toThrow(/one line/);
    expect(existsSync(join(skillsDir(), 'pdf-tools'))).toBe(false);
  });

  it('refuses a symlinked skill folder', () => {
    const elsewhere = temp('quail-skillfile-elsewhere-');
    writeFileSync(join(elsewhere, 'SKILL.md'), '---\ndescription: x\n---\nBody.\n');
    mkdirSync(skillsDir(), { recursive: true });
    symlinkSync(elsewhere, join(skillsDir(), 'pdf-tools'));
    expect(() => saveUserSkill(draft(), 'update')).toThrow(/link/);
    expect(() => readUserSkill('pdf-tools')).toThrow(/link/);
    expect(() => trashUserSkill('pdf-tools')).toThrow(/link/);
    expect(readFileSync(join(elsewhere, 'SKILL.md'), 'utf8')).toBe('---\ndescription: x\n---\nBody.\n');
  });

  it('refuses a symlinked SKILL.md', () => {
    const elsewhere = join(temp('quail-skillfile-elsewhere-'), 'target.md');
    writeFileSync(elsewhere, '---\ndescription: x\n---\nBody.\n');
    const dir = join(skillsDir(), 'pdf-tools');
    mkdirSync(dir, { recursive: true });
    symlinkSync(elsewhere, join(dir, 'SKILL.md'));
    expect(() => saveUserSkill(draft(), 'update')).toThrow(/link/);
    expect(() => readUserSkill('pdf-tools')).toThrow(/link/);
    expect(readFileSync(elsewhere, 'utf8')).toBe('---\ndescription: x\n---\nBody.\n');
  });
});

describe('saveUserSkill against a swap and a misread', () => {
  it('replaces a SKILL.md turned into a link after the check instead of writing through it', () => {
    saveUserSkill(draft(), 'create');
    const file = join(skillsDir(), 'pdf-tools', 'SKILL.md');
    const outside = join(temp('quail-skillfile-outside-'), 'precious.md');
    writeFileSync(outside, 'keep me\n');
    hooks.beforeParse = () => {
      rmSync(file);
      symlinkSync(outside, file);
    };
    saveUserSkill(draft({ body: 'New body.' }), 'update');
    expect(readFileSync(outside, 'utf8')).toBe('keep me\n');
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(file, 'utf8')).toContain('New body.');
    expect(statSync(file).mode & 0o077).toBe(0);
  });

  it('refuses a draft that would not read back as written', () => {
    hooks.tamper = true;
    expect(() => saveUserSkill(draft(), 'create')).toThrow(/read back/);
    expect(existsSync(join(skillsDir(), 'pdf-tools'))).toBe(false);
  });

  it('round-trips a body with Windows line ends', () => {
    saveUserSkill(draft({ body: '# PDF\r\n\r\nSteps.\r\n' }), 'create');
    expect(readUserSkill('pdf-tools').body).toBe('# PDF\n\nSteps.');
    expect(loadSkills(cwd)[0].body).toBe('# PDF\n\nSteps.');
  });
});

describe('readUserSkill', () => {
  it('never creates the skills folder', () => {
    expect(() => readUserSkill('nope')).toThrow(/no skill/i);
    expect(existsSync(skillsDir())).toBe(false);
  });

  it('refuses a skill that is not there', () => {
    expect(() => readUserSkill('nope')).toThrow(/no skill/i);
  });
  it('refuses a bad name', () => {
    expect(() => readUserSkill('../x')).toThrow(/name/i);
  });
});

describe('trashUserSkill', () => {
  it('moves the folder to .trash and the loader stops listing it', () => {
    saveUserSkill(draft(), 'create');
    writeFileSync(join(skillsDir(), 'pdf-tools', 'helper.sh'), 'echo hi\n');
    const { trashed } = trashUserSkill('pdf-tools');
    expect(trashed.startsWith(join(skillsDir(), '.trash', 'pdf-tools-'))).toBe(true);
    expect(existsSync(join(skillsDir(), 'pdf-tools'))).toBe(false);
    expect(readFileSync(join(trashed, 'helper.sh'), 'utf8')).toBe('echo hi\n');
    expect(loadSkills(cwd)).toEqual([]);
    expect(scanSkills(cwd).skipped).toEqual([]);
  });

  it('trashes the same name twice without a clash', () => {
    saveUserSkill(draft(), 'create');
    const first = trashUserSkill('pdf-tools').trashed;
    saveUserSkill(draft(), 'create');
    const second = trashUserSkill('pdf-tools').trashed;
    expect(second).not.toBe(first);
    expect(readdirSync(join(skillsDir(), '.trash'))).toHaveLength(2);
  });

  it('refuses a missing skill', () => {
    expect(() => trashUserSkill('nope')).toThrow(/no skill/i);
  });

  it('refuses a .trash that is a regular file', () => {
    saveUserSkill(draft(), 'create');
    writeFileSync(join(skillsDir(), '.trash'), 'not a folder');
    expect(() => trashUserSkill('pdf-tools')).toThrow(/isn't a folder/);
    expect(existsSync(join(skillsDir(), 'pdf-tools', 'SKILL.md'))).toBe(true);
  });

  it('refuses a .trash that is a symlink', () => {
    saveUserSkill(draft(), 'create');
    const elsewhere = temp('quail-skillfile-elsewhere-');
    symlinkSync(elsewhere, join(skillsDir(), '.trash'));
    expect(() => trashUserSkill('pdf-tools')).toThrow(/link/);
    expect(existsSync(join(skillsDir(), 'pdf-tools'))).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
