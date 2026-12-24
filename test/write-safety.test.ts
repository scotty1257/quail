import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approvalFor } from '../src/agent/session';
import { codeNavTool } from '../src/tools/code';
import { editFileTool, undoLast, writeFileTool } from '../src/tools/edit';
import { grepTool, listDirTool, readFileTool, secretPathReason } from '../src/tools/fs';
import { stubHome, tempDir, toolCtx } from './helpers';

// Temp dirs live under /var/folders on macOS, itself a symlink to /private/var: every test here also checks that
// the project root and the target are compared by their real paths on both sides.
const ask = (tool: { alwaysAsk?: (a: never, c: never) => string | undefined }, args: object, cwd: string) =>
  tool.alwaysAsk?.(args as never, toolCtx(cwd) as never);
type Result = { output: string; isError?: boolean };
const run = async (tool: { run: (a: never, c: never) => Promise<unknown> }, args: object, cwd: string) =>
  (await tool.run(args as never, toolCtx(cwd) as never)) as Result;

let home: string;
beforeEach(() => {
  // Every path helper reads HOME and QUAIL_CONFIG_DIR when it's called, so nothing here touches the real ones.
  home = tempDir('home');
  stubHome(home);
});
afterEach(() => vi.unstubAllEnvs());

describe('writes that always ask', () => {
  it('asks for a write through a committed symlink that leads out of the project', () => {
    const proj = tempDir('proj');
    const outside = tempDir('outside');
    symlinkSync(outside, join(proj, 'docs'));
    for (const tool of [writeFileTool, editFileTool])
      expect(ask(tool, { path: 'docs/authorized_keys', content: 'ssh-ed25519 AAAA' }, proj)).toMatch(
        /outside the project.*docs\/authorized_keys.*symlink/,
      );
  });

  it('asks for a dangling symlink that points out of the project', () => {
    const proj = tempDir('proj');
    const outside = tempDir('outside');
    symlinkSync(join(outside, 'not-yet.txt'), join(proj, 'link.txt'));
    expect(ask(writeFileTool, { path: 'link.txt', content: 'x' }, proj)).toMatch(/outside the project/);
  });

  it('asks before writing files that run later: git hooks and config, .quail settings, .envrc, husky hooks', () => {
    const proj = tempDir('proj');
    mkdirSync(join(proj, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(proj, '.git', 'config'), '[core]\n');
    expect(ask(writeFileTool, { path: '.git/hooks/pre-commit', content: '#!/bin/sh' }, proj)).toMatch(/git hook/);
    expect(ask(editFileTool, { path: '.git/config' }, proj)).toMatch(/git's config/);
    expect(ask(writeFileTool, { path: '.quail/settings.toml', content: '' }, proj)).toMatch(/quail's project settings/);
    for (const path of [
      '.quail/commands/deploy.md',
      '.quail/agents/helper.md',
      '.envrc',
      '.husky/pre-commit',
      '.git/info/attributes',
      '.GIT/hooks/post-checkout', // case-insensitive file systems (macOS) write this to .git/hooks
    ])
      expect(ask(writeFileTool, { path, content: '' }, proj), path).toBeDefined();
  });

  it('asks for protected names deeper in the project: nested clones, workspace husky hooks, any .envrc', () => {
    const proj = tempDir('proj');
    for (const [path, why] of [
      ['vendor/lib/.git/hooks/pre-commit', /git hook/],
      ['vendor/lib/.git/config', /git's config/],
      ['vendor/lib/.GIT/info/attributes', /git's own files/],
      ['packages/x/.husky/pre-commit', /husky hook/],
      ['packages/x/.Husky/pre-push', /husky hook/],
      ['services/api/.envrc', /direnv/],
      ['services/api/.ENVRC', /direnv/],
      ['packages/x/.quail/settings.toml', /quail's project settings/],
    ] as const)
      expect(ask(writeFileTool, { path, content: '' }, proj), path).toMatch(why);
    for (const path of ['vendor/lib/.gitignore', 'src/.envrc.example', 'docs/.github/x.yml', 'a/.gitkeep'])
      expect(ask(writeFileTool, { path, content: '' }, proj), path).toBeUndefined();
  });

  it('asks for a protected path reached through another name for it', () => {
    const proj = tempDir('proj');
    mkdirSync(join(proj, '.git', 'hooks'), { recursive: true });
    symlinkSync('.git', join(proj, 'g'));
    expect(ask(writeFileTool, { path: 'g/hooks/pre-commit', content: '' }, proj)).toMatch(/git hook/);
    expect(ask(writeFileTool, { path: `${proj}/./src/../.git/hooks/pre-push`, content: '' }, proj)).toMatch(/git hook/);
  });

  it("doesn't ask for an ordinary write inside the project", () => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'README.md'), '# hi\n');
    for (const path of ['README.md', 'src/new/deep/file.ts', '.gitignore', '.github/workflows/ci.yml', '.env'])
      expect(ask(writeFileTool, { path, content: '' }, proj), path).toBeUndefined();
    expect(ask(writeFileTool, { path: join(proj, 'abs.ts'), content: '' }, proj)).toBeUndefined();
  });
});

describe('secret files always ask to read', () => {
  it('asks to read ~/.ssh, and reads HOME when called', () => {
    const proj = tempDir('proj');
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_rsa'), 'PRIVATE KEY');
    expect(ask(readFileTool, { path: '~/.ssh/id_rsa' }, proj)).toMatch(/SSH keys/);
    expect(ask(readFileTool, { path: join(home, '.ssh', 'id_rsa') }, proj)).toMatch(/SSH keys/);
    expect(ask(listDirTool, { path: '~/.ssh' }, proj)).toMatch(/SSH keys/);
    expect(ask(grepTool, { pattern: 'KEY', path: '~/.ssh' }, proj)).toMatch(/SSH keys/);
    expect(ask(readFileTool, { path: '~/notes.txt' }, proj)).toBeUndefined();

    const other = tempDir('home2');
    vi.stubEnv('HOME', other);
    expect(secretPathReason(join(other, '.ssh', 'id_ed25519'), proj)).toMatch(/SSH keys/);
  });

  it('asks for every well-known secret location, even ones that do not exist yet', () => {
    const proj = tempDir('proj');
    for (const path of [
      '~/.aws/credentials',
      '~/.gnupg/private-keys-v1.d/x.key',
      '~/.kube/config',
      '~/.docker/config.json',
      '~/.netrc',
      '~/.npmrc',
      '~/.pypirc',
      '~/.SSH/id_rsa',
    ])
      expect(ask(readFileTool, { path }, proj), path).toBeDefined();
    expect(ask(readFileTool, { path: '~/.docker/daemon.json' }, proj)).toBeUndefined();
  });

  // Shell startup files are where people export API keys; a model once read ~/.zshrc looking for one.
  it('asks to read shell startup files, which often export API keys', () => {
    const proj = tempDir('proj');
    writeFileSync(join(home, '.zshrc'), 'export NVIDIA_API_KEY=secret\n');
    for (const path of [
      '~/.zshrc',
      '~/.zshenv',
      '~/.zprofile',
      '~/.bashrc',
      '~/.bash_profile',
      '~/.profile',
      '~/.config/fish/config.fish',
      join(home, '.ZSHRC'),
    ])
      expect(ask(readFileTool, { path }, proj), path).toMatch(/shell startup commands/);
    writeFileSync(join(proj, 'index.ts'), 'export {};\n');
    for (const path of ['index.ts', '~/.profile.d/x.sh', '~/.config/fish/functions/x.fish'])
      expect(ask(readFileTool, { path }, proj), path).toBeUndefined();
  });

  it("asks for quail's own credentials.json", () => {
    const proj = tempDir('proj');
    const path = join(home, '.config', 'quail', 'credentials.json');
    expect(ask(readFileTool, { path }, proj)).toMatch(/~\/\.config\/quail\/credentials\.json.*API keys/);
  });

  it('asks for .env files outside the project, not the project’s own', () => {
    const proj = tempDir('proj');
    const outside = tempDir('outside');
    writeFileSync(join(outside, '.env'), 'TOKEN=1');
    expect(ask(readFileTool, { path: join(outside, '.env') }, proj)).toMatch(/\.env/);
    expect(ask(readFileTool, { path: join(outside, '.env.production') }, proj)).toBeDefined();
    expect(ask(readFileTool, { path: '.env' }, proj)).toBeUndefined();
    expect(ask(readFileTool, { path: '.env.local' }, proj)).toBeUndefined();
  });

  it('follows symlinks to the secret, and asks to search a folder that holds one', () => {
    const proj = tempDir('proj');
    mkdirSync(join(home, '.ssh'));
    symlinkSync(join(home, '.ssh'), join(proj, 'keys'));
    expect(ask(readFileTool, { path: 'keys/id_rsa' }, proj)).toMatch(/SSH keys/);
    expect(ask(grepTool, { pattern: 'BEGIN', path: '~', glob: '**' }, proj)).toMatch(/SSH keys/);
    expect(ask(grepTool, { pattern: 'x' }, proj)).toBeUndefined();
  });

  it('asks before code_nav reads a secret file', () => {
    const proj = tempDir('proj');
    mkdirSync(join(home, '.ssh'));
    expect(ask(codeNavTool, { action: 'outline', path: '~/.ssh/id_rsa' }, proj)).toMatch(/SSH keys/);
    expect(ask(codeNavTool, { action: 'diagnostics', path: join(home, '.aws', 'credentials') }, proj)).toMatch(/AWS/);
    expect(ask(codeNavTool, { action: 'outline', path: 'src/a.ts' }, proj)).toBeUndefined();
    expect(ask(codeNavTool, { action: 'definition', symbol: 'foo' }, proj)).toBeUndefined();
  });

  it('asks when a list_dir pattern reaches out of the listed folder or into a secret one', () => {
    const proj = tempDir('proj');
    mkdirSync(join(home, '.ssh'));
    for (const pattern of ['../../.ssh/*', '**/../../*', '{..,src}/*', '/etc/*', `${home}/.ssh/*`])
      expect(ask(listDirTool, { pattern }, proj), pattern).toMatch(/outside|SSH/);
    expect(ask(listDirTool, { path: '~', pattern: '.ssh/*' }, proj)).toMatch(/SSH keys/);
    expect(ask(listDirTool, { path: '~', pattern: '.SSH/id_*' }, proj)).toMatch(/SSH keys/);
    for (const pattern of ['**/*.ts', 'src/*.{ts,tsx}', '*.md'])
      expect(ask(listDirTool, { pattern }, proj), pattern).toBeUndefined();
  });

  it('asks when a list_dir glob listed from a folder that holds a secret one could match it', () => {
    const proj = tempDir('proj');
    mkdirSync(join(home, '.ssh'));
    for (const pattern of ['.s*h/*', '.ss[h]/*', '{.ssh,x}/*', '.?ssh/*', '.*/*', '**/*'])
      expect(ask(listDirTool, { path: '~', pattern }, proj), pattern).toMatch(/SSH keys/);
    expect(ask(listDirTool, { path: '~/notes', pattern: '**/*' }, proj)).toBeUndefined();
  });

  // Node's glob reads a backslash as a slash on every system.
  it('asks when a backslash in a list_dir glob leads to a secret folder', () => {
    const proj = join(home, 'proj');
    mkdirSync(proj);
    for (const p of ['.ssh', '.config/gh']) mkdirSync(join(home, p), { recursive: true });
    symlinkSync(join(home, '.ssh'), join(proj, 'link'));
    for (const pattern of ['.config\\gh/*', '.confi[g]\\gh/*', 'proj\\link/*', '{x,.config\\gh}/*', '.\\.ssh/*'])
      expect(ask(listDirTool, { path: '~', pattern }, proj), pattern).toMatch(/holds your|contains ~/);
    expect(ask(listDirTool, { pattern: 'src\\[id\\]/*' }, proj)).toBeUndefined();
  });

  it('leaves out what a list_dir glob finds in a secret folder that it did not ask about', async () => {
    const proj = join(home, 'proj');
    mkdirSync(join(proj, 'src'), { recursive: true });
    for (const p of ['.ssh', '.config/gh', 'Documents']) mkdirSync(join(home, p), { recursive: true });
    for (const p of ['.ssh/id_rsa', '.config/gh/hosts.yml', 'proj/src/a.ts']) writeFileSync(join(home, p), 'x');
    symlinkSync(join(home, '.ssh'), join(proj, 'link'));
    const left = '\n(1 match left out: in a folder that holds secrets. Give that folder as path to ask for it.)';
    for (const [pattern, shown] of [
      ['Documents/[.-.][.-.]/.ssh/*', 'No matches.'],
      ['proj/lin[k-k]/*', 'No matches.'],
      ['proj/{src,lin[k-k]}/*', 'proj/src/a.ts'],
    ]) {
      expect(ask(listDirTool, { path: '~', pattern }, proj), pattern).toBeUndefined();
      expect((await run(listDirTool, { path: '~', pattern }, proj)).output, pattern).toBe(shown + left);
    }
    // Asked about one secret folder only.
    const one = { path: '~', pattern: '{.config/gh,Documents/[.-.][.-.]/.ssh}/*' };
    expect(ask(listDirTool, one, proj)).toMatch(/holds your/);
    expect((await run(listDirTool, one, proj)).output).toBe(`.config/gh/hosts.yml${left}`);
  });

  it('names every secret folder that a yes lets list_dir and grep show', async () => {
    const proj = join(home, 'proj');
    mkdirSync(proj);
    for (const p of ['.ssh', '.aws', '.config/gh']) mkdirSync(join(home, p), { recursive: true });
    for (const p of ['.ssh/id_rsa', '.config/gh/hosts.yml']) writeFileSync(join(home, p), 'x');
    for (const pattern of ['.ssh/*,.config/gh/*', '{.ssh,.config/gh}/*']) {
      const question = ask(listDirTool, { path: '~', pattern }, proj);
      expect(question, pattern).toContain('~/.ssh holds your SSH keys');
      expect(question, pattern).toContain('~/.config/gh holds your GitHub CLI token');
      const { output } = await run(listDirTool, { path: '~', pattern }, proj);
      expect(output, pattern).toBe('.config/gh/hosts.yml\n.ssh/id_rsa');
    }
    const inHome = '~ contains ~/.ssh, which holds your SSH keys, and also ~/.aws, ~/.config/gh';
    expect(ask(listDirTool, { path: '~', pattern: '.c*/gh/*' }, proj)).toBe(inHome);
    expect(ask(grepTool, { path: '~', pattern: 'x' }, proj)).toBe(inHome);
  });

  it('lists what it asked about in a secret folder, and the name of a link to one', async () => {
    const proj = join(home, 'proj');
    mkdirSync(proj);
    for (const p of ['.ssh', 'Documents']) mkdirSync(join(home, p));
    writeFileSync(join(home, '.ssh', 'id_rsa'), 'x');
    symlinkSync(join(home, '.ssh'), join(proj, 'link'));
    for (const args of [
      { path: '~/.ssh', pattern: '*' },
      ...['.ssh/*', '.s*h/*', '{.ssh,x}/*', '.\\.ssh/*', 'Documents/../.ssh/*', 'proj/link/*', `${home}/.ssh/*`].map(
        (pattern) => ({ path: '~', pattern }),
      ),
    ]) {
      expect(ask(listDirTool, args, proj), args.pattern).toBeTruthy();
      expect((await run(listDirTool, args, proj)).output, args.pattern).toMatch(/^\S*id_rsa$/);
    }
    expect((await run(listDirTool, { path: '~', pattern: 'proj/*' }, proj)).output).toBe('proj/link');
  });

  it("doesn't list files a glob reaches through a symlink that leads out of the folder", async () => {
    const proj = tempDir('proj');
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_rsa'), 'PRIVATE KEY');
    symlinkSync(join(home, '.ssh'), join(proj, 'docs'));
    mkdirSync(join(proj, 'src'));
    writeFileSync(join(proj, 'src', 'a.ts'), '');
    symlinkSync('src', join(proj, 'lib')); // a link that stays inside is fine
    expect(ask(listDirTool, { pattern: 'docs/*' }, proj)).toMatch(/SSH keys/);
    for (const pattern of ['{docs,x}/*', 'doc[s]/*', '{docs,src,lib}/*']) {
      const r = await run(listDirTool, { pattern }, proj);
      expect(r.output, pattern).not.toMatch(/id_rsa/);
    }
    const mixed = await run(listDirTool, { pattern: '{docs,src,lib}/*' }, proj);
    expect(mixed.output).toMatch(/src\/a\.ts/);
    expect(mixed.output).toMatch(/lib\/a\.ts/);
    expect(mixed.output).toMatch(/symlink/);
  });

  it('asks to write a secret file even when the project is the home folder', () => {
    mkdirSync(join(home, '.ssh'));
    expect(ask(writeFileTool, { path: '.ssh/authorized_keys', content: 'ssh-ed25519 AAAA' }, home)).toMatch(/SSH keys/);
  });
});

describe('grep', () => {
  // Before: rg read "--watch" as one of its flags and failed, and "--pre=…" (a flag that runs a program on every
  // file) made it take the search path as the regex and wait on stdin until interrupted.
  it('searches for a pattern that starts with a dash instead of reading it as an rg flag', async () => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'cli.ts'), "if (flag === '--watch') watch();\n");
    const found = await run(grepTool, { pattern: '--watch' }, proj);
    expect(found.isError).toBeFalsy();
    expect(found.output).toMatch(/cli\.ts:1:/);

    const scripts = tempDir('scripts');
    const sentinel = join(scripts, 'ran');
    const script = join(scripts, 'pre.sh');
    writeFileSync(script, `#!/bin/sh\ntouch '${sentinel}'\ncat "$1"\n`);
    chmodSync(script, 0o755);
    expect((await run(grepTool, { pattern: `--pre=${script}` }, proj)).output).toMatch(/^No matches\./);
    await run(grepTool, { pattern: 'watch', glob: `--pre=${script}` }, proj);
    expect(existsSync(sentinel)).toBe(false);
  }, 3000);
});

