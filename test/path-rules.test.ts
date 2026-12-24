import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { killAllLsp } from '../src/lsp';
import { realTarget } from '../src/pathutil';
import { decide, type Rules, readBlocked } from '../src/settings';
import { codeNavTool, visibleLocations } from '../src/tools/code';
import { blockedFiles, grepTool, listDirTool, secretPathReason } from '../src/tools/fs';
import { realTempDir, stubHome } from './helpers';

const rules = (r: Partial<Rules>): Rules => ({ allow: [], deny: [], ask: [], ...r });

let home: string;
let project: string;
let outside: string;
beforeEach(() => {
  home = realTempDir('home');
  project = join(home, 'proj');
  outside = realTempDir('outside');
  mkdirSync(join(project, 'secrets', 'deep'), { recursive: true });
  mkdirSync(join(project, 'sub'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, 'secrets', 'x'), 'TOKEN=abc\n');
  writeFileSync(join(project, 'secrets', 'deep', 'y'), 'TOKEN=def\n');
  writeFileSync(join(project, 'src', 'a.ts'), 'const TOKEN = 1;\n');
  symlinkSync(join(project, 'secrets'), join(project, 's'));
  writeFileSync(join(outside, 'id'), 'key\n');
  symlinkSync(outside, join(project, 'out'));
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', join(home, '.local', 'share', 'quail'));
});
afterEach(() => vi.unstubAllEnvs());

