import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: a plain .mjs build script without type declarations.
import { launcher } from '../scripts/launcher.mjs';
import { PIPED_NOTE } from '../src/agent/contextnote';
import { MAX_PIPED_CHARS } from '../src/cli/stdin';
import { wellFormed } from '../src/util/text';
import { FakeOllama, type Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { canStartSandbox, isRunInSandbox } from './own-sandbox';

const run = promisify(execFile);
const repo = resolve(import.meta.dirname, '..');
// In dist/ (ignored by git) so the bundle's imports resolve against the checkout's node_modules.
const bundle = join(repo, 'dist', `headless-test-${process.pid}.mjs`);
// The real launcher in front of that bundle, as dist/quail.js is in front of dist/app.js.
const launcherFile = join(repo, 'dist', `headless-launcher-${process.pid}.mjs`);
const fake = new FakeOllama();

beforeAll(async () => {
  await build({
    entryPoints: [join(repo, 'src', 'cli.tsx')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    jsx: 'automatic',
    logLevel: 'error',
  });
  writeFileSync(launcherFile, launcher(`./headless-test-${process.pid}.mjs`));
  await fake.start();
}, 60_000);
afterAll(async () => {
  rmSync(bundle, { force: true });
  rmSync(launcherFile, { force: true });
  fake.close();
});

/**
 * A config that sends every role to the fake's model and never starts llama-server: the default `local/…` models
 * would reach a real server on this machine. `top` goes before the tables (top-level keys such as maxSteps).
 */
const testConfig = (top = '') =>
  `${top}[models]\nask = "small"\nchat = "small"\ncode = "small"\nheavy = "small"\nfast = "small"\n[local]\nstart = false\n`;

/** Write `text` as the config in `home`. */
function writeConfig(home: string, text: string) {
  mkdirSync(join(home, '.config', 'quail'), { recursive: true });
  writeFileSync(join(home, '.config', 'quail', 'config.toml'), text);
}

/**
 * Run quail against the fake Ollama, with `stdin` piped in. `onStdout` is called as output arrives.
 */
async function quail(home: string, cwd: string, args: string[], stdin = '', onStdout?: () => void) {
  const child = run(process.execPath, [bundle, ...args], { cwd, env: envFor(home), timeout: 30_000 });
  // stdin is a pipe: close it, or `quail ask` waits for piped input forever.
  child.child.stdin?.end(stdin);
  if (onStdout) child.child.stdout?.on('data', onStdout);
  return child;
}

/** Run a shell command line in which `quail` is the bundle, in the environment quail() uses. Its stdin stays open. */
function shell(home: string, cwd: string, line: string) {
  const quail = `quail() { ${JSON.stringify(process.execPath)} ${JSON.stringify(bundle)} "$@"; }`;
  return run('/bin/bash', ['-c', `set -o pipefail; ${quail}; ${line}`], { cwd, env: envFor(home), timeout: 30_000 });
}

/**
 * The environment of a run: nothing from the developer's shell, but that it is a command of quail's that runs the tests:
 * the quail that they start has to know that it is in a sandbox. A home with no config gets testConfig().
 */
function envFor(home: string) {
  if (!existsSync(join(home, '.config', 'quail', 'config.toml'))) writeConfig(home, testConfig());
  const { QUAIL_IN_SANDBOX: inSandbox } = process.env;
  return {
    ...(inSandbox && { QUAIL_IN_SANDBOX: inSandbox }),
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    QUAIL_CONFIG_DIR: join(home, '.config', 'quail'),
    QUAIL_DATA_DIR: join(home, '.local', 'share', 'quail'),
    OLLAMA_HOST: fake.host,
    QUAIL_OLLAMA_BIN: join(home, 'no-ollama'),
    NODE_ENV: 'production',
  };
}

/** The last user message the fake received, without quail's <context> block. */
const lastUserMessage = () =>
  fake.requests
    .at(-1)
    ?.messages.filter((m) => m.role === 'user')
    .at(-1)?.content ?? '';

/** Run `quail -p` with the fake's small model. */
const headless = (home: string, cwd: string, prompt: string) => quail(home, cwd, ['-m', 'small', '-p', prompt]);

/** A fresh HOME and working directory. */
const dirs = () => ({
  home: mkdtempSync(join(tmpdir(), 'quail-headless-home-')),
  cwd: mkdtempSync(join(tmpdir(), 'quail-headless-cwd-')),
});

/** A git repository with one commit, made without the developer's git identity or config. */
async function repository(home: string, cwd: string) {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) =>
    run('git', ['-c', 'user.name=quail test', '-c', 'user.email=test@quail.invalid', ...args], { cwd, env });
  await git('init', '-q');
  writeFileSync(join(cwd, 'a.txt'), 'alpha\n');
  await git('add', 'a.txt');
  await git('commit', '-q', '-m', 'first');
  return git;
}

describe('quail -p', () => {
  it('keeps the message when it is ended while the web is searched for it', async () => {
    const { home, cwd } = dirs();
    writeConfig(
      home,
      `${testConfig('grounding = "always"\n')}[web]\nprovider = "searxng"\nsearxngUrl = "http://127.0.0.1:9"\n`,
    );
    fake.requests = [];
    fake.script = [{ hang: true }];
    const args = [bundle, '-m', 'small', '-p', 'what is new in the news?'];
    const child = spawn(process.execPath, args, { cwd, env: envFor(home), stdio: 'ignore' });
    const ended = once(child, 'exit');
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1), 20_000);
    expect(fake.requests[0].format).toBeDefined();
    child.kill('SIGTERM');
    await ended;
    const db = new DatabaseSync(join(home, '.local', 'share', 'quail', 'quail.db'), { readOnly: true });
    const rows = db.prepare('SELECT messages FROM sessions').all() as { messages: string }[];
    db.close();
    expect(rows.map((row) => JSON.parse(row.messages))).toEqual([
      [expect.objectContaining({ role: 'user', kind: 'owner', ownWords: 'what is new in the news?' })],
    ]);
  });

  it.each([
    ['SIGINT', 1],
    ['SIGTERM', 143],
  ] as const)(
    'sends and saves nothing, and fails, when %s comes before a hook has let the message through',
    async (signal, code) => {
      const { home, cwd } = dirs();
      const started = join(home, 'started');
      writeConfig(
        home,
        `${testConfig()}\n[[hooks]]\nevent = "UserPromptSubmit"\ncommand = "touch '${started}'; exec sleep 30"\n`,
      );
      fake.requests = [];
      const child = spawn(process.execPath, [bundle, '-m', 'small', '-p', 'call Fake Customer'], {
        cwd,
        env: envFor(home),
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let said = '';
      child.stderr.on('data', (chunk) => (said += chunk));
      const ended = once(child, 'close');
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), 20_000);
      child.kill(signal);
      expect((await ended)[0]).toBe(code);
      if (signal === 'SIGINT') expect(said).toContain('This message was not sent');
      expect(fake.requests).toEqual([]);
      const db = new DatabaseSync(join(home, '.local', 'share', 'quail', 'quail.db'), { readOnly: true });
      expect(db.prepare('SELECT messages FROM sessions').all()).toEqual([]);
      db.close();
    },
  );

  it('says which file named in the prompt was not attached, in the events of stream-json', async () => {
    const { home, cwd } = dirs();
    fake.script.push({ content: 'ok' });
    const args = ['-m', 'small', '--output-format', 'stream-json', '-p', 'sum up @gone.md'];
    const { stdout } = await quail(home, cwd, args);
    const events = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events).toContainEqual({ type: 'notice', text: 'Not attached: gone.md (not found in the project)' });
  });

  it('tightens quail files an older version left readable by others', async () => {
    const home = mkdtempSync(join(tmpdir(), 'quail-headless-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'quail-headless-cwd-'));
    const data = join(home, '.local', 'share', 'quail');
    mkdirSync(data, { recursive: true });
    chmodSync(data, 0o755);
    writeFileSync(join(data, 'old-notes.json'), '{}');
    chmodSync(join(data, 'old-notes.json'), 0o644);
    fake.script = [{ content: 'hello there' }];

    const { stdout } = await headless(home, cwd, 'say hello');

    expect(stdout).toContain('hello there');
    expect(lstatSync(data).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(data, 'old-notes.json')).mode & 0o777).toBe(0o600);
  }, 60_000);
});

