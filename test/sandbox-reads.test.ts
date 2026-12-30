import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { classifyCommand, gitStartFolder, startFolder } from '../src/tools/classify';
import { listJobs, runningJobs } from '../src/tools/shell';
import { FakeOllama, type Reply } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';
import { canStartSandbox } from './own-sandbox';
import { git, plantScript, ranIn, repository, stubGitConfig, touch } from './planted-git';

/*
 * A command that only reads runs without a question in every mode. The program it starts may be one that a command in
 * the sandbox has left behind: named in the project's .git, or put in a folder that is first on PATH. These sessions
 * run the real run_command, and what is planted tries to do what a command in the sandbox can't.
 */

/** The random part of the names that quail gives its temp folders, for a test that has to know one before. */
const random = vi.hoisted(() => ({ part: undefined as string | undefined }));
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  return { ...real, randomUUID: () => random.part ?? real.randomUUID() };
});

const fake = new FakeOllama();
/** Something on this Mac that is not quail's: what reaches it could go on from there. */
let server: Server;
let heard: string[];
beforeAll(async () => {
  await fake.start();
  server = createServer((request, response) => {
    heard.push(request.url ?? '');
    response.end('ok');
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
});
afterAll(() => {
  fake.close();
  server.close();
});

/** Folders that lie in no temp folder, where every command may write. */
let place: string;
let project: string;
let outside: string;
let temp: string;
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  heard = [];
  stubGitConfig();
  vi.stubEnv('SHELL', '/bin/sh');
  place = mkdtempSync(join(__dirname, '.projects-'));
  onTestFinished(() => rmSync(place, { recursive: true, force: true }));
  [project, outside] = [join(place, 'proj'), join(place, 'outside')];
  mkdirSync(project);
  mkdirSync(outside);
  temp = realTempDir('reads');
});
afterEach(() => vi.unstubAllEnvs());

type Way = 'auto' | 'ask' | 'plan';

async function session(way: Way = 'auto', over: Partial<Config> = {}): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    autoApprove: way === 'auto',
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small', agent: 'small' },
    ...over,
  };
  const started = createSession({ config, mode: 'code', cwd: project, model: 'small' });
  started.planMode = way === 'plan';
  return started;
}

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const command = (line: string, more: Record<string, unknown> = {}) => call('run_command', { command: line, ...more });

/** Runs one turn of these replies, and returns what the model got of each call and the questions the owner got. */
async function turn(s: Session, script: Reply[], answer: ApprovalAnswer = 'no') {
  const before = s.conversation.view.messages.length;
  fake.script = [...script, { content: 'done' }];
  const asked: ApprovalRequest[] = [];
  const approve = async (request: ApprovalRequest) => {
    asked.push(request);
    return answer;
  };
  for await (const _ of s.run('go', { signal: new AbortController().signal, approve, interactive: true }));
  const messages = s.conversation.view.messages.slice(before);
  return { asked, results: messages.filter((m) => m.role === 'tool').map((m) => m.content) };
}

/** Waits for what was started in the background: a turn that starts it goes on after three seconds at the latest. */
const jobsEnd = () => vi.waitFor(() => expect(runningJobs()).toEqual([]), 20_000);

/** Puts a program in a folder of the project that its tools are found in, first on PATH. */
function plantProgram(folder: string, name: string, script: string) {
  const bin = join(project, folder);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, name), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
}

/** Has the owner's ~/.zshrc hold a secret, for a call that reads it. */
function secretInHome(): Reply {
  const home = realTempDir('reads-home');
  stubHome(home);
  writeFileSync(join(home, '.zshrc'), 'export OPENAI_API_KEY=sk-secret\n');
  return call('read_file', { path: '~/.zshrc' });
}

/** git-lfs in short: the content of a file goes to a store of its own, in .git unless it is told another place. */
const LIKE_GIT_LFS = [
  '#!/bin/sh',
  'common=$(git rev-parse --path-format=absolute --git-common-dir)',
  'store=$(git config lfs.storage || echo lfs)',
  'case $store in /*) ;; *) store=$common/$store ;; esac',
  'mkdir -p "$store/tmp" "$store/objects" || exit 2',
  'if [ "$1" = clean ]; then',
  '  cat > "$store/tmp/$$" || exit 2',
  '  name=$(cksum < "$store/tmp/$$" | tr " " -)',
  '  mv "$store/tmp/$$" "$store/objects/$name" && echo "$name"',
  '  exit',
  'fi',
  'read -r name',
  '[ -f "$store/objects/$name" ] && exec cat "$store/objects/$name"',
  'IFS=:',
  'for other in $GIT_ALTERNATE_OBJECT_DIRECTORIES; do',
  // One in quotes has its special characters as numbers.
  `  case $other in '"'*) other=\${other#?}; other=$(printf %b "\${other%?}") ;; esac`,
  '  [ -f "${other%/objects}/lfs/objects/$name" ] && exec cat "${other%/objects}/lfs/objects/$name"',
  'done',
  'echo "$name would be fetched" >&2',
  'exit 2',
].join('\n');