describe('/undo', () => {
  it('refuses to undo over changes made after the edit, and leaves the file alone', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await run(editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }, proj);
    writeFileSync(file, 'three\n'); // saved in the user's editor
    const r = await undoLast('');
    expect(r).toMatchObject({ ok: false });
    expect(r && !r.ok && r.reason).toMatch(/changed/);
    expect(r?.path).toMatch(/a\.txt$/);
    expect(readFileSync(file, 'utf8')).toBe('three\n');
  });

  it('refuses to delete a file quail created when it has been edited since', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'new.txt');
    await run(writeFileTool, { path: 'new.txt', content: 'hi\n' }, proj);
    writeFileSync(file, 'hi, and my notes\n');
    const r = await undoLast('');
    expect(r).toMatchObject({ ok: false });
    expect(readFileSync(file, 'utf8')).toBe('hi, and my notes\n');
  });

  it('reverts the last edit, and deletes a created file, when nothing changed since', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    await run(editFileTool, { path: 'a.txt', old_string: 'one', new_string: 'two' }, proj);
    expect(await undoLast('')).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('one\n');

    await run(writeFileTool, { path: 'b.txt', content: 'new\n' }, proj);
    expect(await undoLast('')).toMatchObject({ ok: true });
    expect(existsSync(join(proj, 'b.txt'))).toBe(false);
  });
});

