import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listProjectFiles, projectFiles } from '../src/repo/project';
import { codeNavTool } from '../src/tools/code';
import { grepTool, listDirTool, readFileTool, secretPathReason } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { realTempDir, stubHome, toolCtx } from './helpers';

let home: string;
let proj: string;
beforeEach(() => {
  home = realTempDir('home');
  stubHome(home);
  proj = join(home, 'proj');
  write('.ssh/id_rsa', '.ssh/keys/work', '.config/gh/hosts.yml', '.config/app.toml', 'proj/src/a.ts');
});
afterEach(() => vi.unstubAllEnvs());

function write(...files: string[]) {
  for (const f of files) {
    mkdirSync(dirname(join(home, f)), { recursive: true });
    writeFileSync(join(home, f), 'x\n');
  }
}

type Args = { path?: string; depth?: number };
const ask = (args: Args, cwd = proj) => listDirTool.alwaysAsk?.(args as never, toolCtx(cwd) as never);
const list = async (args: Args, cwd = proj) =>
  ((await listDirTool.run(args as never, toolCtx(cwd) as never)) as ToolResult).output;

const leftOut = (n: string) =>
  `\n(${n} left out: in a folder that holds secrets. Give that folder as path to ask for it.)`;

describe('list_dir on a folder with a secret one in it (#366)', () => {
  it('names the secret folder and leaves out what is in it, without a question', async () => {
    expect(ask({ path: '~' })).toBeUndefined();
    expect(await list({ path: '~' })).toBe(`.config/\n  gh/\n  app.toml\n.ssh/\nproj/\n  src/${leftOut('2 entries')}`);
    expect(await list({ path: '~/.config' })).toBe(`gh/\napp.toml${leftOut('1 entry')}`);
  });

  it('does so however the folder is reached, and at any depth', async () => {
    symlinkSync(home, join(proj, 'up'));
    const args: Args[] = [{ path: '..' }, { path: 'up' }, { path: home }, { path: '~/proj/../' }, { path: '~' }];
    for (const { path } of args)
      for (const depth of [2, 3, 9]) {
        const out = await list({ path, depth });
        expect(out, `${path} ${depth}`).toMatch(/^\.ssh\/$/m);
        expect(out, `${path} ${depth}`).not.toMatch(/id_rsa|keys|work|hosts\.yml/);
        expect(out, `${path} ${depth}`).toContain(leftOut(depth === 2 ? '2 entries' : '3 entries'));
      }
  });

  it('knows the folder by its real path', async () => {
    write('dotfiles/aws/credentials', 'dotfiles/vimrc', '.KUBE/config');
    symlinkSync(join(home, 'dotfiles/aws'), join(home, '.aws'));
    expect(await list({ path: '~/dotfiles' })).toBe(`aws/\nvimrc${leftOut('1 entry')}`);
    expect(await list({ path: '~', depth: 3 })).not.toMatch(/credentials|^ +config$/m);
  });

  it('lists a secret folder whole once it was asked about', async () => {
    expect(ask({ path: '~/.ssh' })).toMatch(/SSH keys/);
    expect(await list({ path: '~/.ssh' })).toBe('keys/\n  work\nid_rsa');
    expect(ask({ path: '~/.ssh/keys' })).toMatch(/SSH keys/);
    expect(await list({ path: '~/.ssh/keys' })).toBe('work');
    expect(ask({}, join(home, '.ssh'))).toMatch(/SSH keys/);
    expect(await list({}, join(home, '.ssh'))).toBe('keys/\n  work\nid_rsa');
  });

  it('says nothing when nothing was left out', async () => {
    mkdirSync(join(home, 'x/.config'), { recursive: true });
    write('x/.ssh/notes', 'x/.config/gh/readme');
    expect(await list({ path: '~', depth: 1 })).toBe('.config/\n.ssh/\nproj/\nx/');
    expect(await list({ path: '~/x' })).toBe('.config/\n  gh/\n.ssh/\n  notes');
    expect(await list({})).toBe('src/\n  a.ts');
  });
});