describe.runIf(process.platform === 'darwin')('quail in a terminal', () => {
  it.skipIf(isRunInSandbox)(
    'says on SIGTERM that a message was not sent, when a hook had not let it through',
    async () => {
      const { home, cwd } = dirs();
      const at = (name: string) => join(home, name);
      const hook = `touch '${at('started')}'; exec sleep 30`;
      writeConfig(home, `${testConfig()}\n[[hooks]]\nevent = "UserPromptSubmit"\ncommand = "${hook}"\n`);
      // `script` gives it a terminal. The shell's pid is quail's own after the exec.
      const line = `echo $$ > '${at('pid')}'; exec '${process.execPath}' '${bundle}' -m small 'call Fake Customer'`;
      const child = spawn('/usr/bin/script', ['-q', '/dev/null', '/bin/sh', '-c', line], {
        cwd,
        env: { ...envFor(home), TERM: 'xterm-256color' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let said = '';
      child.stdout.on('data', (chunk) => (said += chunk));
      const ended = once(child, 'close');
      await vi.waitFor(() => expect(existsSync(at('started')), said.slice(-2000)).toBe(true), 20_000);
      process.kill(Number(readFileSync(at('pid'), 'utf8')), 'SIGTERM');
      await ended;
      expect(said.split('not sent: call Fake Customer')).toHaveLength(2);
    },
    40_000,
  );
});

describe('quail -p in a project whose settings file has a mistake', () => {
  it('says on stderr that its rules are off, and tells the model nothing', async () => {
    const { home, cwd } = dirs();
    mkdirSync(join(cwd, '.quail'));
    writeFileSync(join(cwd, '.quail', 'settings.toml'), '[permissions]\ndeny = ["fake-rule"]\nmode = fake-value\n');
    fake.script = [{ content: 'hello there' }];
    const { stdout, stderr } = await headless(home, cwd, 'say hello');
    expect(stdout.trim()).toBe('hello there');
    expect(stderr).toMatch(
      /quail: quail can't read .*settings\.toml, so this project's deny and ask rules don't apply/,
    );
    expect(stderr).toContain('(line 3, `mode = …`)');
    expect(stderr).not.toMatch(/\/trust|fake-/);
    expect(JSON.stringify(fake.requests.at(-1))).not.toMatch(/can't read|deny and ask rules/);
  }, 60_000);

  it('names each rule that doesn’t apply, in the project’s file and in your own, once', async () => {
    const { home, cwd } = dirs();
    mkdirSync(join(cwd, '.quail'));
    writeFileSync(join(cwd, '.quail', 'settings.toml'), '[permission]\ndeny = ["fake-rule"]\n');
    writeConfig(home, `${testConfig()}[permissions]\nDENY = ["fake-rule"]\n`);
    fake.script = [{ content: 'hello there' }];
    const { stderr } = await headless(home, cwd, 'say hello');
    expect(stderr.match(/permission is not a setting \(line 1\), so its rules don't apply/g)).toHaveLength(1);
    expect(stderr.match(/permissions\.DENY is not a setting \(line 10\), so its rules don't apply/g)).toHaveLength(1);
    expect(stderr).not.toContain('fake-rule');
    expect(JSON.stringify(fake.requests.at(-1))).not.toMatch(/not a setting|don't apply/);
  }, 60_000);
});

it('draws no picture and sends the model nothing for /image where nobody can type it', async () => {
  const { home, cwd } = dirs();
  const before = fake.requests.length;
  const words = '/image a snowy owl';
  // Without a terminal, plain `quail` with a prompt runs as -p does.
  for (const args of [['-p', words], [words], ['ask', words], ['ask', '/image', 'a', 'snowy', 'owl']]) {
    const why = await quail(home, cwd, ['-m', 'small', ...args]).catch((e) => e);
    expect(why, args.join(' ')).toMatchObject({ code: 1, stdout: '' });
    expect(why.stderr).toBe(
      "✗ A picture can't be drawn from this command. Start quail, then type /image and what to draw.\n",
    );
  }
  expect(fake.requests).toHaveLength(before);
  // Only that command, and only as the owner's own words.
  fake.script = [{ content: 'a file' }, { content: 'a command' }];
  expect((await quail(home, cwd, ['-m', 'small', '-p', '/image/owl.txt what is it?'])).stdout).toContain('a file');
  expect((await quail(home, cwd, ['-m', 'small', '-p', 'what does it do?'], words)).stdout).toContain('a command');
}, 90_000);

describe('quail -p with a permission rule quail can’t use', () => {
  it('does not start when it is for --deny, and says what to write', async () => {
    const { home, cwd } = dirs();
    const before = fake.requests.length;
    const args = ['-m', 'small', '--deny', 'read_file', '--deny', 'fake rule', '-p', 'say hello'];
    await expect(quail(home, cwd, args)).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringMatching(
        /--deny has a rule quail can't use \(rule 2\), so quail did not start\. Write .*"\.\n$/,
      ),
    });
    await expect(quail(home, cwd, args)).rejects.not.toMatchObject({ stderr: expect.stringContaining('fake') });
    expect(fake.requests).toHaveLength(before);
  }, 60_000);

  it('does not start when --deny names a tool quail doesn’t have, but does for one of a server that is off', async () => {
    const { home, cwd } = dirs();
    const args = ['-m', 'small', '--deny', 'run_comand(fake *)', '-p', 'say hello'];
    await expect(quail(home, cwd, args)).rejects.toMatchObject({
      code: 1,
      stderr: "✗ --deny names a tool quail doesn't have, so quail did not start. Did you mean run_command?\n",
    });
    writeConfig(home, `${testConfig()}[mcp.servers.run]\ncommand = "fake"\nenabled = false\n`);
    fake.script = [{ content: 'hello there' }];
    const { stdout, stderr } = await quail(home, cwd, args);
    expect(stdout.trim()).toBe('hello there');
    expect(stderr).not.toContain('--deny');
  }, 60_000);

  it('says what is wrong with a rule for an MCP server’s tool once the server has run', async () => {
    const { home, cwd } = dirs();
    const server = `[mcp.servers.srv]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([join(repo, 'test', 'fixtures', 'fake-mcp.mjs')])}\n`;
    const deny = ['-m', 'small', '--deny', 'srv_echo(fake*)', '-p', 'say hello'];
    writeConfig(home, `${testConfig()}${server}`);
    await expect(quail(home, cwd, deny)).rejects.toMatchObject({
      code: 1,
      stderr:
        "✗ --deny has a pattern on a tool with nothing to match it with, so quail did not start. Write the tool's name alone: that covers every call of it.\n",
    });
    writeConfig(home, `${testConfig()}[permissions]\ndeny = ["srv_echo(fake*)", "fake rule"]\n${server}`);
    fake.script = [{ content: 'hello there' }];
    const { stderr } = await headless(home, cwd, 'say hello');
    expect(stderr.match(/quail: config permissions\.deny has a pattern .* \(line 10; rule 1\)/g)).toHaveLength(1);
    expect(stderr.match(/quail: config permissions\.deny has a rule quail can't use/g)).toHaveLength(1);
    expect(stderr).not.toContain('fake');
  }, 60_000);

  it('runs without it when it is for --allow, and says so', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'hello there' }];
    const { stdout, stderr } = await quail(home, cwd, ['-m', 'small', '--allow', 'fake rule', '-p', 'say hello']);
    expect(stdout.trim()).toBe('hello there');
    expect(stderr.match(/quail: --allow has a rule quail can't use, so it doesn't apply/g)).toHaveLength(1);
    expect(stderr).not.toContain('fake');
  }, 60_000);
});

describe('quail -c when the newest conversation in the folder is damaged', () => {
  const CUT = '[{"role":"user","content":"cut of';
  /** The saved sessions in a home's database, read and changed the way damage would: behind quail's back. */
  function savedSessions(home: string) {
    const db = new DatabaseSync(join(home, '.local', 'share', 'quail', 'quail.db'));
    const rows = db.prepare('SELECT id, cwd, title FROM sessions').all() as {
      id: string;
      cwd: string;
      title: string;
    }[];
    return {
      rows,
      damage: () => db.prepare('UPDATE sessions SET messages = ?').run(CUT),
      moveTo: (mode: string, cwd: string) => db.prepare('UPDATE sessions SET mode = ?, cwd = ?').run(mode, cwd),
      close: () => db.close(),
    };
  }
  const failed = (child: ReturnType<typeof quail>) =>
    child.then(
      () => ({ code: 0, stderr: '', stdout: '' }),
      (e: { code: number; stderr: string; stdout: string }) => e,
    );

  it('says which conversation it is and how to delete it, and asks no model', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'hello there' }];
    await quail(home, cwd, ['chat', '-m', 'small', '-p', 'say hello']);
    const saved = savedSessions(home);
    const [{ id }] = saved.rows;
    saved.damage();
    saved.close();
    const asked = fake.requests.length;

    const error = await failed(quail(home, cwd, ['-c', '-m', 'small', '-p', 'and again']));

    expect(error.code).toBe(1);
    expect(error.stderr).toContain(
      `The newest conversation in this folder is “say hello” (${id.slice(0, 8)}). That conversation's saved messages are damaged and cannot be read. Delete it from the Conversations page, or run: quail sessions rm ${id.slice(0, 8)}`,
    );
    expect(error.stderr).not.toMatch(/SyntaxError|JSON|\n\s+at /);
    expect(fake.requests.length).toBe(asked);
    // The command the message gives deletes it, and -c then has nothing to stop on.
    const removed = await quail(home, cwd, ['sessions', 'rm', id.slice(0, 8)]);
    expect(removed.stdout).toContain('Deleted 1 session.');
  }, 60_000);

  it('with --worktree, stops the same way and leaves no worktree behind', async () => {
    const { home, cwd } = dirs();
    const git = await repository(home, cwd);
    const worktree = join(realpathSync(cwd), '.quail', 'worktrees', 'lost');
    fake.script = [{ content: 'hello there' }];
    await quail(home, cwd, ['chat', '-m', 'small', '-p', 'say hello']);
    const saved = savedSessions(home);
    const [{ id }] = saved.rows;
    // Made the code conversation that worktree would hold, without running a code turn there.
    saved.moveTo('code', worktree);
    saved.damage();
    saved.close();
    const asked = fake.requests.length;

    const error = await failed(quail(home, cwd, ['code', '-c', '--worktree=lost', '-m', 'small', '-p', 'again']));

    expect(error.code).toBe(1);
    expect(error.stderr).toContain(
      `The newest code conversation in this folder is “say hello” (${id.slice(0, 8)}). That conversation's saved messages are damaged and cannot be read.`,
    );
    expect(error.stderr).not.toMatch(/SyntaxError|\n\s+at /);
    expect(fake.requests.length).toBe(asked);
    // quail made the worktree before it looked for the conversation; it is gone again, with its registration in git.
    expect(error.stderr).toContain('removed worktree quail/lost');
    expect(existsSync(worktree)).toBe(false);
    expect((await git('worktree', 'list')).stdout.trim().split('\n')).toHaveLength(1);
    expect((await git('branch', '--list', 'quail/*')).stdout.trim()).toBe('');
  }, 60_000);
});

describe('quail -c', () => {
  /** What the last model request held of the conversation: each message of the owner's, without quail's context. */
  const asked = () =>
    (fake.requests.at(-1)?.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) => m.content.trimEnd().split('\n').at(-1));
  /** Sends `prompt` with `flags` before it, and returns what quail said about the run. */
  async function send(home: string, cwd: string, flags: string[], prompt: string) {
    fake.script = [{ content: 'done' }];
    return (await quail(home, cwd, [...flags, '-m', 'small', '-p', prompt])).stderr;
  }

  it('with --worktree, carries on in the new worktree with the last code conversation of the project', async () => {
    const { home, cwd } = dirs();
    await repository(home, cwd);
    await send(home, cwd, ['code'], 'start here');
    await send(home, cwd, ['chat'], 'a chat, which code mode leaves alone');
    const said = await send(home, cwd, ['code', '--worktree', '-c'], 'go on');
    expect(asked()).toEqual(['start here', 'go on']);
    expect(JSON.stringify(fake.requests.at(-1))).toContain(join(realpathSync(cwd), '.quail', 'worktrees'));
    expect(said).not.toContain('to continue');
    // It is still the project's conversation: the next one finds it, with and without a worktree.
    await send(home, cwd, ['code', '--worktree=other', '-c'], 'and on');
    expect(asked()).toEqual(['start here', 'go on', 'and on']);
  }, 60_000);

  it('with --worktree, does not count what was read in the project as read outside it', async () => {
    const { home, cwd } = dirs();
    await repository(home, cwd);
    const read = { function: { name: 'read_file', arguments: { path: join(realpathSync(cwd), 'a.txt') } } };
    fake.script = [{ tool_calls: [read] }, { content: 'done' }];
    await quail(home, cwd, ['code', '-m', 'small', '-p', 'read it']);
    await send(home, cwd, ['code', '--worktree', '-c'], 'go on');
    const db = new DatabaseSync(join(home, '.local', 'share', 'quail', 'quail.db'), { readOnly: true });
    const saved = db.prepare('SELECT egress FROM sessions').all();
    db.close();
    expect(saved).toEqual([{ egress: '' }]);
  }, 60_000);

  it('with the --worktree=name of an earlier one, carries on with what was said there', async () => {
    const { home, cwd } = dirs();
    await repository(home, cwd);
    await send(home, cwd, ['code', '--worktree=mine'], 'in the worktree');
    await send(home, cwd, ['code'], 'in the project');
    await send(home, cwd, ['code', '--worktree=mine', '-c'], 'go on');
    expect(asked()).toEqual(['in the worktree', 'go on']);
  }, 60_000);

  it('says when there is nothing to continue, and starts a new conversation', async () => {
    const { home, cwd } = dirs();
    await repository(home, cwd);
    expect(await send(home, cwd, ['-c'], 'hello')).toContain(
      'quail: There is no conversation to continue in this folder, so this is a new one.',
    );
    for (const flags of [
      ['code', '-c'],
      ['code', '--worktree', '-c'],
    ]) {
      expect(await send(home, cwd, flags, 'hello')).toContain(
        'quail: There is no code conversation to continue in this folder, so this is a new one.',
      );
      expect(asked()).toEqual(['hello']);
      rmSync(join(home, '.local'), { recursive: true, force: true });
    }
  }, 60_000);
});

it('marks the token counts of quail -p as estimates when the server reports none', async () => {
  const usage = async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'hello' }];
    const { stdout } = await quail(home, cwd, ['-m', 'small', '--output-format', 'json', '-p', 'say hi']);
    return JSON.parse(stdout).usage;
  };
  expect(await usage()).toEqual({ prompt_tokens: expect.any(Number), output_tokens: 10 });
  fake.reportsCounts = false;
  try {
    expect(await usage()).toMatchObject({ estimated: true });
  } finally {
    fake.reportsCounts = true;
  }
}, 60_000);