describe('path rules match the real path', () => {
  const denySecrets = () => rules({ deny: ['read_file(secrets/**)'] });

  it.runIf(process.platform === 'darwin')('a deny rule covers both real paths a file has on a Mac', () => {
    const path = `/System/Volumes/Data${join(project, 'secrets', 'x')}`;
    expect(realTarget(path)).toBe(join(project, 'secrets', 'x'));
    expect(decide(denySecrets(), 'read_file', { path }, project)).toBe('deny');
    const home = rules({ deny: ['read_file(~/proj/secrets/**)'] });
    expect(decide(home, 'read_file', { path }, project)).toBe('deny');
  });

  it('a path with a system prefix is one quail cannot follow: deny rules apply and reading it asks', () => {
    const path = `/.nofollow${join(project, 'secrets', 'x')}`;
    expect(realTarget(path)).toBeUndefined();
    expect(decide(denySecrets(), 'read_file', { path }, project)).toBe('deny');
    expect(secretPathReason(path, project)).toMatch(/can't tell where/);
    expect(realTarget(join(project, '.nofollow', 'x'))).toBe(join(project, '.nofollow', 'x'));
  });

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

const ctxWith = (r: Rules, approved?: string) => ({
  cwd: project,
  config: structuredClone(DEFAULTS),
  signal: new AbortController().signal,
  readBlocked: (tool: string, abs: string) => readBlocked(r, tool, abs, project, approved),
});

describe('code_nav leaves covered files out', () => {
  const nav = async (r: Rules, a: Record<string, unknown>) =>
    ((await codeNavTool.run(a as never, ctxWith(r) as never)) as { output: string }).output;

  beforeEach(() => {
    writeFileSync(join(project, 'secrets', 'keys.ts'), "export const API_KEY = 'sk-live-123';\n");
    writeFileSync(join(project, 'notes.txt'), 'API_KEY comes from the vault\n');
  });

  it('in text-search references (no language server)', async () => {
    const out = await nav(rules({ deny: ['read_file(secrets/**)'] }), {
      action: 'references',
      symbol: 'API_KEY',
      path: 'notes.txt',
    });
    expect(out).toContain('notes.txt');
    expect(out).not.toContain('sk-live-123');
    expect(out).toMatch(/files? left out/);
  });

  it('in repo-map definitions (no language server)', async () => {
    const out = await nav(rules({ ask: ['read_file(secrets/**)'] }), {
      action: 'definition',
      symbol: 'API_KEY',
      path: 'notes.txt',
    });
    expect(out).not.toContain('secrets/keys.ts');
  });

  it('in language-server locations', () => {
    const blocked = blockedFiles(ctxWith(rules({ deny: ['read_file(secrets/**)'] })), 'code_nav');
    const loc = (p: string) => ({
      uri: `file://${join(project, p)}`,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    });
    expect(visibleLocations([loc('src/a.ts'), loc('s/keys.ts')], project, blocked).map((l) => l.uri)).toEqual([
      loc('src/a.ts').uri,
    ]);
    expect(blocked.note()).toMatch(/1 file left out/);
  });

  it('without a path, is a call on the whole project for read_file rules', () => {
    const lookup = { action: 'definition', symbol: 'API_KEY' };
    expect(decide(rules({ deny: ['read_file'] }), 'code_nav', lookup, project)).toBe('deny');
    expect(decide(rules({ deny: ['read_file(**)'] }), 'code_nav', lookup, project)).toBe('deny');
    expect(decide(rules({ deny: ['read_file(secrets/**)'] }), 'code_nav', lookup, project)).toBeUndefined();
  });

  describe('in hover text from the language server', () => {
    const fakeLsp = fileURLToPath(new URL('./fixtures/fake-lsp.mjs', import.meta.url));
    const hover = async (r: Rules, target: string) => {
      const ctx = ctxWith(r);
      ctx.config.lsp = { ts: `${process.execPath} ${fakeLsp} ${join(project, target)}` };
      const a = { action: 'hover', symbol: 'TOKEN', path: 'src/a.ts' };
      return ((await codeNavTool.run(a as never, ctx as never)) as { output: string }).output;
    };
    afterEach(() => killAllLsp());

    it.each([
      ['deny', rules({ deny: ['read_file(secrets/**)'] })],
      ['ask', rules({ ask: ['read_file(secrets/**)'] })],
    ])('is left out when the target is in a file a %s rule covers', async (_, r) => {
      const out = await hover(r, 'secrets/keys.ts');
      expect(out).not.toContain('sk-live-123');
      expect(out).toBe("left out: the user's deny or ask permission rules cover secrets/keys.ts");
    });

    it('is shown when the target is not covered', async () => {
      expect(await hover(rules({ deny: ['read_file(secrets/**)'] }), 'src/a.ts')).toContain('sk-live-123');
    });
  });
});

describe('grep output', () => {
  const grep = async (r: Rules) =>
    ((await grepTool.run({ pattern: 'TOKEN' } as never, ctxWith(r) as never)) as { output: string }).output;

  it('keeps a covered file out even when its name holds a newline', async () => {
    try {
      mkdirSync(join(project, 'secrets', 'a\nsrc'));
      writeFileSync(join(project, 'secrets', 'a\nsrc', 'b.ts'), 'TOKEN=newline\n');
    } catch {
      return; // the filesystem refuses such names
    }
    const out = await grep(rules({ deny: ['read_file(secrets/**)'] }));
    expect(out).not.toContain('TOKEN=newline');
    expect(out).toContain('src/a.ts:1:const TOKEN = 1;');
  });

  it('says how to be asked about a file it left out', async () => {
    expect(await grep(rules({ ask: ['read_file(secrets/*)'] }))).toMatch(
      /use read_file on a file to be asked about it/i,
    );
  });
});

describe('an approved ask', () => {
  it('lets the approved folder show, but deny rules inside it still hide files', () => {
    const r = rules({ ask: ['read_file(secrets/**)'], deny: ['read_file(secrets/deep/**)'] });
    const approved = join(project, 's');
    expect(readBlocked(r, 'grep', join(project, 'secrets', 'x'), project, approved)).toBe(false);
    expect(readBlocked(r, 'grep', join(project, 'secrets', 'deep', 'y'), project, approved)).toBe(true);
    expect(readBlocked(r, 'grep', join(project, 'secrets', 'x'), project)).toBe(true);
  });
});