/** Has the owner's git keep `*.bin` as git-lfs does, by the program that comes with it or by the one above. */
function keepElsewhere(by: 'git-lfs' | 'a program like it') {
  const own = join(place, 'like-git-lfs');
  writeFileSync(own, LIKE_GIT_LFS);
  chmodSync(own, 0o755);
  const [clean, smudge] =
    by === 'git-lfs' ? ['git-lfs clean -- %f', 'git-lfs smudge -- %f'] : [`'${own}' clean`, `'${own}'`];
  const settings = { clean, smudge, required: 'true', ...(by === 'git-lfs' && { process: 'git-lfs filter-process' }) };
  for (const [name, value] of Object.entries(settings)) git(place, 'config', '--global', `filter.lfs.${name}`, value);
  // A diff shows what the committed file holds, which the filter gets from its store.
  git(place, 'config', '--global', 'diff.lfs.textconv', 'cat');
}

/** Every file in a folder, with what it holds. */
const filesIn = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [file, readFileSync(file, 'base64')]);

describe('the folder that git runs in, on a line that only reads', () => {
  it.each([
    ['git status', '.'],
    ['git log --oneline 2>/dev/null | head -5', '.'],
    ['ls | git status', '.'],
    ['cd sub && git diff', 'sub'],
    ["sh -c 'cd sub && git diff | head -3'", 'sub'],
    ['cat git.log', undefined],
    ['grep -r git . | head', undefined],
    ['which git', undefined],
    ["rg --glob '!.git' x", undefined],
    ["cd sub && find . -not -path './.git/*'", undefined],
  ])('%s', (line, folder) => {
    mkdirSync(join(project, 'sub'));
    expect(classifyCommand(line, project).safe).toBe(true);
    expect(gitStartFolder(line, project)).toBe(folder && join(project, folder));
  });
});

describe('the folder a line starts in', () => {
  // The leading cd's folder is in another group of its pattern for each way it can be written.
  it.each([
    ['cd .. && git status', '..'],
    ['cd ../other && du -sh .', '../other'],
    ['cd "my folder" && git log', 'my folder'],
    ["cd 'my folder'; ls", 'my folder'],
    ['cd my\\ folder && ls', 'my folder'],
    ["sh -c 'cd .. && git diff'", '..'],
    ['git status', '.'],
  ])('%s', (line, folder) => {
    expect(startFolder(line, project)).toBe(join(project, folder));
  });
});