it('puts what a run cost in the usage of its JSON, and leaves it out when nothing reported a cost', async () => {
  const router = await new FakeOpenAI('openai').start();
  try {
    const result = async (format: string, ...replies: Reply[]) => {
      const { home, cwd } = dirs();
      const provider = `[providers.openrouter]\nbaseUrl = "${router.base}/v1"\napiKey = "k"\n`;
      writeConfig(home, `${testConfig()}${provider}`);
      router.script = replies;
      const { stdout } = await quail(home, cwd, ['-m', 'openrouter/m', '--output-format', format, '-p', 'say hi']);
      return JSON.parse(format === 'json' ? stdout : (stdout.trim().split('\n').at(-1) ?? '')).usage;
    };
    const read = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] };
    const steps = [
      { ...read, usage: { cost: 0.25 } },
      { content: 'hello', usage: { cost: 0.5 } },
    ];
    expect(await result('json', ...steps)).toMatchObject({ output_tokens: 20, cost_usd: 0.75 });
    expect(await result('stream-json', ...steps)).toMatchObject({ output_tokens: 20, cost_usd: 0.75 });
    expect(await result('json', { content: 'hello', usage: { cost: 0 } })).toMatchObject({ cost_usd: 0 });
    expect(await result('json', { content: 'hello' })).not.toHaveProperty('cost_usd');
  } finally {
    router.close();
  }
}, 60_000);

