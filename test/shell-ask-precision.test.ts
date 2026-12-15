import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand } from '../src/tools/classify';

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