describe('text encodings', () => {
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

  it('refuses to edit or overwrite a Latin-1 file instead of mangling it', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'menu.txt');
    const bytes = Buffer.from('café = 1\n', 'latin1');
    writeFileSync(file, bytes);
    const edit = await run(editFileTool, { path: 'menu.txt', old_string: '= 1', new_string: '= 2' }, proj);
    expect(edit.isError).toBe(true);
    expect(edit.output).toMatch(/UTF-8/);
    const write = await run(writeFileTool, { path: 'menu.txt', content: 'café = 2\n' }, proj);
    expect(write.isError).toBe(true);
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });

  it('refuses to edit a file with NUL bytes', async () => {
    const proj = tempDir('proj');
    const bytes = Buffer.from('abc\u0000def\n', 'utf8');
    writeFileSync(join(proj, 'blob.bin'), bytes);
    const r = await run(editFileTool, { path: 'blob.bin', old_string: 'abc', new_string: 'xyz' }, proj);
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/binary/);
    expect(readFileSync(join(proj, 'blob.bin')).equals(bytes)).toBe(true);
  });

  it('keeps a UTF-8 byte order mark through edits, rewrites and undo', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.cs');
    const original = Buffer.concat([BOM, Buffer.from('int a = 1;\n')]);
    writeFileSync(file, original);

    await run(editFileTool, { path: 'a.cs', old_string: 'int a = 1;', new_string: 'int a = 2;' }, proj);
    expect(readFileSync(file).equals(Buffer.concat([BOM, Buffer.from('int a = 2;\n')]))).toBe(true);

    await run(writeFileTool, { path: 'a.cs', content: 'int b = 3;\n' }, proj);
    expect(readFileSync(file).equals(Buffer.concat([BOM, Buffer.from('int b = 3;\n')]))).toBe(true);

    await undoLast('');
    await undoLast('');
    expect(readFileSync(file).equals(original)).toBe(true);
  });

  it("doesn't double the BOM when write_file content for a BOM file starts with one", async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'a.cs');
    writeFileSync(file, Buffer.concat([BOM, Buffer.from('int a = 1;\n')]));
    await run(writeFileTool, { path: 'a.cs', content: '\uFEFFint b = 2;\n' }, proj);
    expect(readFileSync(file).equals(Buffer.concat([BOM, Buffer.from('int b = 2;\n')]))).toBe(true);
    await run(writeFileTool, { path: 'new.txt', content: '\uFEFFhi\n' }, proj); // a new file keeps what it was given
    expect(readFileSync(join(proj, 'new.txt')).equals(Buffer.concat([BOM, Buffer.from('hi\n')]))).toBe(true);
  });

  it('keeps both byte order marks of a file that starts with two', async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'twice.txt');
    writeFileSync(file, Buffer.concat([BOM, BOM, Buffer.from('a = 1\n')]));
    await run(editFileTool, { path: 'twice.txt', old_string: 'a = 1', new_string: 'a = 2' }, proj);
    expect(readFileSync(file).equals(Buffer.concat([BOM, BOM, Buffer.from('a = 2\n')]))).toBe(true);
  });
});

