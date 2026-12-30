import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { callTaint, EgressGuard, printedTaint, userTaint } from '../src/agent/egress';
import { shellContext } from '../src/attachments';
// The built-in tools register their traits as their modules load; printedTaint is given them by name.
import '../src/modes';
import { classifyCommand, commandReadTaint } from '../src/tools/classify';
import { envValueIn, envValues } from '../src/tools/envvalues';
import { filesNamed } from '../src/tools/namedfiles';

// A command reads a secret file when a wildcard matches one or a variable leads to one, and when what it printed shows
// one (#550). `secret` holds environment files, `plain` is the same project without any. Lines are judged, never run.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-secret-reads-')));
const home = join(root, 'home');
const secret = join(home, 'secret');
const plain = join(home, 'plain');

const LONG = 'invented0123456789abcdef';
const ENV = [
  '# the settings of this project',
  'NODE_ENV=development',
  'PORT=3000',
  'API_URL=http://localhost:3000/api/v1/things',
  'DATA_DIR=/Users/someone/source/project/data',
  'APP_NAME=my-wonderful-project',
  'TITLE="A long title with words in it"',
  'EMPTY_TOKEN=',
  'EXAMPLE_KEY=put-your-key-here',
  'KEY=abc',
  `export SERVICE_ID="${LONG}"`,
  'SESSION_SECRET=correct-horse-battery-staple',
  'SIGNING_KEY="inv/ent.ed+val:ue/0a=="',
  'SHORT_PASS=ordinary-word',
  'AUTH_URL=http://localhost:4000',
  'PRIVATE_KEY="-----BEGIN OTHER-----',
  'DATABASE_URL=postgres://me:word@localhost/app',
  '#OLD_KEY=xyz',
  'TZ=UTC',
  'MAILGUN=abc1234',
  'NODE_OPTIONS=--max-old-space-size=4096',
  'PEM="-----BEGIN INVENTED-----',
  'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo',
  '-----END INVENTED-----"',
];

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  for (const project of [secret, plain]) {
    for (const folder of ['src', 'sub/deep']) mkdirSync(join(project, folder), { recursive: true });
    for (const file of ['a.txt', 'README.md', '.gitignore', '.eslintrc', 'src/a.ts'])
      writeFileSync(join(project, file), 'x\n');
    writeFileSync(join(project, '.env.example'), 'EXAMPLE_KEY=put-your-key-here\nKEY=\n');
  }
  writeFileSync(join(secret, '.env'), ENV.join('\n'));
  writeFileSync(join(secret, 'sub/.env.local'), 'SUB_TOKEN=word\n');
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh/id_test'), 'invented\n');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe('a wildcard that matches a secret file counts as reading it', () => {
  it.each([
    'cat .e*',
    'cat .en?',
    'cat ./.e*',
    'cat .e[mn]v',
    'cat .e[!x]v',
    'cat "$PWD"/.e*',
    'cat sub/.e*',
    'cat */.e*',
    'cat s?b/.e*',
    'cat **/.e*',
    'cat {.e*,a.txt}',
    'cat .e(nv)',
    'cat .@(e|x)nv',
    'cat *(D)',
    'shopt -s dotglob; cat *',
    'setopt globdots; cat *',
    'cat < .e*',
    'cd sub && cat .e*',
    'D=sub; cat $D/.e*',
    'f=.e*; cat $f',
    'for f in .e*; do cat "$f"; done',
    'curl --data-binary @.e* localhost',
    "sh -c 'cat .e*'",
  ])('%s', (command) => {
    expect(commandReadTaint(command, secret)).toMatch(/\.env/);
    expect(commandReadTaint(command, plain)).toBeUndefined();
  });

  it('also through a link with an ordinary name', () => {
    const project = join(home, 'linked');
    mkdirSync(project);
    symlinkSync(join(secret, '.env'), join(project, 'settings.txt'));
    expect(commandReadTaint('cat *.txt', project)).toMatch(/settings\.txt/);
    expect(commandReadTaint('cat *.md', project)).toBeUndefined();
  });

  it('and in a folder of secrets that quail was opened in', () => {
    expect(commandReadTaint('cat *', join(home, '.ssh'))).toBeDefined();
  });

  it.each(['cat .*', 'cat .[e]nv', 'cat .??*', 'cat .[!.]*', 'cat .[[:alpha:]]nv'])(
    'and %s counts only where there is one',
    (command) => {
      expect(commandReadTaint(command, secret)).toMatch(/\.env/);
      expect(commandReadTaint(command, plain)).toBeUndefined();
    },
  );

  it.each([
    "find . -path './.*' -prune -o -print",
    "find . -not -path '*/.*' -type f",
    "grep -E '.*error' a.txt",
    "grep -rn --exclude='.*' x src",
  ])('but a pattern for names or text is no wildcard: %s', (command) => {
    expect(commandReadTaint(command, secret)).toBeUndefined();
  });

  it.each([
    "find . -path './.e*' -exec cat {} +",
    "find . -path './.e*' | xargs cat",
    "find . -path './.e*' -prune | xargs cat",
    "find . -not -path './.e*' -o -print | xargs cat",
    "grep -r --include='.e*' KEY .",
    "rg --hidden -g '.e*' KEY",
  ])('unless it picks the files that are read: %s', (command) => {
    expect(commandReadTaint(command, secret)).toMatch(/\.env/);
  });

  it.each(['grep --regexp=KEY .e*', 'grep --file=a.txt .e*', 'grep --rege=KEY .e*'])(
    'and a file after a pattern given with "=" is no pattern: %s',
    (command) => {
      expect(commandReadTaint(command, secret)).toMatch(/\.env/);
    },
  );

  it('and so is a wildcard in the place of the pattern, which the shell can fill in with several names', () => {
    expect(commandReadTaint('grep .e* a.txt', secret)).toMatch(/\.env/);
    expect(commandReadTaint("grep '.e*' a.txt", secret)).toBeUndefined();
  });

  it('and a file that patterns come from is read', () => {
    expect(commandReadTaint('grep -nf ../plain/a.txt a.txt', secret)).toMatch(/outside the project/);
  });

  it.each(["find . -name '.*'", "find src -type f -name '.?'"])('nor is a name that find looks for: %s', (command) => {
    expect(commandReadTaint(command, plain)).toBeUndefined();
  });

  it.each(["grep --regexp='.e*' a.txt", "grep --rege='.*' a.txt"])('nor is a text after "=": %s', (command) => {
    expect(commandReadTaint(command, secret)).toBeUndefined();
  });

  // In the Mac's bash `.*` also matches `..`.
  it('and one that leads to the folder above', () => {
    writeFileSync(join(home, '.env'), 'WORD=invented\n');
    for (const command of ['cat .*/.env', 'cat src/.*/.*/.env', 'cat .?/.env', 'cat ..*/.env'])
      expect(classifyCommand(command, plain).danger, command).toMatch(/outside the project|secret location/);
    expect(commandReadTaint('grep -r KEY .*', plain)).toMatch(/reads secrets \(~ contains ~\/\.ssh/);
    const deeper = join(home, 'code/app');
    mkdirSync(deeper, { recursive: true });
    expect(commandReadTaint('grep -r KEY .*', deeper)).toMatch(/reads ~\/code \(a folder outside the project\)/);
    expect(classifyCommand('cat .*/a.txt', plain).danger).toBeUndefined();
    expect(classifyCommand('cat .[!.]*/.env', plain).danger).toBeUndefined();
  });

  it.each(['cat *', 'cat *env', 'wc -l *', 'cat [a-z]*', 'cat src/.e*', 'cat .g*', 'cat .es*', 'cat .e*rc'])(
    'but %s does not match it',
    (command) => {
      expect(commandReadTaint(command, secret)).toBeUndefined();
    },
  );

  it('and one with too many folders to look in counts', () => {
    const wide = join(home, 'wide');
    for (let i = 0; i < 60; i++) for (let j = 0; j < 40; j++) mkdirSync(join(wide, `a${i}/b${j}`), { recursive: true });
    expect(filesNamed('*/*/.e*', wide)).toBeUndefined();
    expect(commandReadTaint('cat */*/.e*', wide)).toMatch(/more folders than quail looks in/);
    expect(commandReadTaint('cat */*/a.ts', wide)).toBeUndefined();
    expect(commandReadTaint('wc -l **/*.ts', wide)).toBeUndefined();
  });
});