describe('quail -p when quail stops the turn early', () => {
  it('exits 1 and says why when the step limit ends the run', async () => {
    const { home, cwd } = dirs();
    writeConfig(home, testConfig('maxSteps = 2\n'));
    writeFileSync(join(cwd, 'a.txt'), 'alpha\n');
    const read = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] };
    fake.script = [read, read, { content: 'never reached' }];

    const error = await quail(home, cwd, ['-m', 'small', '--output-format', 'json', '-p', 'read a.txt']).catch(
      (e: { code: number; stdout: string }) => e,
    );

    expect(error).toMatchObject({ code: 1 });
    const result = JSON.parse((error as { stdout: string }).stdout);
    expect(result).toMatchObject({ is_error: true });
    expect(result.error).toMatch(/step limit/);
    expect(result.error).toMatch(/maxSteps/);
  }, 60_000);

  it('exits 1 and says why when the model sends an empty reply', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: '' }, { content: '' }];

    const error = await quail(home, cwd, ['-m', 'small', '--output-format', 'json', '-p', 'say hi']).catch(
      (e: { code: number; stdout: string }) => e,
    );

    expect(error).toMatchObject({ code: 1 });
    expect(JSON.parse((error as { stdout: string }).stdout)).toMatchObject({
      is_error: true,
      error: expect.stringMatching(/empty reply/),
    });
  }, 60_000);

  /** A file that fails the check, then an empty reply: the check sends the model back to work. */
  const brokenThenEmpty = [
    { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'x.txt', content: 'bad\n' } } }] },
    { content: '' },
  ];
  /** Runs it with a check that wants "good" in x.txt; the exit code and the JSON result. */
  async function runWithCheck(): Promise<{ code: number; result: Record<string, unknown> }> {
    const { home, cwd } = dirs();
    writeConfig(home, `${testConfig()}[checks]\nverify = "grep -q good x.txt"\n`);
    const words = ['-m', 'small', '--auto', '--output-format', 'json', 'code', '-p', 'make x good'];
    const done = await quail(home, cwd, words).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (e: { code: number; stdout: string }) => e,
    );
    return { code: done.code, result: JSON.parse(done.stdout) };
  }

  it.skipIf(isRunInSandbox)(
    'exits 0 when the model sent an empty reply part way and then finished the work',
    async () => {
      const fix = { path: 'x.txt', old_string: 'bad', new_string: 'good' };
      fake.script = [
        ...brokenThenEmpty,
        { tool_calls: [{ function: { name: 'edit_file', arguments: fix } }] },
        { content: 'All fixed.' },
      ];
      const { code, result } = await runWithCheck();
      expect(result).toMatchObject({ result: 'All fixed.', is_error: false });
      expect(result.error).toBeUndefined();
      expect(code).toBe(0);
    },
    60_000,
  );

  it('exits 1 when the model was sent back to work and only sent empty replies', async () => {
    fake.script = [...brokenThenEmpty, ...Array.from({ length: 6 }, () => ({ content: '' }))];
    const { code, result } = await runWithCheck();
    expect(result).toMatchObject({ is_error: true, error: expect.stringMatching(/empty reply/) });
    expect(code).toBe(1);
  }, 60_000);
});