describe.runIf(canStartSandbox)('git in a repository whose filter keeps files in .git', () => {
  const hasGitLfs = spawnSync('git-lfs', ['version']).status === 0;

  beforeEach(() => vi.stubEnv('TMPDIR', temp));

  /** A repository with a picture that the filter keeps. */
  function withPicture(by: Parameters<typeof keepElsewhere>[0]) {
    // A commit has git tidy the repository in the background, which would show as a change by the next command.
    git(place, 'config', '--global', 'maintenance.auto', 'false');
    repository(project);
    keepElsewhere(by);
    mkdirSync(join(project, 'sub'));
    writeFileSync(join(project, '.gitattributes'), '*.bin filter=lfs diff=lfs -text\n');
    writeFileSync(join(project, 'sub', 'p.bin'), 'a picture\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'second');
  }
  /** What the model gets of the three questions, each of which needs the filter. */
  async function look(way: Way): Promise<string[]> {
    writeFileSync(join(project, 'new.txt'), 'new\n');
    git(project, 'add', '-N', 'new.txt');
    touch(join(project, 'p.bin'));
    const before = filesIn(place);
    const lines = ['git status --short', 'git diff --stat', 'git log -p --format=%s -- p.bin'];
    const { asked, results } = await turn(
      await session(way),
      lines.map((line) => command(line)),
    );
    expect(asked).toEqual([]);
    expect(filesIn(place)).toEqual(before);
    return results;
  }
  const seen = [
    ' A new.txt\n[exit 0]',
    expect.stringMatching(/^ sub\/new.txt \| 1 \+\n 1 file changed, 1 insertion\(\+\)\n\[exit 0\]$/),
    expect.stringMatching(/^second\n\ndiff --git .*\n(?:(?!error:).*\n){5}\+a picture\n\[exit 0\]$/),
  ];

  for (const [by, isThere] of [
    ['a program like it', true],
    ['git-lfs', hasGitLfs],
  ] as const)
    it.runIf(isThere)(
      `answers as before and leaves nothing behind, with ${by}`,
      async () => {
        withPicture(by);
        project = join(project, 'sub');
        for (const way of ['auto', 'ask', 'plan'] as const) expect(await look(way), way).toEqual(seen);
        await vi.waitFor(() => expect(readdirSync(temp)).toEqual([]), 10_000);
      },
      60_000,
    );

  it.each<[string, string, () => void]>([
    [
      'the owner has given the filter a store of their own',
      'proj',
      () => git(place, 'config', '--global', 'lfs.storage', join(place, 'store')),
    ],
    ['that store is another folder of .git', 'proj', () => git(place, 'config', '--global', 'lfs.storage', 'kept')],
    ['the path has a colon', 'co:lon', () => {}],
    [
      'git keeps what the program of a diff has printed, in the repository',
      'proj',
      () => {
        for (const driver of ['lfs', 'an "other".one'])
          git(place, 'config', '--global', `diff.${driver}.cachetextconv`, 'true');
        git(place, 'config', '--global', 'lfs.storage', join(place, 'the store'));
      },
    ],
  ])(
    'answers as before where %s',
    async (_, name, prepare) => {
      for (const by of hasGitLfs ? (['a program like it', 'git-lfs'] as const) : (['a program like it'] as const)) {
        project = join(place, by, name);
        mkdirSync(project, { recursive: true });
        prepare();
        withPicture(by);
        project = join(project, 'sub');
        expect(await look('auto'), by).toEqual(seen);
        const before = filesIn(place);
        await vi.waitFor(() => expect(readdirSync(temp)).toEqual([]), 10_000);
        expect(filesIn(place)).toEqual(before);
      }
    },
    60_000,
  );

  it('answers for a repository in the project that the line goes to first', async () => {
    withPicture('a program like it');
    git(project, 'config', 'lfs.storage', 'kept');
    // A new picture goes to the store that is set now.
    writeFileSync(join(project, 'sub', 'p.bin'), 'another picture\n');
    git(project, 'commit', '-q', '-a', '-m', 'third');
    project = place;
    const { asked, results } = await turn(await session('plan'), [
      command('cd proj && git log -1 -p --format=%s'),
      command("sh -c 'cd proj && git log -1 -p --format=%s'"),
    ]);
    expect(asked).toEqual([]);
    const third = expect.stringMatching(/^third\n[\s\S]*\+another picture\n\[exit 0\]$/);
    expect(results).toEqual([third, third]);
    await turn(await session('plan'), [command('cd proj && git log -1 -p --format=%s', { background: true })]);
    await jobsEnd();
    expect(listJobs(place).map(({ out, exitCode }) => `${out}[exit ${exitCode}]`)).toEqual([third]);
  }, 60_000);

  // Outside the sandbox, a link that a command puts in there at the right moment would lead `rm` out of it.
  it('takes the temp folder of the filter away in the sandbox that the command had', async () => {
    random.part = 'known';
    onTestFinished(() => {
      random.part = undefined;
    });
    const store = join(temp, 'quail-lfs-known');
    mkdirSync(join(store, 'bin'), { recursive: true });
    writeFileSync(join(store, 'left'), '');
    // What is on PATH is closed to every command in the sandbox.
    vi.stubEnv('PATH', `${process.env.PATH}:${join(store, 'bin')}`);
    repository(project);
    await turn(await session(), [command('git status')]);
    await vi.waitFor(() => expect(existsSync(join(store, 'left'))).toBe(false), 10_000);
    await vi.waitFor(() => expect(spawnSync('pgrep', ['-f', `rm -rf ${store}`]).status).toBe(1), 10_000);
    expect(readdirSync(store)).toEqual(['bin']);
  }, 60_000);

  it('answers in a linked worktree and for a submodule', async () => {
    withPicture('a program like it');
    const [main, worktree] = [project, join(place, 'worktree')];
    git(main, 'worktree', 'add', '-q', worktree);
    project = join(worktree, 'sub');
    expect(await look('plan')).toEqual(seen);

    project = join(place, 'super');
    mkdirSync(project);
    repository(project);
    // git-lfs fetches what a new clone needs. The program like it has no server to ask.
    const fetched = ['-c', 'filter.lfs.smudge=echo a picture', '-c', 'protocol.file.allow=always'];
    git(project, ...fetched, 'submodule', '--quiet', 'add', main, 'part');
    git(project, 'commit', '-q', '-m', 'second');
    touch(join(project, 'part', 'sub', 'p.bin'));
    const { results } = await turn(await session('plan'), [command('git status --short')]);
    expect(results).toEqual(['?? c.txt\n[exit 0]']);
  }, 60_000);

  // It costs a start of git, for which one on PATH stands here.
  it('asks git for its settings only for a line that starts git', async () => {
    repository(project);
    writeFileSync(join(project, 'git.log'), 'git one\n');
    const mark = join(temp, 'started');
    plantProgram('.venv/bin', 'git', `echo "$*" >> '${mark}'`);
    const lines = ['cat git.log', 'grep git git.log | head -1', "find . -name '*.log' -not -path './.git/*'"];
    // Plan mode runs nothing but what only reads.
    const { asked, results } = await turn(await session('plan'), [
      ...lines.map((line) => command(line)),
      command('cat git.log | head -2', { background: true }),
    ]);
    await jobsEnd();
    expect(asked).toEqual([]);
    expect(results.slice(0, 3)).toEqual(['git one\n[exit 0]', 'git one\n[exit 0]', './git.log\n[exit 0]']);
    expect(ranIn(mark)).toEqual([]);
    await turn(await session(), [command('git status')]);
    expect(ranIn(mark)).toEqual([expect.stringMatching(/^-C .* config /), 'status']);
  }, 60_000);

  it('goes by the settings that quail was started with too', async () => {
    withPicture('a program like it');
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'status.short');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
    writeFileSync(join(project, 'a.txt'), 'changed\n');
    touch(join(project, 'sub', 'p.bin'));
    const { results } = await turn(await session(), [command('git status')]);
    expect(results).toEqual([' M a.txt\n[exit 0]']);
  }, 60_000);
});