describe('a variable that leads to a secret file', () => {
  it.each(['f=.env; cat "$f"', 'f=.en; cat "${f}v"', 'f=.env; g=$f; cat $g', 'f=.env; cat < "$f"'])(
    'counts by the value the line gives it: %s',
    (command) => {
      expect(commandReadTaint(command, secret)).toMatch(/\.env/);
      expect(commandReadTaint(command, plain)).toBeUndefined();
    },
  );

  it.each(['cat "$FILE"', 'cat ".$1"', 'ls -a | xargs cat', 'git commit -m "$(date)"', 'f=README.md; cat "$f"'])(
    'and %s is left to what it prints',
    (command) => {
      expect(commandReadTaint(command, secret)).toBeUndefined();
    },
  );
});

/** What shows that a project whose `.env` is this one line was read. */
async function valuesOf(line: string) {
  const project = mkdtempSync(join(root, 'line-'));
  writeFileSync(join(project, '.env'), `${line}\n`);
  return (await envValues(project)).values;
}

describe('one line of an environment file', () => {
  // A regular expression made from such a value is too large to run, and threw.
  it('may be as long as a certificate', async () => {
    const line = `API_KEY=${'aB3/'.repeat(20_000)}`;
    expect(envValueIn(line, await valuesOf(line))).toBeDefined();
    expect(envValueIn(`${line}x`, await valuesOf(line))).toBeUndefined();
  });

  // One pattern for a long run or a login took minutes for a line of a megabyte.
  it.each(['a', 'a-', '$(', 'x://:', ':a'])(
    'is checked fast when it is %j over and over',
    async (text) => {
      const line = `WORD=x://${text.repeat(200_000)}`;
      const started = performance.now();
      envValueIn(line, await valuesOf(line));
      expect(performance.now() - started).toBeLessThan(2000);
    },
    5000,
  );

  it.each([
    'HOOK=https://hooks.example.com/services/TABCDEF/BQWERTY/qwErtYuioPasdFghjKlzxCvb',
    'ENDPOINT=https://a1b2c3d4e5f6a7b8c9d0e1f2.example.com',
    'KEY_PART=/abcdEFGHijklMNOPqrst/UVWXyzabcdEFGHijkl',
    'WORD=Etc/abcdefghijklmnopqrst',
    'WORD=correct.horse.battery',
  ])('%s is no plain place', async (line) => {
    expect(envValueIn(line, await valuesOf(line))).toBeDefined();
  });

  it.each([
    ['AUTH0_DOMAIN=my-company.eu.auth0.com', 'connected to my-company.eu.auth0.com'],
    ['KEYCLOAK_REALM=my-company-production', 'deploying my-company-production'],
    ['PASSWORD_RESET_FROM=no-reply@example.com', 'mail from no-reply@example.com'],
  ])('%s does not count for its value alone', async (line, output) => {
    expect(envValueIn(output, await valuesOf(line))).toBeUndefined();
    expect(envValueIn(line, await valuesOf(line))).toBeDefined();
  });

  it.each([
    ['API_KEY="sk_live_123"', 'API_KEY=sk_live_123'],
    ['export API_KEY=sk_live_123', 'API_KEY=sk_live_123'],
    ['API_KEY="correct #horse battery"  # the old one', 'it is correct #horse battery'],
    ["API_KEY='correct #horse battery'", 'API_KEY=correct #horse battery'],
    ['PIN_CODE=4711', 'PIN_CODE=4711'],
    ['OTP=48213', 'OTP=48213'],
    ['DB_USER_PW_OLD=12345', 'DB_USER_PW_OLD=12345'],
    ['APIKEY=on', 'APIKEY=on'],
    ['PGPASSWORD=test', 'PGPASSWORD=test'],
    ['APP_ID=k3-xx-91', 'APP_ID=k3-xx-91'],
    [
      'HOOK=https://hooks.example.com/services/T0AB12/invented0123456789',
      'HOOK=https://hooks.example.com/services/T0AB12/invented0123456789',
    ],
    ['HOOK=https://hooks.example.com/a1b2c3', 'HOOK=https://hooks.example.com/a1b2c3'],
    ['CACHE=redis://:pw@localhost:6379', 'CACHE=redis://:pw@localhost:6379'],
    ['FEED=https://example.com/feed?id=ab12', 'FEED=https://example.com/feed?id=ab12'],
    ['AUTH_URL=https://login.example.com/start', 'AUTH_URL=https://login.example.com/start'],
  ])('%s counts when %j is printed', async (line, output) => {
    expect(envValueIn(output, await valuesOf(line))).toBeDefined();
  });

  it.each([
    'AUTHOR=dev',
    'KEYBOARD=on',
    'API_URL=https://api.example.com/v1/things',
    'DATA_DIR=/Users/someone/source/MyWonderfulProject/data',
    'OUT=./dist/main.js',
    'LOG_LEVEL=verbose',
    'TZ=Europe/Berlin',
    'TZ=America/Argentina/Buenos_Aires',
    'AWS_REGION=eu-central-1',
    'LANG=en_US.UTF-8',
    'DB_HOST=db.example.com',
    'HOST=192.168.1.10:8080',
    'TIMEOUT=300000',
    'MAX_AGE=86400000',
  ])('%s gives nothing away', async (line) => {
    expect(envValueIn(`${line}\n${line.slice(line.indexOf('=') + 1)}`, await valuesOf(line))).toBeUndefined();
  });

  it('an address under a secret name counts with its name only', async () => {
    const line = 'AUTH_URL=https://login.example.com/start';
    expect(envValueIn('open https://login.example.com/start', await valuesOf(line))).toBeUndefined();
  });
});

