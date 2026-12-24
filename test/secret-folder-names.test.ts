import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listDirTool } from '../src/tools/fs';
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
