import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { grepTool, listDirTool, readFileTool, secretPathReason } from '../src/tools/fs';

// Temp dirs live under /var/folders on macOS, itself a symlink to /private/var: every test here also checks that
// the project root and the target are compared by their real paths on both sides.
const dir = (name: string) => mkdtempSync(join(tmpdir(), `quail-${name}-`));
const ctx = (cwd: string) => ({ cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal });
const ask = (tool: { alwaysAsk?: (a: never, c: never) => string | undefined }, args: object, cwd: string) =>
  tool.alwaysAsk?.(args as never, ctx(cwd) as never);
type Result = { output: string; isError?: boolean };
const run = async (tool: { run: (a: never, c: never) => Promise<unknown> }, args: object, cwd: string) =>
  (await tool.run(args as never, ctx(cwd) as never)) as Result;

let home: string;
beforeEach(() => {
  // Every path helper reads HOME and QUAIL_CONFIG_DIR when it's called, so nothing here touches the real ones.
  home = dir('home');
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
});
afterEach(() => vi.unstubAllEnvs());

describe('writes that always ask', () => {
  it('asks for a write through a committed symlink that leads out of the project', () => {
    const proj = dir('proj');
    const outside = dir('outside');
    symlinkSync(outside, join(proj, 'docs'));
    for (const tool of [writeFileTool, editFileTool])
      expect(ask(tool, { path: 'docs/authorized_keys', content: 'ssh-ed25519 AAAA' }, proj)).toMatch(
        /outside the project.*docs\/authorized_keys.*symlink/,
      );
  });

  it('asks for a dangling symlink that points out of the project', () => {
    const proj = dir('proj');
    const outside = dir('outside');
    symlinkSync(join(outside, 'not-yet.txt'), join(proj, 'link.txt'));
    expect(ask(writeFileTool, { path: 'link.txt', content: 'x' }, proj)).toMatch(/outside the project/);
  });

  it('asks before writing files that run later: git hooks and config, .quail settings, .envrc, husky hooks', () => {
    const proj = dir('proj');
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

  it('asks for a protected path reached through another name for it', () => {
    const proj = dir('proj');
    mkdirSync(join(proj, '.git', 'hooks'), { recursive: true });
    symlinkSync('.git', join(proj, 'g'));
    expect(ask(writeFileTool, { path: 'g/hooks/pre-commit', content: '' }, proj)).toMatch(/git hook/);
    expect(ask(writeFileTool, { path: `${proj}/./src/../.git/hooks/pre-push`, content: '' }, proj)).toMatch(/git hook/);
  });

  it("doesn't ask for an ordinary write inside the project", () => {
    const proj = dir('proj');
    writeFileSync(join(proj, 'README.md'), '# hi\n');
    for (const path of ['README.md', 'src/new/deep/file.ts', '.gitignore', '.github/workflows/ci.yml', '.env'])
      expect(ask(writeFileTool, { path, content: '' }, proj), path).toBeUndefined();
    expect(ask(writeFileTool, { path: join(proj, 'abs.ts'), content: '' }, proj)).toBeUndefined();
  });
});

describe('secret files always ask to read', () => {
  it('asks to read ~/.ssh, and reads HOME when called', () => {
    const proj = dir('proj');
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_rsa'), 'PRIVATE KEY');
    expect(ask(readFileTool, { path: '~/.ssh/id_rsa' }, proj)).toMatch(/SSH keys/);
    expect(ask(readFileTool, { path: join(home, '.ssh', 'id_rsa') }, proj)).toMatch(/SSH keys/);
    expect(ask(listDirTool, { path: '~/.ssh' }, proj)).toMatch(/SSH keys/);
    expect(ask(grepTool, { pattern: 'KEY', path: '~/.ssh' }, proj)).toMatch(/SSH keys/);
    expect(ask(readFileTool, { path: '~/notes.txt' }, proj)).toBeUndefined();

    const other = dir('home2');
    vi.stubEnv('HOME', other);
    expect(secretPathReason(join(other, '.ssh', 'id_ed25519'), proj)).toMatch(/SSH keys/);
  });

  it('asks for every well-known secret location, even ones that do not exist yet', () => {
    const proj = dir('proj');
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

  it("asks for quail's own credentials.json", () => {
    const proj = dir('proj');
    const path = join(home, '.config', 'quail', 'credentials.json');
    expect(ask(readFileTool, { path }, proj)).toMatch(/~\/\.config\/quail\/credentials\.json.*API keys/);
  });

  it('asks for .env files outside the project, not the project’s own', () => {
    const proj = dir('proj');
    const outside = dir('outside');
    writeFileSync(join(outside, '.env'), 'TOKEN=1');
    expect(ask(readFileTool, { path: join(outside, '.env') }, proj)).toMatch(/\.env/);
    expect(ask(readFileTool, { path: join(outside, '.env.production') }, proj)).toBeDefined();
    expect(ask(readFileTool, { path: '.env' }, proj)).toBeUndefined();
    expect(ask(readFileTool, { path: '.env.local' }, proj)).toBeUndefined();
  });

  it('follows symlinks to the secret, and asks to search a folder that holds one', () => {
    const proj = dir('proj');
    mkdirSync(join(home, '.ssh'));
    symlinkSync(join(home, '.ssh'), join(proj, 'keys'));
    expect(ask(readFileTool, { path: 'keys/id_rsa' }, proj)).toMatch(/SSH keys/);
    expect(ask(grepTool, { pattern: 'BEGIN', path: '~', glob: '**' }, proj)).toMatch(/SSH keys/);
    expect(ask(grepTool, { pattern: 'x' }, proj)).toBeUndefined();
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
    const proj = dir('proj');
    writeFileSync(join(proj, 'cli.ts'), "if (flag === '--watch') watch();\n");
    const found = await run(grepTool, { pattern: '--watch' }, proj);
    expect(found.isError).toBeFalsy();
    expect(found.output).toMatch(/cli\.ts:1:/);

    const scripts = dir('scripts');
    const sentinel = join(scripts, 'ran');
    const script = join(scripts, 'pre.sh');
    writeFileSync(script, `#!/bin/sh\ntouch '${sentinel}'\ncat "$1"\n`);
    chmodSync(script, 0o755);
    expect((await run(grepTool, { pattern: `--pre=${script}` }, proj)).output).toBe('No matches.');
    await run(grepTool, { pattern: 'watch', glob: `--pre=${script}` }, proj);
    expect(existsSync(sentinel)).toBe(false);
  }, 3000);
});