describe('the list of project files when the project holds a secret folder (#366)', () => {
  const inRepo = () => execFileSync('git', ['init', '-q'], { cwd: home });

  it('names the folder and leaves out what is in it, outside a repository', () => {
    const { paths, covers } = listProjectFiles(home)!;
    expect(paths).toEqual(
      ['.config', '.ssh', 'proj', '.config/app.toml', '.config/gh', 'proj/src', 'proj/src/a.ts'].sort(
        (a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1),
      ),
    );
    expect(['.ssh', '.ssh/id_rsa', '.config/gh/new', '.config/new'].filter(covers)).toEqual(['.ssh', '.config/new']);
  });

  it('leaves out what is in it in a repository, and names a secret file that is in no such folder', () => {
    write('.zshrc');
    inRepo();
    expect(projectFiles(home).sort()).toEqual(['.config/app.toml', '.zshrc', 'proj/src/a.ts']);
  });

  it('leaves it out below a repository that ignores everything, where the project is listed by its own rules', () => {
    inRepo();
    writeFileSync(join(home, '.gitignore'), '*\n');
    symlinkSync(home, join(proj, 'up'));
    expect(projectFiles(proj)).toEqual(['up', 'src/a.ts']); // git names a link and doesn't follow it
    expect(projectFiles(join(home, '.config'))).toEqual(['app.toml']); // and not gh/hosts.yml
  });

  it('leaves it out there too when the disk is listed', () => {
    inRepo();
    writeFileSync(join(home, '.git', 'info', 'exclude'), '*\n');
    symlinkSync(home, join(proj, 'up'));
    const files = projectFiles(proj);
    expect(files).toEqual(expect.arrayContaining(['src/a.ts', 'up/.ssh']));
    expect(files.filter((f) => /id_rsa|work|hosts/.test(f))).toEqual([]);
  });

  it('follows a link in the project only as far as a secret folder', () => {
    symlinkSync(join(home, '.ssh'), join(proj, 'keys'));
    symlinkSync(home, join(proj, 'up'));
    const files = projectFiles(proj);
    expect(files).toEqual(expect.arrayContaining(['keys', 'up/.ssh', 'up/.config/app.toml']));
    expect(files.filter((f) => /id_rsa|work|hosts/.test(f))).toEqual([]);
  });

  it('is whole when the project itself is in a secret folder', () => {
    expect(projectFiles(join(home, '.ssh'))).toEqual(['id_rsa', 'keys', 'keys/work']);
  });

  it('never suggests a file in it for a path that is missing', async () => {
    for (const setUp of [() => {}, inRepo]) {
      setUp();
      const read = (path: string) => readFileTool.run({ path } as never, toolCtx(home) as never) as Promise<ToolResult>;
      expect((await read('id_rsa')).output).toBe('File not found: id_rsa.');
      expect((await read('app.toml')).output).toMatch(/Did you mean: \.config\/app\.toml/);
    }
  });

  it('code_nav leaves out a secret file that uses the name, and says so', async () => {
    writeFileSync(join(home, '.npmrc'), 'auth_name=s3cret\n');
    writeFileSync(join(home, 'use.txt'), 'auth_name is set elsewhere\n');
    symlinkSync(join(home, '.npmrc'), join(home, 'linked.txt'));
    const args = { action: 'references', symbol: 'auth_name', path: 'use.txt' };
    const result = (await codeNavTool.run(args as never, toolCtx(home) as never)) as ToolResult;
    const { output } = result;
    expect(output).toContain('use.txt:1: auth_name is set elsewhere');
    expect(JSON.stringify(result)).not.toContain('s3cret'); // the card is made from the same lines
    expect(output).toMatch(/\n\(2 files left out: in a place that holds secrets\. .*\)$/);
  });
});

describe('a secret folder by its other path on a Mac (#366)', () => {
  const other = (path: string) => `/System/Volumes/Data${realpathSync(home)}/${path}`;

  it('asks as for its usual path', () => {
    expect(secretPathReason(other('.ssh/id_rsa'), proj)).toMatch(/SSH keys/);
    expect(ask({ path: other('.ssh') })).toMatch(/SSH keys/);
    expect(secretPathReason(other('proj/src/a.ts'), proj)).toBeUndefined();
    const search = (path: string) => grepTool.alwaysAsk?.({ pattern: 'x', path } as never, toolCtx(proj) as never);
    for (const path of [other(''), '/System/Volumes/Data', '/System/Volumes', '/System'])
      expect(search(path), path).toMatch(/contains ~\/\.ssh/);
    expect(search('/System/Library')).toBeUndefined();
  });

  it.runIf(process.platform === 'darwin')('leaves out what is in it when a folder above it is listed', async () => {
    expect(await list({ path: other('') })).toBe(await list({ path: '~' }));
  });
});
