import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyCommand } from '../src/tools/classify';

// Small models wrap `cd sub && npm install` in `sh -c '...'`. The same line unwrapped already runs unasked in auto
// mode, so the wrapped one must too, and every case that would ask unwrapped must still ask.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-sh-c-cd-')));
// In the home folder, as a real project is: `root` is in a system temp folder, which a leading cd may go to.
const home = join(root, 'home');
const project = join(home, 'proj');
const outside = join(home, 'outside');

beforeAll(() => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('CDPATH', '');
  mkdirSync(join(project, 'sub'), { recursive: true });
  mkdirSync(outside, { recursive: true });
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const danger = (command: string) => classifyCommand(command, project).danger;

describe('sh -c with a plain cd into the project runs unasked, as the unwrapped line does', () => {
  it.each(["sh -c 'cd sub && npm install'", "bash -c 'cd sub && npm test'", "  sh -c 'cd sub; npm test'  "])(
    '%j',
    (command) => {
      expect(danger(command)).toBeUndefined();
    },
  );
});

describe('sh -c keeps asking when the wrapped line would ask', () => {
  it.each([
    "sh -c 'cd .. && ls'",
    "sh -c 'cd ../outside && npm install'",
    "sh -c 'cd sub && npm install' x",
    "echo hi; sh -c 'cd sub && npm install'",
    "sh -c 'cd sub && rm -rf /'",
    "sh -c 'cd sub && git push'",
    'sh -c "cd sub && npm install"',
    "sh -c 'cd sub && cat ~/.ssh/id_rsa'",
    "zsh -c 'cd sub && npm install'",
    "sh -c 'cd missing && npm install'",
  ])('%j', (command) => {
    expect(danger(command)).toBeDefined();
  });
});

describe('sh -c with a cd gives the same result as the unwrapped line', () => {
  it("matches classifyCommand('cd sub && npm install', project)", () => {
    expect(classifyCommand("sh -c 'cd sub && npm install'", project)).toEqual(
      classifyCommand('cd sub && npm install', project),
    );
  });
});

describe('without a project folder nothing changes', () => {
  it("sh -c 'cd sub && npm install' with no cwd still asks", () => {
    expect(classifyCommand("sh -c 'cd sub && npm install'").danger).toBeDefined();
  });
});
