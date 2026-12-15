import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCommand } from '../src/tools/classify';

const cwd = mkdtempSync(join(tmpdir(), 'quail-checkout-'));
mkdirSync(join(cwd, 'src/agent'), { recursive: true });
mkdirSync(join(cwd, 'docs'));
writeFileSync(join(cwd, 'Makefile'), 'all:\n');
writeFileSync(join(cwd, 'src/LICENSE'), 'x\n');

const danger = (command: string) => classifyCommand(command, cwd).danger;
const GIT = 'destructive or outward git command';

describe('git checkout of a path asks (#229)', () => {
  it.each([
    'git checkout src',
    'git checkout src/',
    'git checkout src/agent',
    'git checkout Makefile',
    'git checkout HEAD src',
    'git checkout :/',
    "git checkout ':(top)'",
    "git checkout '*.ts'",
    'git checkout gone.ts',
    'git --no-pager checkout src',
    'git -C src checkout LICENSE',
    'git -C src -C agent checkout ..',
    'git -C ~/elsewhere checkout main',
    'git --work-tree=src checkout LICENSE',
    'git --work-tree src checkout LICENSE',
    'cd src && git checkout LICENSE',
    'git checkout --pathspec-from-file=list',
  ])('%j', (command) => {
    expect(danger(command)).toBe(GIT);
  });

  it.each([
    'git checkout main',
    'git checkout feature/x',
    'git checkout -b x',
    'git checkout -b docs',
    'git checkout v1.2.0',
    'git checkout 2.0.1-rc.1',
    'git checkout -b fix v1.2.0',
    'git -C src checkout main',
    'git checkout -',
  ])('%j only switches or creates a branch', (command) => {
    expect(danger(command)).toBeUndefined();
  });
});

describe('git checkout and switch with -f or -p in a cluster of flags asks', () => {
  it.each([
    'git checkout -qf main',
    'git checkout -fq main',
    'git checkout -qp',
    'git checkout -qfb fix',
    'git switch -qf main',
  ])('%j', (command) => {
    expect(danger(command)).toBe(GIT);
  });

  // Letters after -b, -B, -c or -C are the new branch's name, not flags.
  it.each([
    'git checkout -q main',
    'git checkout -bfix',
    'git checkout -qBperf',
    'git switch -cfix',
    'git switch -q main',
  ])('%j does not', (command) => {
    expect(danger(command)).toBeUndefined();
  });
});