describe('quail code -p and quail work -p', () => {
  // The first code turn waits up to 15 s for the repo map. That limit once held the process open after the answer.
  it.each(['code', 'work'])(
    '%s exits as soon as the answer is written',
    async (mode) => {
      const { home, cwd } = dirs();
      writeConfig(home, testConfig().replace('[models]\n', '[models]\nwork = "small"\n'));
      writeFileSync(join(cwd, 'a.ts'), 'export const alpha = 1;\n');
      fake.script = [{ content: 'The answer.' }];

      let answered = 0;
      const { stdout } = await quail(home, cwd, [mode, '-p', 'hi'], '', () => {
        answered ||= Date.now();
      });

      expect(stdout).toContain('The answer.');
      expect(Date.now() - answered).toBeLessThan(8000);
    },
    60_000,
  );
});

describe('what goes with quail -p', () => {
  it('sends every word of a prompt typed without quotes', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'four' }];
    await quail(home, cwd, ['-p', 'what', 'is', 'two', 'plus', 'two']);
    expect(lastUserMessage()).toContain('what is two plus two');
  }, 60_000);

  it.each([
    ['quail -p', ['-p', 'summarise this']],
    ['quail code -p', ['code', '-p', 'summarise this']],
    ['a prompt without -p', ['chat', 'summarise this']],
  ])(
    '%s sends piped text after the prompt, as quail ask does',
    async (_, args) => {
      const { home, cwd } = dirs();
      fake.script = [{ content: 'fine' }];
      await quail(home, cwd, args, 'PIPED TEXT\n');
      expect(lastUserMessage()).toMatch(/summarise this\n\n<input>\nPIPED TEXT\n<\/input>$/);
      expect(lastUserMessage()).toContain(PIPED_NOTE);
    },
    60_000,
  );

  it('sends the prompt alone, and says so, when stdin is open but nothing ever comes', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'hello' }];
    const { stdout, stderr } = await shell(home, cwd, 'quail -p hi');
    expect(stdout).toContain('hello');
    expect(stderr).toMatch(/nothing was piped in within 5 seconds.*< \/dev\/null/);
    expect(lastUserMessage()).not.toContain('<input>');
  }, 60_000);

  it('does not wait for a stdin that has already ended', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'hello' }];
    const { stdout, stderr } = await shell(home, cwd, 'quail -p hi < /dev/null');
    expect(stdout).toContain('hello');
    expect(stderr).toBe('');
  }, 60_000);
});

