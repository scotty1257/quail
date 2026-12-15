import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand } from '../src/tools/classify';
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