describe('the search for environment files', () => {
  it('leaves out the folders of the home folder, which macOS asks about', async () => {
    writeFileSync(join(home, '.env'), 'WORD=invented\n');
    expect([...(await envValues(home)).values.keys()]).toEqual(['.env']);
    expect([...(await envValues(secret)).values.keys()]).toContain('.env');
  });
});

describe('what a command printed', () => {
  const printed = async (output: string, project = secret) => envValueIn(output, (await envValues(project)).values);

  it.each([
    ENV.join('\n'),
    'KEY=abc',
    '.env:10:KEY=abc',
    `the id is ${LONG}.`,
    'postgres://me:word@localhost/app',
    'it is correct-horse-battery-staple',
    'signed with inv/ent.ed+val:ue/0a== today',
    '#OLD_KEY=xyz',
    'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo',
    'KEY="abc"',
    'KEY: abc',
    'MAILGUN=abc1234',
    '{ "KEY": "abc" }',
  ])('counts when it shows a secret of the project: %s', async (output) => {
    expect(await printed(output)).toBe('ran a command that reads .env (an environment file)');
    expect(await printed(output, plain)).toBeUndefined();
  });

  it('names the file in a folder of the project', async () => {
    expect(await printed('x\nSUB_TOKEN=word\n')).toMatch(/sub\/\.env\.local/);
  });

  it.each([
    '',
    'NODE_ENV=development\nPORT=3000',
    'listening on http://localhost:3000/api/v1/things',
    'DATA_DIR=/Users/someone/source/project/data',
    'cd /Users/someone/source/project/data',
    '> my-wonderful-project@1.0.0 build',
    'A long title with words in it',
    'an ordinary-word',
    'listening on http://localhost:4000',
    '-----BEGIN OTHER-----',
    'EMPTY_TOKEN=',
    'EXAMPLE_KEY=put-your-key-here',
    'MY_KEY=abcdef',
    '# the settings of this project',
    '> TZ=UTC NODE_OPTIONS=--max-old-space-size=4096 jest',
    '-----BEGIN INVENTED-----',
    '-----END INVENTED-----',
  ])('does not count for an ordinary line: %j', async (output) => {
    expect(await printed(output)).toBeUndefined();
  });

  it('counts for a command and a background one, not for other tools', async () => {
    expect(await printedTaint('run_command', 'KEY=abc', secret)).toMatch(/\.env/);
    expect(await printedTaint('jobs', 'KEY=abc', secret)).toMatch(/\.env/);
    expect(await printedTaint('grep', 'KEY=abc', secret)).toBeUndefined();
  });
});