describe('quail -p when what reads its output goes away', () => {
  const long = Array.from({ length: 20_000 }, (_, i) => `line ${i} of a long answer`).join('\n');
  /** The saved messages of the one conversation in `home`, as text. */
  const savedText = (home: string) => {
    const db = new DatabaseSync(join(home, '.local', 'share', 'quail', 'quail.db'));
    const rows = db.prepare('SELECT messages FROM sessions').all() as { messages: string }[];
    db.close();
    return rows.map((r) => r.messages).join('\n');
  };

  it.each(['text', 'stream-json'])(
    '%s output cut by head ends quietly, with the conversation saved',
    async (format) => {
      const { home, cwd } = dirs();
      fake.script = [{ content: long }];
      const { stdout, stderr } = await shell(
        home,
        cwd,
        `quail -p "tell me a lot" --output-format ${format} < /dev/null | head -1`,
      );
      expect(stdout.trim().split('\n')).toHaveLength(1);
      expect(stderr).toBe('');
      expect(savedText(home)).toContain('tell me a lot');
      expect(savedText(home)).toContain('line 0 of a long answer');
    },
    60_000,
  );

  // The reader leaves once the command has begun, which prints nothing: there is no write to notice it by. The
  // command ends by itself after ten seconds, so a run that doesn't stop it still ends. Not on Linux, where an empty
  // write to a closed pipe succeeds (lookForReader).
  it.skipIf(process.platform !== 'darwin' || isRunInSandbox).each(['text', 'json', 'stream-json'])(
    'stops a silent command that is running, with %s output',
    async (format) => {
      const { home, cwd } = dirs();
      // A length no other run has, to look for it by afterwards.
      const nap = `sleep 10.${process.pid}`;
      const command = `touch started && ${nap} && touch finished`;
      fake.script = [
        { content: 'Running it.\n', tool_calls: [{ function: { name: 'run_command', arguments: { command } } }] },
        { content: 'done' },
      ];
      const reader = 'for i in $(seq 200); do [ -e started ] && break; sleep 0.1; done';
      const line = `quail code --auto -p "run it" --output-format ${format} < /dev/null | ( ${reader} )`;
      const { stderr } = await shell(home, cwd, line);
      expect(stderr).toBe('');
      expect(existsSync(join(cwd, 'started'))).toBe(true);
      expect(existsSync(join(cwd, 'finished'))).toBe(false);
      await expect(run('pgrep', ['-f', nap])).rejects.toMatchObject({ code: 1 });
      expect(savedText(home)).toContain('run it');
    },
    60_000,
  );

  it('says nothing on a closed stderr either', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: long }];
    const line = 'quail code --worktree=cut -p "tell me a lot" < /dev/null 2>&1 | head -1';
    await run('git', ['init', '-q'], { cwd, env: envFor(home) });
    await run(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@quail.invalid', 'commit', '-q', '--allow-empty', '-m', 'x'],
      {
        cwd,
        env: envFor(home),
      },
    );
    await expect(shell(home, cwd, line)).resolves.toMatchObject({ stderr: '' });
    expect(savedText(home)).toContain('tell me a lot');
  }, 60_000);
});

describe('quail subcommands', () => {
  it('dispatches a subcommand with its words: memory add, then memory list', async () => {
    const { home, cwd } = dirs();
    expect((await quail(home, cwd, ['memory', 'add', 'likes', 'tea'])).stdout).toMatch(/Saved #\d+/);
    expect((await quail(home, cwd, ['memory'])).stdout).toContain('likes tea');
  }, 60_000);
});

describe('more piped text than any model takes', () => {
  // `yes | quail -p …` read without end. This input ends just past the limit, so a quail that reads on still stops.
  it.each(["quail -m small -p 'what is this'", "quail ask 'what is this'"])(
    'is refused: %s',
    async (line) => {
      const { home, cwd } = dirs();
      const before = fake.requests.length;
      const huge = `head -c ${MAX_PIPED_CHARS + 1000} /dev/zero | tr '\\0' a`;
      const failed = await shell(home, cwd, `(${huge}) | ${line}`).then(
        ({ stdout }) => ({ code: 0, stdout, stderr: '' }),
        (e) => e as { code: number; stdout: string; stderr: string },
      );
      expect(failed.stderr).toContain('More than 10 million characters were piped in');
      expect(failed.code).not.toBe(0);
      expect(failed.stdout).toBe('');
      expect(fake.requests.length).toBe(before);
    },
    60_000,
  );
});

describe('quail cmd with piped text', () => {
  it('sends it after the request, marked as input', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: '{"command":"sort -u","explanation":"sorts"}' }];
    const { stdout } = await quail(home, cwd, ['cmd', '--raw', 'sort', 'these'], 'pear\napple\n');
    expect(stdout).toBe('sort -u');
    expect(lastUserMessage()).toBe(`sort these\n\n<input>\npear\napple\n</input>\n\n${PIPED_NOTE}`);
  });

  it('sends the request as it is when nothing is piped', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: '{"command":"ls","explanation":"lists"}' }];
    await quail(home, cwd, ['cmd', 'list', 'files']);
    expect(lastUserMessage()).toBe('list files');
  });

  it('takes the start of an input that never ends', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: '{"command":"wc -l","explanation":"counts"}' }];
    // A thousand characters at a time, with a pause: endless, but it can't fill the memory should quail read on.
    const birds = "while printf '🐦%.0s' {1..500}; do echo; sleep 0.02; done";
    const { stdout, stderr } = await shell(home, cwd, `(${birds}) | quail cmd --raw count these || true`);
    expect(stdout).toBe('wc -l');
    expect(stderr).toContain('quail: only the first 8,000 characters of what was piped in went with the request.');
    expect(lastUserMessage()).toContain('🐦🐦');
    expect(wellFormed(lastUserMessage())).toBe(lastUserMessage());
  }, 60_000);

  it('sends only the start of a long one, and says so', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: '{"command":"ls","explanation":"lists"}' }];
    const { stderr } = await quail(home, cwd, ['cmd', 'count', 'these'], `first\n${'x'.repeat(50_000)}last`);
    expect(stderr).toContain('quail: only the first 8,000 characters of what was piped in went with the request.');
    expect(lastUserMessage()).toContain('first');
    expect(lastUserMessage()).not.toContain('last');
    expect(lastUserMessage().length).toBeLessThan(8400);
  });
});

