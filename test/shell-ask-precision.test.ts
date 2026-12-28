import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand, commandReadTaint } from '../src/tools/classify';
import { secretTextReason } from '../src/tools/sensitive';

// Bugs where auto mode asked for a command that only reads, and neighbours that must keep asking (#267-#274).
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-askprec-')));
const home = join(root, 'home');
const cwd = join(root, 'proj');

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  mkdirSync(join(cwd, 'src'), { recursive: true });
  mkdirSync(join(root, 'other'), { recursive: true });
  writeFileSync(join(root, 'other', '.env'), 'API_KEY=fake');
  writeFileSync(join(root, 'other', 'readme.md'), 'x');
  mkdirSync(home, { recursive: true });
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const danger = (command: string) => classifyCommand(command, cwd).danger;

describe('#271 a quiet redirect does not make eval or cd in a word a danger', () => {
  it.each(['npm run eval 2>&1 | tail -20', 'git commit -m "add cd command" 2>&1', 'npm run eval >/dev/null'])(
    'runs %j',
    (command) => {
      expect(danger(command)).toBeUndefined();
    },
  );
  it.each([
    'eval "$x" 2>&1',
    'echo $(date) 2>&1',
    'cd /usr/local && rm x',

    'cd /tmp 2>&1; ls',
    'git -C /tmp status 2>&1 > out',
  ])('still asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
  });
});

describe('#269 a secret marker matches a whole name, not the start of a longer word', () => {
  it.each([
    'cat src/environment.ts',
    'ls environments',
    'npm run build -- --environment=production',
    'grep -rn environment docs',
    "grep -rn 'this.awsRegion' src",
    'cat src/credentialsProvider.ts',
  ])('runs %j and does not taint', (command) => {
    expect(danger(command)).toBeUndefined();
    expect(secretTextReason(command)).toBeUndefined();
  });
  it.each([
    'cat /proc/1/environ',
    'cat /proc/self/environ | tr "\\0" "\\n"',
    'cat ~/.aws/credentials',
    'cd ~ && cat .aws/config',
    'cat ~/.aws',
    'ls ~/.aws*',
    'D=/root/; cat $D.ssh/id_rsa',
    'python3 -c "import os; print(os.environ[\'KEY\'])"',
    'cat ~/.npmrc.bak',
    'cat credentials.json',
    'cat credentials_prod.json',
    'cat ./credentials_backup',
    'cat aws_credentials_old',
    'cat credentials2.json',
    'cat ./environ_dump',
    'cat /proc/12/environ_x',
    'cat .ssh_backup/id_rsa',
    'cat my_gcloud2',
    'cat ./foo_history2',
    'cat ./keychains_export',
    'cat ~/.ssh_config',
    'cat ~/.zsh_history2',
    'cat ~/.npmrc_old',
    'cat ~/.pgpass1',
    'cat ~/Documents/credentials_prod',
    'cat /proc/1/environ2',
  ])('still asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
    expect(secretTextReason(command)).toBeDefined();
    expect(commandReadTaint(command, cwd)).toBeDefined();
  });
});

describe('#270 a search that only excludes .git does not ask', () => {
  it.each([
    "find . -name '*.ts' -not -path './.git/*'",
    "find . -type f -not -path '*/.git/*' | head -20",
    "grep -rn TODO . | grep -v '.git/'",
    "grep -rn TODO . --exclude-dir=.git/ --exclude-dir '.git/'",
    "grep -rn -e TODO --exclude-dir '.git/' src",
    "rg TODO -g '!.git/' src",
    "rg -g '!.git/*' TODO",
    "find . ! -path './.git/*' -name '*.md' 2>&1",
  ])('runs %j', (command) => {
    expect(danger(command)).toBeUndefined();
  });
  it.each([
    'echo x > .git/hooks/pre-commit',
    'cp x .git/hooks/',
    'cd .git && cp x hooks/',
    'cat .git/config',
    'ls .git/hooks',
    "find .git/hooks -not -path './.git/x'",
    "grep -rn TODO .git/hooks | grep -v '.git/x'",
    'grep -e TODO .git/config',
    'grep -rnf patterns .git/config',
    'grep -f .git/patterns -r . | grep -v foo',
    'grep -v foo .git/config',
    "find . -name '*.ts' -not -path './.git/*' -exec cp x .git/hooks/ ;",
    "find . -not -path './.git/*' > .git/hooks/x",
    "find . -not -path './.git/*' | tee .git/hooks/x",
    "grep -rn TODO . | grep -v '.git/' > .git/hooks/x",
    "cat $(echo .git/hooks/x) | grep -v '.git/'",
    "git config core.hooksPath x | grep -v '.git/'",
    'git rev-parse --git-path hooks',
  ])('still asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
  });
});