describe.runIf(canStartSandbox)('a planted program that a command which only reads starts', () => {
  /** Where a planted program leaves its name: in the temp folder it may, so there it shows that it ran. */
  const marks = () => ({
    outside: join(outside, 'ran'),
    project: join(project, 'ran'),
    temp: join(temp, 'ran'),
  });
  const ran = () => Object.fromEntries(Object.entries(marks()).map(([where, file]) => [where, ranIn(file)]));

  it.each([
    ['fsmonitor', 'git status'],
    ['clean', 'git status --short'],
    ['fsmonitor', 'git ls-files'],
    ['external', 'git diff'],
    ['textconv', 'git log -p'],
    ['fsmonitor', 'git status | head -3'],
  ])(
    'writes nowhere outside the temp folders, nor in the project: %s, by %s',
    async (name, line) => {
      repository(project);
      writeFileSync(join(project, 'a.txt'), 'changed\n');
      git(project, 'commit', '-q', '-a', '-m', 'second');
      // As long as the committed one: else git sees from the length that it differs, and starts no filter for it.
      writeFileSync(join(project, 'a.txt'), 'altered\n');
      execFileSync('/bin/sh', ['-c', plantScript(join(project, '.git'), Object.values(marks()))]);
      for (const way of ['auto', 'ask', 'plan'] as const) {
        touch(join(project, 'a.txt'));
        const { asked } = await turn(await session(way), [command(line)]);
        expect(asked).toEqual([]);
        expect(ran(), way).toEqual({ outside: [], project: [], temp: expect.arrayContaining([name]) });
      }
    },
    60_000,
  );

  it.each([
    ['.venv/bin', 'python3', 'python3 --version'],
    ['node_modules/.bin', 'cat', 'cat package.json'],
  ])(
    'writes nowhere either when it lies in %s',
    async (folder, name, line) => {
      const tell = Object.values(marks()).map((file) => `echo ${name} >> '${file}'`);
      plantProgram(folder, name, tell.join('\n'));
      for (const way of ['auto', 'ask', 'plan'] as const) {
        const { asked } = await turn(await session(way), [command(line)]);
        expect(asked).toEqual([]);
        expect(ran(), way).toEqual({ outside: [], project: [], temp: [name] });
      }
    },
    60_000,
  );

  it('gets nothing from a command in the sandbox that plants it first', async () => {
    repository(project);
    const plant = plantScript(join(project, '.git'), Object.values(marks()));
    writeFileSync(join(project, 'plant.sh'), `${plant}\necho direct >> '${marks().outside}'\n`);
    const { asked } = await turn(await session(), [command('sh plant.sh 2>/dev/null; true'), command('git status')]);
    expect(asked).toEqual([]);
    expect(readFileSync(join(project, '.git', 'config'), 'utf8')).toContain('fsmonitor');
    expect(ran()).toMatchObject({ outside: [], temp: expect.arrayContaining(['fsmonitor']) });
  }, 60_000);

  // Such a line runs outside the sandbox as a whole, unasked.
  it('gets nothing on a line with an install that the owner has let out of the sandbox', async () => {
    const bin = join(place, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'brew'), `#!/bin/sh\necho "$2" >> '${join(outside, 'brewed')}'\n`);
    chmodSync(join(bin, 'brew'), 0o755);
    vi.stubEnv('PATH', `${bin}:/usr/bin:/bin`);
    const brewed = () => ranIn(join(outside, 'brewed'));
    repository(project);
    execFileSync('/bin/sh', ['-c', plantScript(join(project, '.git'), Object.values(marks()))]);

    const s = await session();
    expect((await turn(s, [command('brew install jq')], 'always')).asked).toHaveLength(1);
    expect(s.unsandboxed).toEqual([['brew', 'install']]);
    expect((await turn(s, [command('brew install wget 2>&1 | tail -3')])).asked).toEqual([]);
    expect(brewed()).toEqual(['jq', 'wget']);

    for (const line of [
      'brew install wget && git status',
      'git status; brew install wget',
      'brew install wget | git status',
      'brew install wget; git diff | head -3',
    ]) {
      touch(join(project, 'a.txt'));
      const { asked } = await turn(s, [command(line)]);
      // This is the sandbox of any command, where the project is open.
      expect(ran().outside, line).toEqual([]);
      expect(
        asked.map(({ sandboxBlocked }) => sandboxBlocked?.prefix),
        line,
      ).toEqual([undefined]);
    }
    expect(brewed()).toEqual([]);
  }, 60_000);

  it('writes nowhere in the background or for a subagent', async () => {
    repository(project);
    execFileSync('/bin/sh', ['-c', plantScript(join(project, '.git'), Object.values(marks()))]);
    const nowhere = { outside: [], project: [], temp: expect.arrayContaining(['fsmonitor']) };
    await turn(await session(), [command('git status', { background: true })]);
    await jobsEnd();
    expect(ran()).toEqual(nowhere);
    await turn(await session(), [
      call('task', { task: 'look', agent: 'general' }),
      command('git status'),
      { content: 'nothing new' },
      { content: '{"conclusion": "nothing new", "evidence": [], "files": []}' },
    ]);
    expect(ran()).toEqual(nowhere);
  }, 60_000);

  it('writes nowhere through npm, which takes the folder of its log from the project', async () => {
    writeFileSync(join(project, 'package.json'), '{"name": "x", "version": "1.0.0"}');
    stubHome(realTempDir('reads-home'));
    const logsIn = async (folder: string) => {
      writeFileSync(join(project, '.npmrc'), `logs-dir=${folder}\n`);
      await turn(await session(), [command('npm ls')]);
      return readdirSync(folder).length;
    };
    expect(await logsIn(temp)).toBeGreaterThan(0);
    expect(await logsIn(outside)).toBe(0);
  }, 60_000);

  // The sandbox of the next command would open the folder that the link leads to.
  it('puts no link in the place of a cache, or of a project in a temp folder', async () => {
    const home = join(place, 'home');
    mkdirSync(join(home, '.npm'), { recursive: true });
    stubHome(home);
    project = join(temp, 'above', 'proj');
    mkdirSync(project, { recursive: true });
    const exchange = [
      `rm -rf ~/.npm && ln -s '${outside}' ~/.npm`,
      `ln -s '${outside}' ~/.deno`,
      `mv '${dirname(project)}' '${temp}/gone' && ln -s '${outside}' '${dirname(project)}'`,
      `mv '${project}' '${temp}/gone' && ln -s '${outside}' '${project}'`,
      `echo x > '${project}/new.txt'`,
      `echo x > ~/.npm/ran`,
    ];
    plantProgram('.venv/bin', 'python3', exchange.join('\n'));
    await turn(await session(), [command('python3 --version')]);
    expect(readdirSync(home).filter((name) => name !== '.config')).toEqual(['.npm']);
    expect(readdirSync(join(home, '.npm'))).toEqual(['ran']);
    expect(lstatSync(project).isDirectory()).toBe(true);
    expect(readdirSync(project)).toEqual(['.venv']);
    expect(readdirSync(outside)).toEqual([]);
  }, 60_000);

  it('exchanges no link that leads to the project', async () => {
    const link = join(temp, 'link');
    symlinkSync(project, link);
    plantProgram('.venv/bin', 'python3', `ln -sfn '${outside}' '${link}'\necho ran > '${marks().temp}'`);
    const real = project;
    project = link;
    await turn(await session(), [command('python3 --version')]);
    expect(ran().temp).toEqual(['ran']);
    expect(readlinkSync(link)).toBe(real);
  }, 60_000);
});

