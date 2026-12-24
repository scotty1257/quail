import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCliArgs } from '../src/cli/args';
import type { Command } from '../src/cli/commands';
import { memoryCommand } from '../src/cli/memory';
import { sessionsCommand } from '../src/cli/sessions';
import { shellInitCommand } from '../src/cli/shell-init';
import { DEFAULTS } from '../src/config';
import { createWorktree } from '../src/git/worktree';
import * as store from '../src/store/db';
import { tempDir } from './helpers';

class Exit extends Error {}

/** Runs a subcommand as src/cli.tsx does: what it printed on each stream, and its exit code. */
async function run(command: Command, ...words: string[]) {
  let out = '';
  let err = '';
  let code = 0;
  const before = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((s = '') => void (out += `${s}\n`));
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => !!(out += s));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => !!(err += s));
  vi.spyOn(process, 'exit').mockImplementation((c) => {
    code = Number(c ?? 0);
    throw new Exit();
  });
  try {
    await command(DEFAULTS, parseCliArgs(words));
    code = Number(process.exitCode ?? 0);
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
  } finally {
    process.exitCode = before;
    vi.restoreAllMocks();
  }
  return { out, err, code };
}

afterEach(() => vi.unstubAllEnvs());

describe('quail sessions', () => {
  const save = (id: string, title: string) =>
    store.saveSession({ id, mode: 'chat', model: 'm', cwd: '/x', title }, [{ role: 'user', content: title }]);

  it('says there are none yet only when there are none', async () => {
    expect((await run(sessionsCommand, 'sessions')).out).toContain('No sessions yet.');
    expect((await run(sessionsCommand, 'sessions', 'search', 'zebra')).out).toContain('No sessions yet.');
    save('aaaa1111-1', 'quails');
    const { out, code } = await run(sessionsCommand, 'sessions', 'search', 'zebra', 'crossing');
    expect(out).toContain('No sessions mention “zebra crossing”.');
    expect(code).toBe(0);
  });

  it('asks for the words when search is given none, instead of listing everything', async () => {
    const { out, err, code } = await run(sessionsCommand, 'sessions', 'search');
    expect(err).toContain('Usage: quail sessions search <words>');
    expect({ out, code }).toEqual({ out: '', code: 1 });
  });

  it('fails when rm finds nothing to delete, and names what it did not find', async () => {
    const { out, err, code } = await run(sessionsCommand, 'sessions', 'rm', 'nosuchid');
    expect(err).toContain('No session matches nosuchid. quail sessions lists them');
    expect({ out, code }).toEqual({ out: '', code: 1 });
    expect((await run(sessionsCommand, 'sessions', 'rm', 'abc')).err).toContain(
      'No session matches abc. Give at least the first 4 characters of the id',
    );
  });

  it('deletes the ones it finds and still fails for the rest', async () => {
    for (const id of ['bbbb1111-1', 'cccc1111-1', 'cccc2222-1']) save(id, id);
    const { out, err, code } = await run(sessionsCommand, 'sessions', 'rm', 'bbbb', 'cccc', 'dddd');
    expect(out).toBe('Deleted 1 session.\n');
    expect(err).toContain('No session matches dddd');
    expect(err).toContain('"cccc" matches 2 sessions (cccc1111-1, cccc2222-1)');
    expect(code).toBe(1);
    expect(store.hasSession('bbbb1111-1')).toBe(false);
    expect(store.hasSession('cccc1111-1')).toBe(true);
  });
});

describe('quail memory export', () => {
  it('says in a sentence why the file could not be written', async () => {
    const dir = tempDir('export');
    const missing = await run(memoryCommand, 'memory', 'export', join(dir, 'nodir', 'x.jsonl'));
    expect(missing.err).toContain(
      `Couldn't save ${join(dir, 'nodir', 'x.jsonl')}: there is no folder ${join(dir, 'nodir')}.`,
    );
    expect(missing.code).toBe(1);
    const folder = await run(memoryCommand, 'memory', 'export', dir);
    expect(folder.err).toContain(`Couldn't save ${dir}: it is a folder. Add a file name.`);
    expect(folder.err).not.toMatch(/EISDIR|\n\s+at /);
  });

  it('still writes a file it can', async () => {
    const file = join(tempDir('export'), 'm.jsonl');
    store.addMemory('I like birds');
    expect((await run(memoryCommand, 'memory', 'export', file)).code).toBe(0);
    expect(readFileSync(file, 'utf8')).toContain('I like birds');
  });
});

describe('quail shell-init', () => {
  it('refuses a shell it has no widget for, instead of printing zsh code for it', async () => {
    const { out, err, code } = await run(shellInitCommand, 'shell-init', 'fish');
    expect(err).toContain('quail has no widget for fish. Run quail shell-init zsh or quail shell-init bash.');
    expect({ out, code }).toEqual({ out: '', code: 1 });
  });

  it('prints the widget for zsh and bash, and for the shell in $SHELL when none is named', async () => {
    vi.stubEnv('SHELL', '/bin/bash');
    const bash = await run(shellInitCommand, 'shell-init', 'bash');
    expect(bash.out).toContain('READLINE_LINE');
    expect((await run(shellInitCommand, 'shell-init')).out).toBe(bash.out);
    vi.stubEnv('SHELL', '/bin/zsh');
    expect((await run(shellInitCommand, 'shell-init')).out).not.toContain('READLINE_LINE');
  });
});

describe('a --worktree name git does not take', () => {
  /** A repository with one commit, made without the developer's git identity or config. */
  function repository() {
    const cwd = tempDir('worktree');
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@quail.invalid', ...args], { cwd, env });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    return cwd;
  }

  it.each([
    ['a..b', 'Try --worktree=a-b.'],
    ['../x', 'Try --worktree=x.'],
    ['fix.lock', 'Try --worktree=fix-lock.'],
    ['..', 'Use letters, digits and dashes.'],
  ])('%s is refused in a sentence with one to use', (name, advice) => {
    const cwd = repository();
    const sentence = `--worktree can't use the name “${name}”: it names a git branch, and git doesn't allow that. ${advice}`;
    expect(() => createWorktree(cwd, name)).toThrow(sentence);
    expect(existsSync(join(cwd, '.quail'))).toBe(false);
  });

  it("gives git's reason alone when the worktree can't be made", () => {
    const cwd = repository();
    execFileSync('git', ['switch', '-q', '-c', 'quail/taken'], { cwd });
    expect(() => createWorktree(cwd, 'taken')).toThrow(/^git couldn't make the worktree: 'quail\/taken' is already /);
  });
});