describe('#267 an rm fed by find or xargs asks like find -delete', () => {
  it.each([
    'find . -type f -exec rm {} +',
    'find . -type f -exec rm {} ;',
    'find . -type f | xargs rm',
    'find . -type f -print0 | xargs -0 rm',
    'find . -type f | xargs -I{} rm {}',
    'find . -name "*.log" -execdir /bin/rm {} +',
    'find . -ok rm {} ;',
    'find . -type f -exec sh -c \'rm "$1"\' _ {} ;',
    'find . -type f -exec unlink {} ;',
    'ls | xargs -n1 shred',
    'find . -delete',
  ])('asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
  });
  it.each([
    'rm build/out.txt',
    'find . -name "*.ts" -exec grep -l TODO {} +',
    'find . -type f | xargs grep TODO',
    'find . -type f | xargs wc -l',
    'find src -name "*.ts" -exec cat {} +',
  ])('does not ask for %j', (command) => {
    // The ones that run are not asserted safe here, only that they are not called deletes.
    expect(danger(command)).not.toBe('recursive/forced delete');
  });
  it('lets a plain rm of a project file run', () => {
    expect(danger('rm build/out.txt')).toBeUndefined();
  });
});

describe('#268 a glob outside the project that can match a .env file asks', () => {
  it.each([
    'cat ../other/.env*',
    'cat ../other/.en?',
    'head ../other/.e[n]v',
    'cat ../other/.*',
    'cat ../other/.env.*',
    'cat ../other/.env.pr*',
    'cat ../other/[.]env',
    'cat ../*/.env',
    'cat ../o*/.env.local',
    'cat ../other/.env',
    'grep KEY ../other/.env*',
  ])('asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
  });
  it.each([
    'cat src/*.ts',
    'ls ../other',
    'cat ../other/*',
    'cat ../other/*.md',
    'cat ../other/read*',
    'cat ../other/?eadme.md',
    'cat ../other/.envrc*',
    'cat src/.env*',
    'cat src/*/.env',
    'ls ../*',
  ])('does not ask for %j on account of .env', (command) => {
    expect(danger(command)?.includes('environment file')).not.toBe(true);
  });
  it('still runs the project globs', () => {
    expect(danger('cat src/*.ts')).toBeUndefined();
    expect(danger('ls ../other')).toBeUndefined();
  });
});

describe('#272 commands that print a saved password or token ask and taint', () => {
  it.each([
    'security find-generic-password -s github -w',
    'security find-internet-password -s github.com -w',
    'security find-generic-password -ws github',
    'security find-generic-password -s github -g',
    '/usr/bin/security find-generic-password -a me -s x -w | pbcopy',
    'security dump-keychain -d',
    'gh auth token',
    'gh auth token --hostname github.com',
    'gh auth status --show-token',
    'gh auth status -t',
    'echo "x" | git credential fill',
    'git credential fill',
    'echo $(gh auth token)',
  ])('asks for %j and taints', (command) => {
    expect(danger(command)).toBeDefined();
    expect(commandReadTaint(command, cwd)).toBeDefined();
  });
  it.each([
    'gh pr list',
    'gh auth status',
    'gh auth login',
    'security list-keychains',
    'security find-generic-password -s github',
    'git status',
  ])('does not ask or taint %j for printing a secret', (command) => {
    expect(danger(command) ?? '').not.toMatch(/saved secret/);
    expect(commandReadTaint(command, cwd) ?? '').not.toMatch(/saved secret/);
  });
});

