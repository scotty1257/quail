import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EgressGuard } from '../src/agent/egress';
import { LspClient } from '../src/lsp/client';
import { readModel } from '../src/model3d/read';
import { codeMap } from '../src/repo/codemap';
import { buildRepoIndex } from '../src/repo/repomap';
import { codeNavTool } from '../src/tools/code';
import { editFileTool, writeFileTool } from '../src/tools/edit';
import { grepTool, readFileTool } from '../src/tools/fs';
import type { ToolResult } from '../src/tools/registry';
import { specialKind } from '../src/util/plainfile';
import { realTempDir, toolCtx } from './helpers';

/**
 * Paths that are not regular files (#321). Reading a named pipe waits for a writer and reading a device may never end,
 * so quail must not open one. Each pipe here has a writer that waits for a reader: code that does open it gets the
 * text and fails its test instead of hanging the run, and `opened` says whether anything did.
 */
const writers: ChildProcess[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.kill('SIGKILL');
  vi.unstubAllEnvs();
});

function pipe(dir: string, name: string, text = 'export function piped() {}\n') {
  const path = join(dir, name);
  execFileSync('mkfifo', [path]);
  const writer = spawn('sh', ['-c', 'printf %s "$1" > "$0"', path, text], { stdio: 'ignore' });
  writers.push(writer);
  return {
    path,
    opened: async () => {
      await new Promise((r) => setTimeout(r, 100));
      return writer.exitCode !== null || writer.signalCode !== null;
    },
  };
}

type Runnable = { run(args: never, ctx: never): unknown };
const call = async (tool: Runnable, dir: string, args: Record<string, unknown>) =>
  (await tool.run(args as never, toolCtx(dir) as never)) as ToolResult;

describe('a named pipe in the project', () => {
  it.each<[string, Runnable, Record<string, unknown>]>([
    ['read_file', readFileTool, {}],
    ['edit_file', editFileTool, { old_string: 'piped', new_string: 'x' }],
    ['write_file', writeFileTool, { content: 'x\n' }],
    ['write_file with append', writeFileTool, { content: 'x\n', append: true }],
    ['grep', grepTool, { pattern: 'piped' }],
    ['code_nav outline', codeNavTool, { action: 'outline' }],
    ['code_nav diagnostics', codeNavTool, { action: 'diagnostics' }],
    ['code_nav definition', codeNavTool, { action: 'definition', symbol: 'piped' }],
  ])('%s refuses it without opening it', async (_, tool, args) => {
    const dir = realTempDir('special');
    const p = pipe(dir, 'pipe.xyz');
    const r = await call(tool, dir, { path: 'pipe.xyz', ...args });
    expect(r.output).toMatch(/^pipe\.xyz is a named pipe, not a regular file, so quail didn't open it\./);
    expect(r.isError).toBe(true);
    expect(await p.opened()).toBe(false);
    expect(statSync(p.path).isFIFO()).toBe(true);
  });

  it('grep without ripgrep passes over it', async () => {
    const dir = realTempDir('special');
    const p = pipe(dir, 'pipe.txt');
    writeFileSync(join(dir, 'plain.txt'), 'piped too\n');
    vi.stubEnv('PATH', '/nonexistent');
    const r = await call(grepTool, dir, { pattern: 'piped' });
    expect(r.output).toBe('plain.txt:1:piped too');
    expect(await p.opened()).toBe(false);
  });

  it('the repo map leaves it out', async () => {
    const dir = realTempDir('special');
    const p = pipe(dir, 'pipe.ts');
    writeFileSync(join(dir, 'plain.ts'), 'export function plain() {}\n');
    const files = ['pipe.ts', 'plain.ts'];
    expect(codeMap(dir, files)).toBe('plain.ts: plain');
    expect([...(await buildRepoIndex(dir, files))!.defs.keys()]).toEqual(['plain']);
    expect(await p.opened()).toBe(false);
  });

  it('is not sent to a language server', async () => {
    const dir = realTempDir('special');
    const p = pipe(dir, 'pipe.ts');
    const fixture = fileURLToPath(new URL('./fixtures/fake-lsp-publish.mjs', import.meta.url));
    const client = new LspClient({ id: 'fake', command: [process.execPath, fixture, 'normal'] }, dir);
    try {
      client.sync(p.path);
      expect(await p.opened()).toBe(false);
    } finally {
      client.kill();
    }
  });

  it('put in place of a file quail wrote, it is not waited on when quail checks the file is still its own', () => {
    const dir = realTempDir('special');
    const path = join(dir, 'a.txt');
    writeFileSync(path, 'mine\n');
    const guard = new EgressGuard();
    guard.wrote('write_file', { path, content: 'mine\n' }, dir);
    expect(guard.owns(path)).toBe(true);
    rmSync(path);
    // The writer starts late: a blocking open would wait for it, and one that doesn't is long done.
    execFileSync('mkfifo', [path]);
    writers.push(spawn('sh', ['-c', 'sleep 2; printf x > "$0"', path], { stdio: 'ignore' }));
    const started = Date.now();
    expect(guard.owns(path)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('is not called a folder when opened as a 3D part', async () => {
    const dir = realTempDir('special');
    const p = pipe(dir, 'part.stl');
    await expect(readModel(p.path)).rejects.toThrow('part.stl is a named pipe, not a file.');
    expect(await p.opened()).toBe(false);
  });
});

describe('/dev/null', () => {
  it('still reads as an empty file, through a link too', async () => {
    const dir = realTempDir('special');
    symlinkSync('/dev/null', join(dir, 'link'));
    expect((await call(readFileTool, dir, { path: '/dev/null' })).output).toBe('/dev/null is empty.');
    expect((await call(readFileTool, dir, { path: 'link' })).output).toBe('link is empty.');
    expect((await call(editFileTool, dir, { path: 'link', old_string: 'a', new_string: 'b' })).output).toMatch(
      /old_string not found/,
    );
    expect((await call(grepTool, dir, { pattern: 'a', path: '/dev/null' })).summary).toBe('no matches');
  });
});

describe('specialKind', () => {
  it('names what is not a regular file, and nothing else', async () => {
    const dir = realTempDir('sk');
    writeFileSync(join(dir, 'plain'), 'x');
    execFileSync('mkfifo', [join(dir, 'pipe')]);
    const server = createServer().listen(join(dir, 's'));
    await new Promise((r) => server.once('listening', r));
    try {
      expect(specialKind(statSync(join(dir, 'pipe')))).toBe('a named pipe');
      expect(specialKind(statSync(join(dir, 's')))).toBe('a socket');
      expect(specialKind(statSync('/dev/zero'))).toBe('a device');
      expect(specialKind(statSync('/dev/null'))).toBeUndefined();
      expect(specialKind(statSync(dir))).toBeUndefined();
      expect(specialKind(statSync(join(dir, 'plain')))).toBeUndefined();
    } finally {
      server.close();
    }
  });
});

describe('an ordinary file', () => {
  it('reads and edits as before', async () => {
    const dir = realTempDir('special');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    expect((await call(readFileTool, dir, { path: 'a.txt' })).output).toBe('1│one');
    await call(editFileTool, dir, { path: 'a.txt', old_string: 'one', new_string: 'two' });
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('two\n');
  });
});