describe('the approval decision', () => {
  type Options = {
    rules?: Partial<Record<'allow' | 'deny' | 'ask', string[]>>;
    auto?: boolean;
    allowed?: string[];
    autoApproveNetwork?: boolean;
  };
  const decisionFor = (
    tool: Parameters<typeof approvalFor>[0],
    risk: Parameters<typeof approvalFor>[2],
    args: object,
    cwd: string,
    o: Options = {},
  ) =>
    approvalFor(tool, args as Record<string, unknown>, risk, {
      rules: { allow: [], deny: [], ask: [], ...o.rules },
      cwd,
      ctx: toolCtx(cwd) as never,
      auto: o.auto ?? false,
      allowed: new Set(o.allowed),
      autoApproveNetwork: o.autoApproveNetwork ?? false,
    });
  const decision = (args: object, cwd: string, o: Options = {}) => decisionFor(writeFileTool, 'write', args, cwd, o);

  it('asks for a protected write even under an allow rule and in auto mode', () => {
    const proj = tempDir('proj');
    const hook = { path: '.git/hooks/pre-commit', content: '#!/bin/sh' };
    const allowAll = { allow: ['write_file(**)', 'write_file'] };
    expect(decision(hook, proj, { rules: allowAll, auto: true })).toMatchObject({ ask: true, reason: /git hook/ });
    expect(decision({ path: 'src/a.ts', content: '' }, proj, { rules: allowAll })).toEqual({ ask: false });
    expect(decision({ path: 'src/a.ts', content: '' }, proj, { auto: true })).toEqual({ ask: false });
    expect(decision({ path: 'src/a.ts', content: '' }, proj)).toEqual({ ask: true });
  });

  it('lets a deny rule win over the protected-path question', () => {
    const proj = tempDir('proj');
    const r = decision({ path: '.git/hooks/pre-commit', content: '' }, proj, {
      rules: { deny: ['write_file(.git/**)'] },
    });
    expect(r.ask).toBe(false);
    expect(r.deny).toBeDefined();
  });

  it('asks under an ask rule, even in auto mode', () => {
    const proj = tempDir('proj');
    const r = decision({ path: 'src/a.ts', content: '' }, proj, { rules: { ask: ['write_file(src/**)'] }, auto: true });
    expect(r).toMatchObject({ ask: true, reason: /"ask" rule/ });
  });

  it('asks to read a secret file even under an allow rule and in auto mode', () => {
    const proj = tempDir('proj');
    mkdirSync(join(home, '.ssh'));
    const read = (path: string) =>
      decisionFor(readFileTool, 'safe', { path }, proj, { rules: { allow: ['read_file'] }, auto: true });
    expect(read('~/.ssh/id_rsa')).toMatchObject({ ask: true, reason: /SSH keys/ });
    expect(read('README.md')).toEqual({ ask: false });
  });

  it('asks for network tools unless autoApproveNetwork is on or the tool was allowed, whatever auto mode says', () => {
    const proj = tempDir('proj');
    const fetchTool = { name: 'fetch_url' } as Parameters<typeof approvalFor>[0];
    const net = (o: Options) => decisionFor(fetchTool, 'network', { url: 'https://example.com' }, proj, o);
    expect(net({})).toEqual({ ask: true });
    expect(net({ auto: true })).toEqual({ ask: true });
    expect(net({ autoApproveNetwork: true })).toEqual({ ask: false });
    expect(net({ allowed: ['fetch_url'] })).toEqual({ ask: false });
    expect(net({ rules: { allow: ['fetch_url'] } })).toEqual({ ask: false });
  });
});

