import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { decide, type Rules, readBlocked } from '../src/settings';
import { grepTool, listDirTool } from '../src/tools/fs';

const dir = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `quail-${name}-`)));
const rules = (r: Partial<Rules>): Rules => ({ allow: [], deny: [], ask: [], ...r });

let home: string;
let project: string;
let outside: string;
beforeEach(() => {
  home = dir('home');
  project = join(home, 'proj');
  outside = dir('outside');
  mkdirSync(join(project, 'secrets', 'deep'), { recursive: true });
  mkdirSync(join(project, 'sub'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, 'secrets', 'x'), 'TOKEN=abc\n');
  writeFileSync(join(project, 'secrets', 'deep', 'y'), 'TOKEN=def\n');
  writeFileSync(join(project, 'src', 'a.ts'), 'const TOKEN = 1;\n');
  symlinkSync(join(project, 'secrets'), join(project, 's'));
  writeFileSync(join(outside, 'id'), 'key\n');
  symlinkSync(outside, join(project, 'out'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, '.config', 'quail'));
  vi.stubEnv('QUAIL_DATA_DIR', join(home, '.local', 'share', 'quail'));
});
afterEach(() => vi.unstubAllEnvs());

describe('path rules match the real path', () => {
  const denySecrets = () => rules({ deny: ['read_file(secrets/**)'] });

  it.each(['secrets/x', './secrets/x', 'sub/../secrets/x', 's/x', 'secrets/deep/y', 'SECRETS/x'])(
    'a deny rule catches %s',
    (path) => {
      expect(decide(denySecrets(), 'read_file', { path }, project)).toBe('deny');
    },
  );

  it('catches an absolute path and a ~ path into the denied folder', () => {
    expect(decide(denySecrets(), 'read_file', { path: join(project, 'secrets', 'x') }, project)).toBe('deny');
    expect(decide(denySecrets(), 'read_file', { path: '~/proj/s/x' }, project)).toBe('deny');
  });

  it('leaves other files alone', () => {
    expect(decide(denySecrets(), 'read_file', { path: 'src/a.ts' }, project)).toBeUndefined();
  });

  it('matches absolute and ~ patterns against the real path', () => {
    const r = rules({ deny: [`read_file(${outside}/**)`], ask: ['read_file(~/notes/**)'] });
    expect(decide(r, 'read_file', { path: 'out/id' }, project)).toBe('deny');
    expect(decide(r, 'read_file', { path: join(home, 'notes', 'a.md') }, project)).toBe('ask');
  });

  it('an allow rule covers the real path only, never a symlink out of the folder it names', () => {
    symlinkSync(outside, join(project, 'src', 'link'));
    const r = rules({ allow: ['edit_file(src/**)'] });
    expect(decide(r, 'edit_file', { path: 'src/a.ts' }, project)).toBe('allow');
    expect(decide(r, 'edit_file', { path: 'src/link/id' }, project)).toBeUndefined();
  });

  it('applies a deny rule to a path it cannot resolve (a symlink loop)', () => {
    symlinkSync(join(project, 'loop'), join(project, 'loop'));
    expect(decide(rules({ deny: ['read_file(secrets/**)'] }), 'read_file', { path: 'loop/x' }, project)).toBe('deny');
    expect(decide(rules({ allow: ['read_file(loop/**)'] }), 'read_file', { path: 'loop/x' }, project)).toBeUndefined();
  });
});

describe("read_file's deny and ask rules cover every tool that reads", () => {
  it.each([
    ['grep', { pattern: 'TOKEN', path: 'secrets' }],
    ['grep', { pattern: 'TOKEN', path: 's' }],
    ['list_dir', { path: './secrets' }],
    ['code_nav', { action: 'outline', path: 's/x' }],
  ])('%s %j is denied', (tool, args) => {
    expect(decide(rules({ deny: ['read_file(secrets/**)'] }), tool, args, project)).toBe('deny');
  });

  it('asks for grep into a folder an ask rule covers', () => {
    expect(decide(rules({ ask: ['read_file(secrets/**)'] }), 'grep', { pattern: 'x', path: 's' }, project)).toBe('ask');
  });

  it('does not stop a grep of the whole project, which leaves those files out instead', async () => {
    const r = rules({ deny: ['read_file(secrets/*)'] });
    expect(decide(r, 'grep', { pattern: 'TOKEN' }, project)).toBeUndefined();
    const ctx = {
      cwd: project,
      config: structuredClone(DEFAULTS),
      signal: new AbortController().signal,
      readBlocked: (tool: string, abs: string) => readBlocked(r, tool, abs, project),
    };
    const out = (await grepTool.run({ pattern: 'TOKEN' } as never, ctx as never)) as { output: string };
    expect(out.output).toContain('src/a.ts');
    expect(out.output).not.toContain('TOKEN=abc');
    expect(out.output).toContain('TOKEN=def'); // secrets/deep/y isn't covered by secrets/*
    const listed = (await listDirTool.run({ path: '.', pattern: '**/*' } as never, ctx as never)) as {
      output: string;
    };
    expect(listed.output).not.toMatch(/^secrets\/x$/m);
    expect(listed.output).toMatch(/^src\/a\.ts$/m);
  });

  it('keeps grep and list_dir rules of their own', () => {
    expect(decide(rules({ deny: ['grep(secrets/**)'] }), 'grep', { pattern: 'x', path: 's/deep' }, project)).toBe(
      'deny',
    );
    expect(decide(rules({ deny: ['grep(secrets/**)'] }), 'read_file', { path: 'secrets/x' }, project)).toBeUndefined();
  });
});