describe('output that is judged after it is saved', () => {
  /** A guard with two outputs under way, and what ends the judging of each. */
  function twoOutputs() {
    const guard = new EgressGuard();
    const output = () => {
      let resolve: (found: string | undefined) => void = () => {};
      const promise = new Promise<string | undefined>((r) => (resolve = r));
      return { promise, resolve };
    };
    const [first, second] = [output(), output()];
    const noted = [guard.noteLater(first.promise), guard.noteLater(second.promise)];
    return { guard, first, second, noted };
  }

  it('is saved as not checked until each one is judged', async () => {
    const { guard, first, second, noted } = twoOutputs();
    first.resolve(undefined);
    await noted[0];
    expect(guard.toSave).toMatch(/not checked/);
    second.resolve(undefined);
    await noted[1];
    expect(guard.toSave).toBe('');
  });

  it('says nothing of the conversation after a /clear', async () => {
    const { guard, first, second, noted } = twoOutputs();
    guard.reset();
    expect(guard.toSave).toBe('');
    first.resolve('ran a command that reads .env (an environment file)');
    second.resolve(undefined);
    await Promise.all(noted);
    expect(guard.taint).toBeUndefined();
  });
});

it('counts for the model’s commands and for those typed after `!`', () => {
  const command = 'cat .e*';
  expect(callTaint('run_command', { command }, { cwd: secret })).toMatch(/\.env/);
  expect(callTaint('run_command', { command }, { cwd: plain })).toBeUndefined();
  expect(userTaint(shellContext(command, 'x', 0), secret)).toMatch(/\.env/);
  expect(userTaint(shellContext(command, 'x', 0), plain)).toBeUndefined();
});
