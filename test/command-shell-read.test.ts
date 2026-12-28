import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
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

describe('a shell part that takes a picture of the screen', () => {
  // The shell never gets as far as the capture: a test must not take a picture of the Mac's screen.
  it('is noted for that, beside what it read', async () => {
    expect((await ran('true || screencapture -x "$1"', 'b.png')).read).toEqual({ screen: true });
    const { read } = await ran('cat .env; true || screencapture -x b.png', '');
    expect(read).toEqual({ secret: 'ran a command that reads .env (an environment file)', screen: true });
    expect((await ran('echo "run screencapture"', '')).read).toBeUndefined();
  });
});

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
    ['f=".$1"; cat "$f"', 'env'],
    ['cat "$(basename "$1" .txt)"', '.env.txt'],
    ['echo "$1" | xargs -I{} cat .{}', 'env'],
    ['grep -rhn "$ARGUMENTS" .', 'KEY'],
  ])('counts for `%s` with %j', async (part, args) => {
    const { text, read } = await ran(part, args);
    expect(text).toContain('KEY=abc');
    expect(read).toEqual(expect.any(String)); // a secret (Expansion.read)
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
    // Everyday ones that cut or join text: network calls would ask for the rest of the conversation.
    ['git log "v${1#v}"..HEAD', 'v1.2'],
    ['git log -${1:-5}', '3'],
    ['b=main; git log "$b..$1"', 'topic'],
    ['for f in $ARGUMENTS; do cat "$PWD/$f"; done', 'a.txt'],
    ['grep -c "$1" a.txt', 'env'],
    ['bash x.sh "$1"', 'env'],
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
    expect((await expandCommand(command, '', cwd)).read).toEqual(expect.any(String));
  });

  it('an ordinary file outside the project is noted as one, and a secret beside it as the secret', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'quail-shell-read-home-')));
    vi.stubEnv('HOME', home);
    const cwd = join(home, 'proj');
    mkdirSync(cwd);
    writeFileSync(join(home, 'notes.txt'), 'plain\n');
    writeFileSync(join(cwd, '.env'), 'KEY=abc\n');
    const command = { name: '/x', body: '!`cat "$@"`', source: 'user' } as unknown as CustomCommand;
    const read = async (args: string) => (await expandCommand(command, args, cwd)).read;
    expect(await read('../notes.txt')).toEqual({ outside: expect.stringMatching(/\(a file outside the project\)$/) });
    expect(await read('../notes.txt .env')).toBe('ran a command that reads .env (an environment file)');
  });

  /** What counts when a part whose words say nothing prints a file that `.env` is a copy of. */
  async function printed(env: string, args = 'copy.txt') {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-shell-read-')));
    writeFileSync(join(cwd, '.env'), env);
    writeFileSync(join(cwd, 'copy.txt'), env);
    const command = { name: '/x', body: '!`cat "$1"`', source: 'user' } as unknown as CustomCommand;
    return (await expandCommand(command, args, cwd)).read;
  }

  it.each([
    'NODE_ENV=development',
    'PORT=3000',
    'export LOG_LEVEL="info"',
    'DEBUG=true # while testing',
    'HOST=127.0.0.1',
    'BASE_URL=http://localhost:3000/',
    'API_KEY=',
    '# the key goes here',
  ])('does not take an ordinary line for a secret: %s', async (line) => {
    expect(await printed(`${line}\n`)).toBeUndefined();
  });

  it.each([
    'KEY=abc',
    'DB_PASSWORD=test',
    'LOGIN_PIN=4711',
    'REDIS=redis://:pw@localhost:6379',
    'APP_ID=k3-xx-91',
    'PORT=3000\r\nSTRIPE=sk_test_1',
  ])('takes any other for one: %s', async (line) => {
    expect(await printed(`${line}\n`)).toBe('ran a command that reads .env (an environment file)');
  });

  it('runs as before when .env is a folder or huge, and when the project folder is gone', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-shell-read-')));
    const command = { name: '/x', body: '!`echo hello`', source: 'user' } as unknown as CustomCommand;
    mkdirSync(join(cwd, '.env'));
    writeFileSync(join(cwd, '.env.local'), 'A=hello-hello\n'.repeat(200_000));
    expect(await expandCommand(command, '', cwd)).toMatchObject({ text: expect.stringContaining('hello') });
    writeFileSync(join(cwd, 'file'), '');
    for (const gone of [join(cwd, 'missing'), join(cwd, 'file')])
      expect((await expandCommand(command, '', gone)).read).toBeUndefined();
  });
});
