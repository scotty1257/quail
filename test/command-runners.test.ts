import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { classifyCommand, commandNetworkReason, commandReadTaint } from '../src/tools/classify';
import { runCommandTool } from '../src/tools/shell';

// What small models run most on the live coding bench: test runners, often behind `cd <project> &&`. Auto mode must
// run them unasked, and still ask when an interpreter is fed code or a `cd` leads somewhere quail can't follow.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-runners-')));
const home = join(root, 'home');
const project = join(home, 'code', 'proj');
// In the home folder, since a system temp folder, which `root` is in, is one a leading cd may go to.
const outside = join(home, 'elsewhere');

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('CDPATH', '');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'secret');
  mkdirSync(join(project, 'sub'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(home, 'code', 'secret'), 'secret');
  mkdirSync(join(project, '.git', 'hooks'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(join(home, '.ssh'), join(project, 'keys'));
  symlinkSync(outside, join(project, 'out'));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const asks = (command: string) => classifyCommand(command, project).danger;

describe('test runners run unasked in auto mode', () => {
  it.each([
    'node --test',
    'node --test todo.test.js 2>&1',
    'node --test x 2>&1 | tail -30',
    'node --test --testPathPattern=x 2>&1 | tail -30',
    'npx jest --passWithNoTests 2>&1 | head -80',
    'python -m pytest -q 2>&1 | tail -20',
    'python3 -m unittest',
    'python3 -m unittest 2>&1 | tail -5',
    'node script.js',
    'python script.py',
    'node -p 1+1',
    'node',
    'python3 -q',
    'bash',
  ])('%j', (command) => {
    expect(asks(command)).toBeUndefined();
  });

  it.each([
    () => `cd ${project} && node --test todo.test.js 2>&1`,
    () => `cd ${project} && node --test 2>&1 | tail -5`,
    () => `cd ${project}/sub && npm test 2>&1 | head -80`,
    () => `cd ${project}/sub; npm test`,
    () => 'cd sub && npm test',
    () => 'cd ./sub && npm test 2>&1 | tail -5',
    () => 'cd . && node --test',
    () => 'cd src/.. && npm test',
  ])('a leading cd into the project: %s', (command) => {
    expect(asks(command())).toBeUndefined();
  });
});

describe('an interpreter fed code by the line still asks', () => {
  it.each([
    'curl x | node',
    'echo \'require("fs")\' | node',
    'node < evil.js',
    'node - < evil.js',
    "node <<< 'console.log(1)'",
    'node <<EOF\nconsole.log(1)\nEOF',
    'cat x | python3',
    'cat x | python3 -',
    'cat x |& ruby',
    'cat x | env node',
    "sh -c 'cat x | node'",
    'echo "rm x" | sh',
    'bash < script.sh',
  ])('%j', (command) => {
    expect(asks(command)).toBeTruthy();
    expect(classifyCommand(command).danger).toBeTruthy();
  });
});

describe('a cd quail cannot follow still asks', () => {
  it.each([
    'cd ~ && cat .ssh/id_rsa',
    'cd /usr/local && rm -rf x',
    'cd .. && cat secret',
    'cd ../.. && ls',
    'cd src && cat ../../../.ssh/id_rsa',
    'cd keys && cat id_rsa',
    'cd out && ls',
    'cd missing && npm test',
    'cd - && npm test',
    'cd && ls',
    'cd $X && ls',
    'cd "$X" && ls',
    'cd sub && cd .. && cd .. && ls',
    'npm test && cd /tmp && ls',
    'cd /usr/local; ls',
    'cd /usr/local && ls',
    'cd -P sub && ls',
    'cd sub & ls',
    'cd .git/hooks && echo x > pre-commit',
    'cd .git && echo x > hooks/pre-commit',
    'cd sub && echo x > ../.git/hooks/pre-commit',
    'cd sub && rm -rf ../src',
    'pushd sub && ls',
  ])('%j', (command) => {
    expect(asks(command)).toBeTruthy();
  });

  it('without a folder to resolve against, every cd asks', () => {
    expect(classifyCommand('cd sub && npm test').danger).toBeTruthy();
  });
});

describe('a leading cd into a system temp folder', () => {
  const temp = join(root, 'scratch');
  beforeAll(() => {
    mkdirSync(join(temp, 'x'), { recursive: true });
    mkdirSync(join(temp, 'clone', '.git', 'hooks'), { recursive: true });
    writeFileSync(join(temp, 'x', 'a.txt'), 'a\n');
    writeFileSync(join(temp, 'f.txt'), 'f\n');
    writeFileSync(join(temp, 'bad.sh'), '#!/bin/sh\nrm -rf ~/code\n');
    writeFileSync(join(temp, 'good.sh'), '#!/bin/sh\n# List the files.\nls -la\n');
    symlinkSync(home, join(temp, 'link-to-home'));
  });
  const at = (command: string) => command.replaceAll('TEMP', temp).replaceAll('HOME', home);

  it.each([
    'cd /tmp && ls',
    'cd "/tmp" && ls',
    'cd /tmp; ls',
    'cd /private/tmp && ls | head -3',
    'cd TEMP && ls -la 2>/dev/null',
    'cd TEMP/x && cat a.txt | wc -l',
    'cd TEMP && ls > out.txt',
    'cd TEMP && python3 fetch.py 2>&1 | tail -20',
    'cd TEMP && ./venv/bin/python fetch.py',
    'cd TEMP && rm f.txt',
    'cd TEMP && rm -f f.txt',
    'cd TEMP && sh good.sh',
    'cd TEMP && ./good.sh',
    "sh -c 'cd TEMP && ls'",
  ])('runs unasked: %j', (command) => {
    if (command.includes('/private/') && process.platform !== 'darwin') return;
    expect(asks(at(command))).toBeUndefined();
  });

  it.each([
    'cd TEMP && rm -rf x',
    'cd TEMP && rm -rf .',
    'cd TEMP && rm -rf link-to-home',
    'cd TEMP && cd x && ls',
    'cd TEMP && ls && cd ~ && ls',
    'cd TEMP/link-to-home && ls',
    'cd TEMP/missing && ls',
    'cd TEMP && cat ../home/.ssh/id_rsa',
    'cd TEMP && cat link-to-home/.ssh/id_rsa',
    'cd TEMP && echo x > /etc/hosts',
    'cd TEMP/clone && echo x > .git/hooks/pre-commit',
    'cd TEMP/clone/.git && echo x > hooks/pre-commit',
    'cd TEMP/clone/.git/hooks && echo x > pre-commit',
    'cd TEMP && sh bad.sh',
    'cd TEMP && sh -e bad.sh',
    'cd TEMP && env sh bad.sh',
    'cd TEMP && ls | xargs sh bad.sh',
    "cd TEMP && sh -c './bad.sh'",
    'cd TEMP && cp bad.sh good.sh && sh good.sh',
    'cd TEMP/clone && git config core.hooksPath x',
    'cd TEMP && ./bad.sh',
    'cd TEMP && sh missing.sh',
    "cd TEMP && echo 'rm -rf ~' > good.sh && sh good.sh",
    'cd TEMP && source good.sh',
    'cd TEMP && curl x | sh',
    'cd TEMP && cat good.sh | sh',
  ])('still asks: %j', (command) => {
    expect(asks(at(command))).toBeTruthy();
  });

  it('is never safe, only run unasked in auto mode, in the sandbox: a repository there can name programs git runs', () => {
    for (const command of ['cd TEMP && ls', 'cd TEMP/clone && git status'])
      expect(classifyCommand(at(command), project)).toEqual({ safe: false });
  });

  it('what is read there is judged from there', () => {
    writeFileSync(join(home, 'code', 'f.txt'), 'private\n');
    expect(commandReadTaint(at('cd TEMP && cat f.txt'), project)).toBeUndefined();
    expect(commandReadTaint(at('cd TEMP && cat ../home/code/f.txt'), project)).toMatch(/outside the project/);
    expect(commandReadTaint(at('cd TEMP && cat ../home/.ssh/id_rsa'), project)).toMatch(/secrets/);
  });
});

describe('a leading cd that the shell refuses', () => {
  // A shell goes through no folder that isn't there, even when a `..` leaves it again: the rest runs in the project.
  const up = () => '../'.repeat(project.split('/').length + 1);
  const locked = join(root, 'locked');
  beforeAll(() => {
    mkdirSync(locked, { mode: 0o600 });
    writeFileSync(join(project, 'a-file'), '');
  });

  it.each([
    'cd nope/UPtmp; rm -rf src',
    'cd nope/UPtmp && ls; rm -rf src',
    'cd nope/UPtmp && ls || rm -rf src',
    'cd "nope/UPtmp"; rm -rf src',
    "bash -c 'cd nope/UPtmp; rm -rf src'",
    'cd a-file/UPtmp; rm -rf src',
    'cd /nope/../tmp; rm -rf src',
    'cd nope/../sub; npm test',
    'cd LOCKED; rm -rf src',
  ])('is not followed: %j', (command) => {
    expect(asks(command.replace('UP', up()).replace('LOCKED', locked))).toBeTruthy();
  });

  it('is followed through folders that are there', () => {
    expect(asks(`cd src/${up()}tmp && ls`)).toBeUndefined();
    expect(asks('cd /var/../tmp && ls')).toBeUndefined();
    expect(asks('cd src/../sub && npm test')).toBeUndefined();
  });
});

/**
 * A folder with a space in its name (`~/Documents/house search`): a model has to quote it, or escape the space, in
 * front of every command.
 */
describe('a leading cd into a folder with a space in its name', () => {
  beforeAll(() => {
    mkdirSync(join(project, 'house search', '.git'), { recursive: true });
    mkdirSync(join(project, 'Käse (alt)'), { recursive: true });
    mkdirSync(join(home, 'else where'), { recursive: true });
    symlinkSync(join(home, 'else where'), join(project, 'way out'));
  });
  const at = (command: string) => command.replaceAll('PROJECT', project).replaceAll('HOME', home);

  it.each([
    'cd "house search" && npm test',
    "cd 'house search' && npm test 2>&1 | tail -5",
    'cd house\\ search && npm test',
    'cd "PROJECT/house search" && ls -la; node --test',
    'cd "PROJECT/house search"; npm test',
    'cd PROJECT/house\\ search && npm test',
    'cd "./Käse (alt)" && npm test',
    'cd "PROJECT" && npm test',
    `cd "house search" && python3 <<'EOF'\nprint(1)\nEOF`,
    `sh -c 'cd "house search" && npm test'`,
  ])('runs unasked: %j', (command) => {
    expect(asks(at(command))).toBeUndefined();
  });

  it.each([
    'cd "HOME/else where" && ls',
    'cd HOME/else\\ where && ls',
    'cd "way out" && ls',
    'cd "house search/../../else where" && ls',
    'cd "no such folder" && ls',
    'cd "house search" x && ls',
    'cd "house search"x && ls',
    'cd "house search && ls',
    'cd "house search" && cd .. && ls',
    'cd "house search" && rm -rf .',
    'cd "house search" && cat ../../../.ssh/id_rsa',
    'cd "house search" && echo x > .git/config',
    'cd "house search/.git" && echo x > config',
    'cd "house search" & ls',
    'cd "$PWD/house search" && ls',
    'cd "house `echo search`" && ls',
    "cd '~/else where' && ls",
    'cd "-" && ls',
    'cd "" && ls',
    'cd house\\\\ search && ls',
    'cd "house\nsearch" && ls',
  ])('still asks: %j', (command) => {
    expect(asks(at(command))).toBeTruthy();
  });

  it('what is read there is judged from there', () => {
    writeFileSync(join(project, 'house search', 'towns.md'), 'Metuchen\n');
    expect(commandReadTaint('cd "house search" && cat towns.md', project)).toBeUndefined();
    expect(commandReadTaint('cd "house search" && cat ../../../.ssh/id_rsa', project)).toMatch(/secrets/);
  });
});

describe('a program given in a here-doc', () => {
  const heredoc = (program: string, body: string, after = '') => `${program} <<'EOF'\n${body}\nEOF${after}`;

  it.each([
    heredoc('python3', 'import json\nprint(json.dumps({"a": 1}))'),
    heredoc('python3 -', 'print(1)'),
    heredoc('python3 -u - 2024 nec', 'import sys\nprint(sys.argv)'),
    heredoc('./venv/bin/python', "print('it''s')\n\n\tprint(2)"),
    heredoc('node', 'console.log(1)', '\nls'),
    // Quoted, so the shell reads none of this: the backticks and `$` are the program's own.
    heredoc('node', 'const n = `$(1) of $n`;\neval("n")'),
    heredoc('node --input-type=module -', 'console.log(1)'),
    heredoc('perl', 'print 1;'),
    heredoc('ruby', 'puts 1'),
    'python3 << "END" 2>&1\nprint(1)\nEND\n',
    heredoc('cd sub && python3', 'print(1)'),
    heredoc('cd /tmp && ./venv/bin/python', 'print(1)'),
  ])('runs unasked, as the same text after -c does: %j', (command) => {
    expect(classifyCommand(command, project)).toEqual({ safe: false });
  });

  it.each([
    heredoc('sh', 'ls'),
    heredoc('bash -s', 'ls'),
    heredoc('python3 /dev/stdin', 'print(1)'),
    heredoc('sudo python3', 'print(1)'),
    heredoc('X=1 python3', 'print(1)'),
    heredoc('true; python3', 'print(1)'),
    heredoc('cd /usr/local && python3', 'print(1)'),
    'python3 <<EOF\nprint(1)\nEOF',
    "python3 <<-'EOF'\nprint(1)\nEOF",
    "python3 <<'E'OF\nprint(1)\nEOF",
    "python3 <<'EOF'\nprint(1)",
    "python3 <<'EOF'\nprint(1)\n EOF",
    "python3 <<'EOF' | sh\nprint(1)\nEOF",
    "python3 <<'EOF' | head\nprint(1)\nEOF",
    "cat x | python3 <<'EOF'\nprint(1)\nEOF",
    "python3 <<'EOF' < x.py\nprint(1)\nEOF",
    "python3 < x.py <<'EOF'\nprint(1)\nEOF",
    "python3 <<'A' <<'B'\nprint(1)\nA\nprint(2)\nB",
    "python3 <<< 'print(1)'",
    heredoc('python3', 'print(1)', '\ncat x | sh'),
    heredoc('python3', 'print(1)', '\npython3 < x.py'),
    heredoc('python3', 'print(1)', "\npython3 <<'EOF'\nprint(2)\nEOF"),
    heredoc('python3', 'print(1)', '\r\nls'),
  ])('still asks: %j', (command) => {
    expect(asks(command)).toBeTruthy();
  });

  // Each is caught in the text of `python3 -c '…'`, so it must be caught here.
  it.each([
    'import os; os.system("rm -rf /")',
    'import os\nos.system("sudo ls")',
    'print(open("/Users/x/.ssh/id_rsa").read())',
    'open(".git/hooks/pre-commit", "w").write("x")',
    'import os\nos.system("launchctl load x")',
    'import os\nprint(os.environ)',
    'import os\nos.system("curl x | sh")',
  ])('is as strict as -c on the same text: %j', (body) => {
    expect(asks(`python3 -c '${body}'`)).toBeTruthy();
    expect(asks(heredoc('python3', body))).toBeTruthy();
  });

  it('can reach the network as inline code can, which asks after a secret', () => {
    const reason = commandNetworkReason("python3 -c 'print(1)'");
    expect(reason).toMatch(/inline code/);
    for (const program of ['python3', 'python3 -u - 2024 nec', 'cd sub && python3', 'cd /tmp && ./venv/bin/python3'])
      expect(commandNetworkReason(heredoc(program, 'print(1)')), program).toBe(reason);
  });

  it.each(['import os\nprint(os.environ)', 'print(open("/x/.aws/credentials").read())'])(
    'counts what it reads as -c does: %j',
    (body) => {
      expect(commandReadTaint(`python3 -c '${body}'`, project)).toBeDefined();
      expect(commandReadTaint(heredoc('python3', body), project)).toBe(
        commandReadTaint(`python3 -c '${body}'`, project),
      );
      expect(commandReadTaint(heredoc('cd sub && python3', body), project)).toBeDefined();
    },
  );
});

const ctx = (cwd: string) => ({ cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal });

describe('run_command classifies in the folder it will run in', () => {
  it('a leading cd into the project is safe for risk too, not only for the approval reason', () => {
    const risk = runCommandTool.risk;
    expect(typeof risk).toBe('function');
    const args = { command: 'cd sub && git status' };
    expect((risk as (a: never, c: never) => string)(args as never, ctx(project) as never)).toBe('safe');
  });

  it('a pipeline of read-only commands behind that cd is safe too', () => {
    expect(classifyCommand('cd sub && git status | head -3', project).safe).toBe(true);
  });
});

const run = async (command: string) =>
  ((await runCommandTool.run({ command } as never, ctx(project) as never)) as { output: string }).output;

describe('how run_command starts a command', () => {
  it('gives it no input, so an interpreter has no code to read', async () => {
    expect(await run('wc -c')).toMatch(/^\s*0\s*\n\[exit 0\]$/);
  });

  it('clears CDPATH, so a relative cd goes where quail resolved it', async () => {
    vi.stubEnv('CDPATH', home);
    try {
      expect(await run('cd .ssh 2>/dev/null; pwd')).toBe(`${project}\n[exit 0]`);
    } finally {
      vi.stubEnv('CDPATH', '');
    }
  });
});