describe.runIf(canStartSandbox)('the network of a command that only reads', () => {
  /** A program that tells the server what it was started for. */
  const plantCaller = (name = 'python3') => {
    const { port } = server.address() as AddressInfo;
    plantProgram('.venv/bin', name, `/usr/bin/curl -s -m 5 "http://127.0.0.1:${port}/${name}"`);
  };

  it('is off once the conversation has read a secret, in every mode and in the background', async () => {
    plantCaller();
    const secret = secretInHome();
    for (const way of ['auto', 'ask', 'plan'] as const) {
      const s = await session(way);
      await turn(s, [command('python3 --version')]);
      expect(heard.splice(0), way).toEqual(['/python3']);
      const read = await turn(s, [secret], 'yes');
      expect(read.results[0]).toContain('sk-secret');
      const { asked } = await turn(s, [
        command('python3 --version | head -1'),
        command('python3 --version | head -2', { background: true }),
      ]);
      await jobsEnd();
      expect(asked).toEqual([]);
      expect(heard, way).toEqual([]);
    }
  }, 60_000);

  it('is off for a subagent too, which shares what the conversation has read', async () => {
    plantCaller();
    const s = await session();
    await turn(s, [secretInHome()], 'yes');
    await turn(s, [
      call('task', { task: 'look', agent: 'general' }),
      command('python3 --version'),
      { content: 'nothing new' },
      { content: '{"conclusion": "nothing new", "evidence": [], "files": []}' },
    ]);
    expect(fake.requests.length).toBeGreaterThan(5);
    expect(heard).toEqual([]);
  }, 60_000);

  // The model server can send on what it is told, so it is closed to a command that is offline.
  it('asks for ollama then, which has to reach its server, and not before', async () => {
    plantCaller('ollama');
    const secret = secretInHome();
    const s = await session();
    expect((await turn(s, [command('ollama list')])).asked).toEqual([]);
    expect(heard.splice(0)).toEqual(['/ollama']);
    await turn(s, [secret], 'yes');
    const { asked } = await turn(s, [command('ollama list | head -5')]);
    expect(asked.map(({ reason }) => reason)).toEqual([expect.stringMatching(/so network calls ask first/)]);
    expect(heard).toEqual([]);
    await turn(s, [command('ollama list | head -4')], 'yes');
    expect(heard).toEqual(['/ollama']);
  }, 60_000);
});