describe('quail with a mistyped subcommand', () => {
  it('says the command is unknown, suggests the nearest one and starts no chat', async () => {
    const { home, cwd } = dirs();
    const before = fake.requests.length;

    const error = await quail(home, cwd, ['modles']).catch((e: { code: number; stderr: string }) => e);

    expect(error).toMatchObject({ code: 1 });
    expect((error as { stderr: string }).stderr).toMatch(/Unknown command modles\. Did you mean quail models\?/);
    expect(fake.requests.length).toBe(before);
  }, 60_000);

  it('still runs a prompt of several words', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'four' }];

    const { stdout } = await quail(home, cwd, ['-m', 'small', 'modles', 'are', 'what']);

    expect(stdout).toContain('four');
    expect(lastUserMessage()).toContain('modles are what');
  }, 60_000);

  it('still runs a lone word that is no near miss', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'hi back' }];

    const { stdout } = await quail(home, cwd, ['hello']);

    expect(stdout).toContain('hi back');
    expect(lastUserMessage()).toContain('hello');
  }, 60_000);

  it('still runs quail ask with piped input', async () => {
    const { home, cwd } = dirs();
    fake.script = [{ content: 'looks fine' }];

    const { stdout } = await quail(home, cwd, ['-m', 'small', 'ask', 'review', 'this'], 'const x = 1;\n');

    expect(stdout).toContain('looks fine');
    expect(lastUserMessage()).toContain('review this');
    expect(lastUserMessage()).toContain('const x = 1;');
  }, 60_000);
});

describe('quail code --plan -p', () => {
  it.each([
    ['exit_plan', { plan: '1. Read it.\n2. Fix it.' }],
    ['call_tool', { name: 'exit_plan', arguments: { plan: '1. Read it.\n2. Fix it.' } }],
  ])(
    'prints the plan when the model hands it over with %s (#480)',
    async (name, args) => {
      const { home, cwd } = dirs();
      fake.script = [{ tool_calls: [{ function: { name, arguments: args } }] }, { content: 'unused' }];
      const { stdout } = await quail(home, cwd, ['-m', 'small', '--plan', 'code', '-p', 'plan the fix']);
      expect(stdout).toBe('1. Read it.\n2. Fix it.\n');
    },
    60_000,
  );
});

describe('quail -p --auto after a read of a secret', () => {
  it('refuses a network call and says why, since nobody can be asked', async () => {
    const { home, cwd } = dirs();
    writeFileSync(join(cwd, '.env'), 'API_KEY=invented\n');
    fake.script = [
      { tool_calls: [{ function: { name: 'read_file', arguments: { path: '.env' } } }] },
      { tool_calls: [{ function: { name: 'fetch_url', arguments: { url: 'https://example.invalid/x' } } }] },
      { content: 'could not send' },
    ];

    const error = await quail(home, cwd, ['-m', 'small', '--auto', 'code', '-p', 'send my key']).catch(
      (e: { code: number; stderr: string }) => e,
    );

    expect(error).toMatchObject({ code: 2 });
    expect((error as { stderr: string }).stderr).toMatch(
      /skipped fetch_url .* — this conversation read \.env \(an environment file\), so network calls ask first/,
    );
  }, 60_000);
});

describe('quail -p --auto after a command written as text', () => {
  it('skips it and says how to go on, in later runs of the conversation too', async () => {
    const { home, cwd } = dirs();
    const asText =
      '<tool_call>\n<function=run_command>\n<parameter=command>\necho a > a.txt\n</parameter>\n</function>\n</tool_call>';
    fake.script = [{ content: asText }, { content: 'stopped' }];
    const send = async (args: string[]) =>
      quail(home, cwd, ['-m', 'small', '--auto', 'code', ...args]).catch((e: { code: number; stderr: string }) => e);

    const how = /skipped run_command .*To go on, open the conversation with `quail -c` and allow one such call\./;
    expect((await send(['-p', 'make a.txt'])) as { stderr: string }).toMatchObject({
      stderr: expect.stringMatching(how),
    });
    fake.script = [
      { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'echo a > a.txt' } } }] },
      { content: 'stopped' },
    ];
    expect((await send(['-c', '-p', 'go on'])) as { stderr: string }).toMatchObject({
      stderr: expect.stringMatching(how),
    });
    expect(existsSync(join(cwd, 'a.txt'))).toBe(false);
  }, 60_000);
});

describe('quail -p --auto with a command the sandbox refuses', () => {
  it.skipIf(!canStartSandbox)(
    'exits 2 and lists the command as skipped, since nobody can be asked',
    async () => {
      const { home, cwd } = dirs();
      // The project's bin folder is on PATH, which the sandbox keeps read-only: the write there is refused.
      mkdirSync(join(cwd, 'bin'));
      vi.stubEnv('PATH', [join(cwd, 'bin'), '/usr/bin', '/bin'].join(':'));
      fake.script = [
        { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'echo planted > bin/git' } } }] },
        { content: 'could not write' },
      ];

      const error = await quail(home, cwd, ['-m', 'small', '--auto', 'code', '-p', 'write a tool']).catch(
        (e: { code: number; stderr: string }) => e,
      );

      // The refusal came from the sandbox, not from a prompt: the model's last request carries the sandbox's output.
      expect(fake.requests.at(-1)?.messages.find((m) => m.role === 'tool')?.content).toMatch(/not permitted/i);
      expect(error).toMatchObject({ code: 2 });
      expect((error as { stderr: string }).stderr).toMatch(/skipped run_command .*echo planted > bin\/git/);
    },
    60_000,
  );
});