// Replayed iOS sessions: `xcrun simctl spawn … launchctl list` only reads the simulator's jobs.
describe('launchctl that only reads does not ask', () => {
  it.each([
    'launchctl list',
    'xcrun simctl spawn "iPhone 17" launchctl list 2>/dev/null | grep -i pumplog',
    'launchctl list com.apple.Finder',
    'launchctl print-disabled gui/501',
    'launchctl blame gui/501/com.example.agent',
    'launchctl version',
    'launchctl managername',
    'launchctl list && launchctl version',
  ])('runs %j', (command) => {
    expect(danger(command)).toBeUndefined();
  });
  it.each([
    'launchctl',
    'launchctl unload x',
    'launchctl bootout gui/501/x',
    'launchctl kickstart -k gui/501/x',
    'launchctl disable gui/501/x',
    'launchctl setenv A b',
    "sh -c 'launchctl unload x'",
    'echo $(launchctl bootout gui/501/x)',
    'launchctl list; launchctl unload x',
    'launchctl list | xargs launchctl remove',
    'launchctl "unload" x',
    'launchctl list-x',
    'launchctl list$(launchctl unload x)',
    'LAUNCHCTL unload x',
    // These print a service's environment, where a token may be.
    'launchctl getenv OPENAI_API_KEY',
    'launchctl print gui/501/com.example.agent',
  ])('still asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
  });
});

// `kill -0 PID` sends no signal: it only says whether the process is there.
describe('kill -0 does not ask', () => {
  beforeAll(() => {
    vi.stubEnv('SHELL', '/bin/zsh');
  });

  it.each([
    'kill -0 123',
    'kill -0 123 456',
    'kill -0 -- 123',
    'kill -0 123 2>/dev/null && echo up',
    'kill -0 123 >/dev/null 2>&1 || echo gone',
  ])('runs %j', (command) => {
    expect(danger(command)).toBeUndefined();
  });

  // In zsh, and in macOS's /bin/kill, only the word after `kill` can name a signal, so a variable is only pids.
  it.runIf(process.platform === 'darwin')('runs kill -0 with a variable when the shell is zsh', () => {
    expect(danger('kill -0 $APP_PID')).toBeUndefined();
    expect(danger('kill -0 "$APP_PID" 2>/dev/null')).toBeUndefined();
    expect(danger('kill -0 123 456 $P')).toBeUndefined();
    expect(danger('kill -0 $P; ./run.sh')).toBeUndefined();
  });

  // Another program can run the same text through a shell whose kill reads `-s 9` after `-0`.
  it.each([
    `P='-s 9 -1' "bas"h -c 'kill -0 $P;'`,
    `P='-s 9 -1' python3 -c 'import os; os.system("kill -0 $P;")'`,
    `node -e 'require("child_process").execSync("kill -0 $P;")'`,
    `osascript -e 'do shell script "kill -0 $P;"'`,
    `npx --yes concurrently 'kill -0 $P;'`,
    'eval "kill -0 $P"',
    'command kill -0 $P',
    'echo -s 9 -1 | xargs kill -0',
  ])('asks for %j though the shell is zsh', (command) => {
    expect(danger(command)).toBeDefined();
  });

  // bash's kill reads `-s 9` after `-0` as the signal, so `P='-s 9 -1'; kill -0 $P` stops every process.
  it.each(['/bin/bash', '/bin/sh', ''])('asks for kill -0 with a variable when SHELL is %j', (shell) => {
    vi.stubEnv('SHELL', shell);
    try {
      expect(danger('kill -0 $APP_PID')).toBeDefined();
      expect(danger("P='-s 9 -1'; kill -0 $P")).toBeDefined();
      expect(danger('echo -s 9 -1 | xargs kill -0')).toBeDefined();
    } finally {
      vi.stubEnv('SHELL', '/bin/zsh');
    }
  });

  it.each([
    'kill 123',
    'kill -9 $P',
    'kill -9 123',
    'kill -s 0 123',
    'kill -0 1; kill 2',
    'kill -0 1 && kill 2',
    'kill -0 -s 9 123',
    'kill -0 123 -s 9 456',
    'kill -0 -9 123',
    'kill -0 $(cat app.pid)',
    'kill -0 `cat app.pid`',
    'kill -0 "$P; echo x"',
    "sh -c 'kill -0 $P'",
    "bash -c 'kill -0 $P'",
    'pkill -0 node',
    'killall -0 node',
    'KILL -9 1',
  ])('still asks for %j', (command) => {
    expect(danger(command)).toBeDefined();
  });
});
