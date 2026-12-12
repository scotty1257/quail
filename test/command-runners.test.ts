import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { classifyCommand } from '../src/tools/classify';
import { runCommandTool } from '../src/tools/shell';

// What small models run most on the live coding bench: test runners, often behind `cd <project> &&`. Auto mode must
// run them unasked, and still ask when an interpreter is fed code or a `cd` leads somewhere quail can't follow.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-runners-')));
const home = join(root, 'home');
const project = join(home, 'code', 'proj');
const outside = join(root, 'elsewhere');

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
    'cd /tmp && rm -rf x',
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
    'cd /tmp; ls',
    'cd /tmp && ls',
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