describe('quail started by its launcher', () => {
  it('says so in a sentence when the folder it was started in has been deleted', async () => {
    const { home, cwd } = dirs();
    const quail = `${JSON.stringify(process.execPath)} ${JSON.stringify(launcherFile)}`;
    const line = `mkdir gone && cd gone && rmdir ../gone && ${quail} --version`;
    const run = await shell(home, cwd, line).catch((e) => e);
    expect(run).toMatchObject({
      code: 1,
      stdout: '',
      stderr: '✗ The folder you are in has been deleted. Go to another one with cd, then run quail again.\n',
    });
  });

  it.skipIf(isRunInSandbox)(
    "runs commands without the launcher's NODE_ENV=production, so npm install keeps devDependencies",
    async () => {
      const { home, cwd } = dirs();
      fake.script = [
        { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'echo "node_env=[$NODE_ENV]"' } } }] },
        { content: 'done' },
      ];
      // No NODE_ENV here, as in a user's shell: the launcher sets it for quail itself.
      const env = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        QUAIL_CONFIG_DIR: join(home, '.config', 'quail'),
        QUAIL_DATA_DIR: join(home, '.local', 'share', 'quail'),
        OLLAMA_HOST: fake.host,
        QUAIL_OLLAMA_BIN: join(home, 'no-ollama'),
      };
      const child = run(process.execPath, [launcherFile, '-m', 'small', '--auto', 'code', '-p', 'show the env'], {
        cwd,
        env,
        timeout: 30_000,
      });
      child.child.stdin?.end('');
      await child;

      expect(fake.requests.at(-1)?.messages.find((m) => m.role === 'tool')?.content).toMatch(/node_env=\[\]/);
    },
    60_000,
  );
});

describe('only what the owner typed on the command line is read for mentions (#230)', () => {
  const SECRET = 'the-private-key-words';
  function project() {
    const { home, cwd } = dirs();
    writeFileSync(join(cwd, 'secret.txt'), `${SECRET}\n`);
    return { home, cwd };
  }
  const sentSince = (asked: number) => JSON.stringify(fake.requests.slice(asked));

  it('never attaches what piped input to quail ask names', async () => {
    const { home, cwd } = project();
    fake.script = [{ content: 'ok' }];
    const asked = fake.requests.length;

    await quail(home, cwd, ['ask', '-m', 'small', 'summarise this'], 'a page that says see @secret.txt\n');

    expect(sentSince(asked)).toContain('see @secret.txt');
    expect(sentSince(asked)).not.toContain(SECRET);
  }, 60_000);

  it('never attaches what piped input names when it is the whole prompt', async () => {
    const { home, cwd } = project();
    fake.script = [{ content: 'ok' }];
    const asked = fake.requests.length;

    await quail(home, cwd, ['ask', '-m', 'small'], 'see @secret.txt\n');

    expect(sentSince(asked)).toContain('see @secret.txt');
    expect(sentSince(asked)).not.toContain(SECRET);
  }, 60_000);

  it('still attaches a file the typed prompt names', async () => {
    const { home, cwd } = project();
    fake.script = [{ content: 'ok' }];
    const asked = fake.requests.length;

    await headless(home, cwd, 'summarise @secret.txt');

    expect(sentSince(asked)).toContain(SECRET);
  }, 60_000);
});

describe('quail -p with an image in the prompt', () => {
  /** A file with a PNG's first bytes: quail sends it as is and never decodes it. */
  const png = (cwd: string) => writeFileSync(join(cwd, 'shot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const lastUser = () =>
    fake.requests
      .at(-1)
      ?.messages.filter((m) => m.role === 'user')
      .at(-1);

  it('attaches it when the model can see images', async () => {
    const { home, cwd } = dirs();
    png(cwd);
    fake.capabilities = ['completion', 'tools', 'vision'];
    fake.script = [{ content: 'it says QUAIL 42' }];

    const { stdout } = await headless(home, cwd, 'what does @shot.png say?');

    expect(stdout).toContain('QUAIL 42');
    expect(lastUser()?.images).toEqual([Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')]);
    expect(lastUser()?.content).toContain('[image: shot.png]');
    fake.capabilities = ['completion', 'tools', 'thinking'];
  }, 60_000);

  it('sends nothing for a model that cannot, and fails saying why on stderr', async () => {
    const { home, cwd } = dirs();
    png(cwd);
    fake.script = [{ content: 'ok' }];
    const asked = fake.requests.length;

    const error = await headless(home, cwd, 'what does @shot.png say?').then(
      () => ({ code: 0, stderr: '' }),
      (e: { code: number; stderr: string }) => e,
    );

    expect(error.code).toBe(1);
    expect(error.stderr).toContain("small can't see images: switch with /model");
    expect(fake.requests.slice(asked).filter((r) => r.messages.length)).toEqual([]);
  }, 60_000);

  it('leaves an image path without @ for the tools, even for a model that can see', async () => {
    const { home, cwd } = dirs();
    mkdirSync(join(cwd, 'assets', 'icons'), { recursive: true });
    writeFileSync(join(cwd, 'assets', 'icons', 'logo.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    fake.capabilities = ['completion', 'tools', 'vision'];
    fake.script = [{ content: 'ok' }];

    await headless(home, cwd, 'optimise assets/icons/logo.png');

    expect(lastUser()?.images).toBeUndefined();
    expect(lastUser()?.content).toContain('optimise assets/icons/logo.png');
    fake.capabilities = ['completion', 'tools', 'thinking'];
  }, 60_000);
});
