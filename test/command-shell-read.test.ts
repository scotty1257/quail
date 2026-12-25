import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type CustomCommand, expandCommand } from '../src/custom/commands';

/** A command whose file is one shell part, run in a project with a `.env` and an a.txt. */
async function ran(part: string, args: string) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-shell-read-')));
  writeFileSync(join(cwd, '.env'), 'KEY=abc\n');
  writeFileSync(join(cwd, 'a.txt'), 'plain\n');
  const command = { name: '/x', body: `!\`${part}\``, source: 'user' } as unknown as CustomCommand;
  return expandCommand(command, args, cwd);
}

describe('what a custom command’s shell part read (#546)', () => {
  beforeEach(() => {
    vi.stubEnv('SHELL', '/bin/bash');
  });

  it.each([
    ['cat "$@"', '.env'],
    ['cat $*', '.env'],
    ['cat "${1:-a.txt}"', '.env'],
    ['cat "${2:-.env}"', 'a.txt'],
    ['cat "${ARGUMENTS%% *}"', '.env x'],
    ['shift; cat "$1"', 'a.txt .env'],
    ['f=$1; cat "$f"', '.env'],
    ['for f; do cat "$f"; done', '.env'],
    ['eval "$ARGUMENTS"', 'cat .e""nv'],
    ['cat .env; rm .env', ''],
    ['mv "$1" b.txt; cat b.txt', '.env'],
    // A name put together or changed by the shell: quail can't tell which file it is.
    ['cat "${1%x}"', '.envx'],
    ['cat "${1/x/}"', '.xenv'],
    ['cat "${1:1}"', 'x.env'],
    ['f=$1; cat ".$f"', 'env'],
    ['a=.e; cat "$a$1"', 'nv'],
    ['for f; do cat ".$f"; done', 'env'],
    ['cat "${1:-${2:-.env}}"', ''],
    ['echo "$ARGUMENTS" | sh', 'cat .e""nv'],
    ['rm .env; echo KEY=abc > .env; cat .env', ''],
  ])('counts for `%s` with %j', async (part, args) => {
    const { text, read } = await ran(part, args);
    expect(text).toContain('KEY=abc');
    expect(read).toBeDefined();
  });

  it.each([
    ['cat "$1"', 'a.txt .env'],
    ['wc -l "$@"', 'a.txt'],
    ['git log "$1"', 'main'],
    ['git diff "$1"...HEAD', 'main'],
    ['git log -n "${1:-5}"', ''],
    ['grep -rn "$ARGUMENTS" .', 'foo bar'],
    ["awk '{print $1}' a.txt", 'a.txt'],
    ['cat "${@:2}"', 'x a.txt'],
    ['for f in $ARGUMENTS; do wc -l "$f"; done', 'a.txt'],
  ])('does not count for `%s` with %j', async (part, args) => {
    expect((await ran(part, args)).read).toBeUndefined();
  });

  it('counts a secret file that the part itself makes', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-shell-read-')));
    const command = {
      name: '/x',
      body: '!`echo KEY=abc > .env; cat .env`',
      source: 'user',
    } as unknown as CustomCommand;
    expect((await expandCommand(command, '', cwd)).read).toBeDefined();
  });
});
