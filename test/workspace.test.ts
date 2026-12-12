import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectsDir } from '../src/paths';
import { cloneProject, listProjects, projectName, removeProject } from '../src/workspace';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });

/** A bare repository with one commit on main, as a file:// URL. */
function bareRepo(): string {
  const work = mkdtempSync(join(tmpdir(), 'quail-ws-src-'));
  git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'README.md'), '# hello\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'first');
  const bare = join(mkdtempSync(join(tmpdir(), 'quail-ws-bare-')), 'demo.git');
  execFileSync('git', ['clone', '-q', '--bare', work, bare]);
  return `file://${bare}`;
}

beforeEach(() => {
  vi.stubEnv('QUAIL_PROJECTS_DIR', join(mkdtempSync(join(tmpdir(), 'quail-ws-')), 'projects'));
});

describe('projectName', () => {
  it('derives a name from the URL, or takes a valid one', () => {
    expect(projectName('https://github.com/me/Quail.git')).toBe('quail');
    expect(projectName('https://github.com/me/my repo')).toBe('my-repo');
    expect(projectName('https://github.com/me/x', 'work-copy')).toBe('work-copy');
  });

  it('refuses names with slashes or dots that climb', () => {
    for (const bad of ['../x', 'a/b', '..', '.hidden', 'a\\b', '', 'x'.repeat(65)]) {
      expect(projectName('https://github.com/me/x', bad), bad).toBeUndefined();
    }
    expect(projectName('https://github.com/me/..')).toBeUndefined();
  });
});

describe('cloneProject', () => {
  it('clones and lists', async () => {
    const url = bareRepo();
    const cloned = await cloneProject(url, undefined, undefined, { allowFileUrls: true });
    expect(cloned).toEqual({ name: 'demo', path: join(projectsDir(), 'demo') });
    expect(existsSync(join(cloned.path, 'README.md'))).toBe(true);
    const [listed] = listProjects();
    expect(listed).toMatchObject({ name: 'demo', path: cloned.path, branch: 'main', dirty: false });
    writeFileSync(join(cloned.path, 'new.txt'), 'x');
    expect(listProjects()[0].dirty).toBe(true);
    await expect(cloneProject(url, undefined, undefined, { allowFileUrls: true })).rejects.toThrow(/already/);
  });

  it('refuses ssh, file and option-looking URLs', async () => {
    const bad = [
      'git@github.com:me/x.git',
      'ssh://git@github.com/me/x.git',
      'file:///etc',
      '--upload-pack=touch /tmp/pwned',
      'http://github.com/me/x.git',
      'ext::sh -c touch% /tmp/pwned',
      'https://user:token@github.com/me/x.git',
    ];
    for (const url of bad) await expect(cloneProject(url), url).rejects.toThrow(/https/);
    expect(listProjects()).toEqual([]);
  });
});

describe('removeProject', () => {
  it('removes a project, and says so when there was none', async () => {
    const { path } = await cloneProject(bareRepo(), 'gone', undefined, { allowFileUrls: true });
    expect(await removeProject('gone')).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(await removeProject('gone')).toBe(false);
  });

  it('remove refuses a path that resolves outside projectsDir', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'quail-ws-outside-'));
    writeFileSync(join(outside, 'keep.txt'), 'precious');
    mkdirSync(projectsDir(), { recursive: true });
    symlinkSync(outside, join(projectsDir(), 'evil'));
    await expect(removeProject('evil')).rejects.toThrow(/outside/);
    await expect(removeProject('../x')).rejects.toThrow(/name/);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });

  it('refuses a project a conversation is using', async () => {
    const { path } = await cloneProject(bareRepo(), 'busy', undefined, { allowFileUrls: true });
    await expect(removeProject('busy', (p) => p === realpathSync(path))).rejects.toThrow(/open/);
    expect(existsSync(path)).toBe(true);
  });
});
