import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneProject, listProjects, projectName, removeProject } from '../src/engine/workspace';
import { projectsDir } from '../src/paths';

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
    await expect(removeProject('busy', (p) => p === realpathSync(path))).rejects.toThrow(
      'A conversation in busy is working or waiting for an answer. Stop it or answer it, then remove the project.',
    );
    expect(existsSync(path)).toBe(true);
  });
});

describe('a failed clone', () => {
  it('says why git failed, with no command line and no credentials', async () => {
    const { cloneFailure, stripUrlCredentials } = await import('../src/engine/workspace');
    const e = Object.assign(new Error('Command failed: git -c protocol.allow=never clone -- https://x/y.git /p'), {
      stderr: "fatal: unable to access 'https://tok123@host.example/y.git/': Failed to connect\n",
    });
    const message = cloneFailure(e, 'https://host.example/y.git');
    expect(message).toContain("fatal: unable to access 'https://host.example/y.git/': Failed to connect");
    expect(message).not.toContain('tok123');
    expect(message).not.toContain('protocol.allow');
    const auth = cloneFailure(
      Object.assign(new Error('x'), {
        stderr: "remote: Invalid\nfatal: Authentication failed for 'https://h/r.git/'\n",
      }),
      'https://h/r.git',
    );
    expect(auth).toMatch(/^fatal: Authentication failed.*GITHUB_TOKEN/);
    expect(cloneFailure(Object.assign(new Error('x'), { killed: true }), 'https://h/r.git')).toMatch(/too long/);
    expect(cloneFailure(new Error('Command failed: git clone'), 'https://u:p@h/r.git')).not.toContain('u:p');
    expect(stripUrlCredentials('see https://u:p@h/r and http://h/s')).toBe('see https://h/r and http://h/s');
  });

  it('strips up to the last @ of the authority, the query and fragment, and absolute paths', async () => {
    const { stripUrlCredentials } = await import('../src/engine/workspace');
    expect(stripUrlCredentials('at https://user:p@ss@host.example/r.git')).toBe('at https://host.example/r.git');
    expect(stripUrlCredentials('at https://user:p%2Fss@host.example/r.git')).toBe('at https://host.example/r.git');
    expect(stripUrlCredentials('see https://h/r.git?token=abc#frag now')).toBe('see https://h/r.git now');
    expect(stripUrlCredentials("fatal: could not create work tree dir '/data/projects/site': Permission denied")).toBe(
      "fatal: could not create work tree dir 'site': Permission denied",
    );
  });
});