describe('atomic writes', () => {
  // Root passes every permission check, so a read-only file or folder doesn't refuse it.
  const asRoot = process.getuid?.() === 0;

  it('writes through an in-project symlink to its target and keeps the link', async () => {
    const proj = tempDir('proj');
    writeFileSync(join(proj, 'real.md'), 'one\n');
    symlinkSync('real.md', join(proj, 'alias.md'));
    const r = await run(editFileTool, { path: 'alias.md', old_string: 'one', new_string: 'two' }, proj);
    expect(r.isError).toBeFalsy();
    expect(lstatSync(join(proj, 'alias.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(proj, 'real.md'), 'utf8')).toBe('two\n');
  });

  it.skipIf(asRoot)("doesn't replace a read-only file, and says so in the tool result", async () => {
    const proj = tempDir('proj');
    const file = join(proj, 'locked.txt');
    writeFileSync(file, 'one\n');
    chmodSync(file, 0o444);
    const edit = await run(editFileTool, { path: 'locked.txt', old_string: 'one', new_string: 'two' }, proj);
    expect(edit.isError).toBe(true);
    expect(edit.output).toMatch(/locked\.txt.*read-only/);
    const write = await run(writeFileTool, { path: 'locked.txt', content: 'two\n' }, proj);
    expect(write.isError).toBe(true);
    expect(write.output).toMatch(/locked\.txt/);
    expect(readFileSync(file, 'utf8')).toBe('one\n');
    expect(readdirSync(proj)).toEqual(['locked.txt']);
  });

  it.skipIf(asRoot)('edits a writable file in a folder it cannot create files in, keeping its mode', async () => {
    const proj = tempDir('proj');
    const sub = join(proj, 'sealed');
    mkdirSync(sub);
    const script = join(sub, 'run.sh');
    writeFileSync(script, 'echo one\n');
    chmodSync(script, 0o750);
    chmodSync(sub, 0o555);
    try {
      const r = await run(editFileTool, { path: 'sealed/run.sh', old_string: 'one', new_string: 'two' }, proj);
      expect(r.isError).toBeFalsy();
      expect(readFileSync(script, 'utf8')).toBe('echo two\n');
      expect(statSync(script).mode & 0o777).toBe(0o750);
      expect(readdirSync(sub)).toEqual(['run.sh']);
      const created = await run(writeFileTool, { path: 'sealed/new.txt', content: 'x' }, proj);
      expect(created.isError).toBe(true);
      expect(created.output).toMatch(/sealed\/new\.txt/);
    } finally {
      chmodSync(sub, 0o755);
    }
  });

  it('keeps the file mode and leaves no temp files behind', async () => {
    const proj = tempDir('proj');
    const script = join(proj, 'run.sh');
    writeFileSync(script, '#!/bin/sh\necho one\n');
    chmodSync(script, 0o755);
    await run(editFileTool, { path: 'run.sh', old_string: 'echo one', new_string: 'echo two' }, proj);
    expect(statSync(script).mode & 0o777).toBe(0o755);
    expect(readFileSync(script, 'utf8')).toBe('#!/bin/sh\necho two\n');
    expect(readdirSync(proj)).toEqual(['run.sh']);
  });
});
