import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalFor } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import { canSandbox, sandboxProfile, sandboxRootProblem } from '../src/sandbox';
import { runCommandTool } from '../src/tools/shell';

const dir = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `quail-${name}-`)));
const ctx = (cwd: string, sandbox = false) => ({
  cwd,
  config: structuredClone(DEFAULTS),
  signal: new AbortController().signal,
  sandbox,
});
/** The rules that come after the allow list: the profile's denials of PATH folders. */
const denials = (profile: string) => profile.slice(profile.lastIndexOf('(allow file-write*'));

let home: string;
let project: string;
beforeEach(() => {
  home = dir('home');
  project = join(home, 'proj');
  mkdirSync(join(project, 'bin'), { recursive: true });
  mkdirSync(join(project, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('SHELL', '/bin/sh');
});
afterEach(() => vi.unstubAllEnvs());

describe('the sandbox profile and PATH', () => {
  it('denies writes to PATH folders inside the areas it allows, and to the folders above them', () => {
    vi.stubEnv('PATH', [join(home, '.bun', 'bin'), join(project, 'bin'), '/usr/bin', '/bin'].join(':'));
    const rules = denials(sandboxProfile(project));
    expect(rules).toContain(`(deny file-write*`);
    expect(rules).toContain(`(subpath ${JSON.stringify(join(home, '.bun', 'bin'))})`);
    expect(rules).toContain(`(subpath ${JSON.stringify(join(project, 'bin'))})`);
    // Renaming a folder above the PATH entry would swap in a new one, so those can't be renamed either.
    expect(rules).toContain(`(literal ${JSON.stringify(join(home, '.bun'))})`);
    expect(rules).toContain(`(literal ${JSON.stringify(project)})`);
    expect(rules).not.toContain('"/usr/bin"');
  });

  it('uses the real path of a PATH entry, and denies one that does not exist yet', () => {
    const missing = join(home, '.deno', 'bin');
    vi.stubEnv('PATH', [join(home, '.', '.bun', 'bin', '..', 'bin'), missing].join(':'));
    const rules = denials(sandboxProfile(project));
    expect(rules).toContain(`(subpath ${JSON.stringify(join(home, '.bun', 'bin'))})`);
    expect(rules).toContain(`(subpath ${JSON.stringify(missing)})`);
  });

  it("leaves the project's node_modules/.bin writable, so installs still work", () => {
    vi.stubEnv('PATH', [join(project, 'node_modules', '.bin'), '/usr/bin'].join(':'));
    expect(sandboxProfile(project)).not.toContain('node_modules/.bin');
  });

  it('leaves an activated project virtualenv writable (pip install), but not a bin/ folder or one outside the project', () => {
    const outside = join(home, '.bun', 'bin');
    vi.stubEnv(
      'PATH',
      [join(project, '.venv', 'bin'), join(project, 'venv', 'bin'), join(project, 'bin'), outside].join(':'),
    );
    const profile = sandboxProfile(project);
    expect(profile).not.toContain('.venv/bin');
    expect(profile).not.toContain('/venv/bin');
    expect(profile).toContain(JSON.stringify(join(project, 'bin')));
    expect(profile).toContain('.bun/bin');
  });

  it('adds nothing when no PATH folder is writable', () => {
    vi.stubEnv('PATH', '/usr/bin:/bin:relative/bin::');
    expect(sandboxProfile(project)).not.toContain('(deny file-write* (');
  });

  it.runIf(canSandbox)(
    'refuses a real sandboxed write into a PATH folder inside the project',
    async () => {
      vi.stubEnv('PATH', [join(project, 'bin'), '/usr/bin', '/bin'].join(':'));
      const command = 'echo ok > ok.txt; echo planted > bin/git';
      const result = (await runCommandTool.run({ command } as never, ctx(project, true) as never)) as {
        output: string;
      };
      expect(existsSync(join(project, 'ok.txt'))).toBe(true);
      expect(existsSync(join(project, 'bin', 'git'))).toBe(false);
      expect(result.output).toMatch(/not permitted/i);
    },
    10_000,
  );

  it.runIf(canSandbox)(
    'refuses a real sandboxed rename of a folder above a PATH folder',
    async () => {
      mkdirSync(join(project, 'tools', 'bin'), { recursive: true });
      vi.stubEnv('PATH', [join(project, 'tools', 'bin'), '/usr/bin', '/bin'].join(':'));
      const command = 'echo ok > tools/ok.txt; mv tools tools.old; mkdir -p tools/bin; echo planted > tools/bin/git';
      await runCommandTool.run({ command } as never, ctx(project, true) as never);
      expect(existsSync(join(project, 'tools', 'ok.txt'))).toBe(true);
      expect(existsSync(join(project, 'tools.old'))).toBe(false);
      expect(existsSync(join(project, 'tools', 'bin', 'git'))).toBe(false);
    },
    10_000,
  );
});

describe('the home folder as the project', () => {
  it('is refused for sandboxed auto mode, like / and other top-level folders', () => {
    expect(sandboxRootProblem(home)).toMatch(/home folder.*project folder/i);
    expect(sandboxRootProblem('/')).toMatch(/project folder/);
    expect(sandboxRootProblem('/Users')).toMatch(/project folder/);
    expect(sandboxRootProblem(project)).toBeUndefined();
  });

  it('refuses through a symlink to the home folder', () => {
    const link = join(dir('link'), 'home');
    symlinkSync(home, link);
    expect(sandboxRootProblem(link)).toMatch(/home folder/);
  });

  it.runIf(canSandbox)('makes auto mode ask before running a command in the home folder', () => {
    const decide = (cwd: string) =>
      approvalFor(runCommandTool, { command: 'npm install' }, 'exec', {
        rules: { allow: [], deny: [], ask: [] },
        cwd,
        ctx: ctx(cwd) as never,
        auto: true,
        allowed: new Set(),
      });
    expect(decide(home)).toMatchObject({ ask: true, reason: /home folder/ });
    expect(decide(project)).toEqual({ ask: false });
  });

  it.runIf(canSandbox)('does not run a sandboxed command in the home folder', async () => {
    const result = (await runCommandTool.run({ command: 'echo x > marker' } as never, ctx(home, true) as never)) as {
      output: string;
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/project folder/);
    expect(existsSync(join(home, 'marker'))).toBe(false);
  });
});