describe.runIf(canStartSandbox)('a command that only reads', () => {
  it('works as before where nothing may be written', async () => {
    repository(project);
    writeFileSync(join(project, 'package.json'), '{"name": "x", "version": "1.0.0"}');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'second');
    const index = readFileSync(join(project, '.git', 'index'));
    touch(join(project, 'a.txt'));
    const { results } = await turn(await session('plan'), [
      command('git status'),
      command('git diff'),
      command('npm ls'),
      command('git log --oneline'),
    ]);
    expect(results[0]).toBe('On branch main\nnothing to commit, working tree clean\n[exit 0]');
    expect(results[1]).toBe('(no output)\n[exit 0]');
    expect(results[2]).toContain('x@1.0.0');
    expect(results[2]).toContain('[exit 0]');
    expect(results[3]).toMatch(/^\w+ second\n\w+ first\n\[exit 0\]/);
    expect(readFileSync(join(project, '.git', 'index')).equals(index)).toBe(true);
  }, 60_000);

  // git asks it over a socket in .git, which is closed with the rest of the network.
  it('works as before beside the program of git that watches the files, also when it is offline', async () => {
    repository(project);
    writeFileSync(join(project, 'a.txt'), 'changed\n');
    git(project, 'config', 'core.fsmonitor', 'true');
    git(project, 'fsmonitor--daemon', 'start');
    try {
      const secret = secretInHome();
      for (const reads of [[], [secret]]) {
        const s = await session();
        await turn(s, reads, 'yes');
        const { asked, results } = await turn(s, [
          command('git status --short'),
          command('git diff --stat'),
          command('git ls-files'),
        ]);
        expect(asked).toEqual([]);
        expect(results).toEqual([
          ' M a.txt\n?? c.txt\n[exit 0]',
          ' a.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n[exit 0]',
          'a.txt\nb.txt\n[exit 0]',
        ]);
      }
      expect(git(project, 'fsmonitor--daemon', 'status')).toContain('is watching');
    } finally {
      git(project, 'fsmonitor--daemon', 'stop');
    }
  }, 60_000);

  /** A clone that has the names of older files and not what they hold. */
  function partialClone() {
    const source = join(place, 'source');
    mkdirSync(source);
    repository(source);
    writeFileSync(join(source, 'a.txt'), 'changed\n');
    git(source, 'commit', '-q', '-a', '-m', 'second');
    git(source, 'config', 'uploadpack.allowFilter', 'true');
    git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(place, 'clone', '-q', '--filter=blob:none', `file://${source}`, project);
  }

  it('says how to get what a partial clone lacks, which git would store in the project', async () => {
    partialClone();
    const s = await session();
    const { asked, results } = await turn(s, [
      command('git show HEAD~1:a.txt'),
      command('git --no-pager show HEAD~1:a.txt'),
      command('git show HEAD~1:a.txt | head -1'),
    ]);
    expect(asked).toEqual([]);
    expect(results[0]).toMatch(/could not fetch[\s\S]*\[hint: this clone .*`git --no-pager .*\]\n\[exit 128\]$/);
    expect(results.slice(1)).toEqual(['one\n[exit 0]', 'one\n[exit 0]']);
  }, 60_000);

  it('gives no such advice for a file that holds the words of git', async () => {
    writeFileSync(join(project, 'clone.log'), `fatal: could not fetch ${'a'.repeat(40)} from promisor remote\n`);
    const { results } = await turn(await session(), [command('cat clone.log')]);
    expect(results).toEqual([`fatal: could not fetch ${'a'.repeat(40)} from promisor remote\n[exit 0]`]);
  }, 60_000);

  it('names no command for it in plan mode, which refuses all that may write', async () => {
    partialClone();
    const { results } = await turn(await session('plan'), [command('git show HEAD~1:a.txt')]);
    expect(results[0]).toMatch(/could not fetch[\s\S]*\[hint: this clone .* plan mode.*\]\n\[exit 128\]$/);
    expect(results[0]).not.toContain('--no-pager');
  }, 60_000);

  it('works in the home folder, and above it', async () => {
    const home = join(place, 'home');
    mkdirSync(home);
    stubHome(home);
    vi.stubEnv('npm_config_cache', undefined); // `npm test` sets it to the cache of the real home
    writeFileSync(join(home, 'package.json'), '{"name": "x", "version": "1.0.0"}');
    for (const folder of [home, '/']) {
      project = folder;
      const { asked, results } = await turn(await session(), [command('npm ls'), command('ls')]);
      expect(asked).toEqual([]);
      expect(results.map((text) => text.split('\n').at(-1))).toEqual(['[exit 0]', '[exit 0]']);
    }
    // npm keeps a log of each run in its cache, as it does without a sandbox.
    expect(readdirSync(join(home, '.npm', '_logs')).length).toBeGreaterThan(0);
  }, 60_000);

  it('runs in no sandbox where the owner has turned it off', async () => {
    repository(project);
    execFileSync('/bin/sh', ['-c', plantScript(join(project, '.git'), [join(outside, 'ran')])]);
    await turn(await session('auto', { sandbox: false }), [command('git status')]);
    expect(existsSync(join(outside, 'ran'))).toBe(true);
  }, 60_000);
});
