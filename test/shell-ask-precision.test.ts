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
    'cd /tmp && rm x',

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
