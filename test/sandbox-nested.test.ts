import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: a plain .mjs script with no type declarations.
import { buildLauncher } from '../scripts/sense-build.mjs';
import { canSandbox } from '../src/sandbox';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { realTempDir, stubHome, toolCtx } from './helpers';

/*
 * A quail that a command started in quail's sandbox: `quail -p`, or quail's own tests in auto mode. macOS applies no
 * other profile in a sandbox, and the one for commands that only read is another one. Under the real sandbox-exec, with
 * a made-up home folder.
 */
describe.runIf(canSandbox)('a quail in a sandbox', () => {
  let home: string;
  let project: string;
  let quail: string;

  beforeAll(async () => {
    const folder = realTempDir('inner-quail');
    quail = join(folder, 'quail.mjs');
    buildLauncher(join(folder, 'quail-disclaim'));
    await build({
      entryPoints: [join(__dirname, 'fixtures', 'inner-quail.ts')],
      outfile: quail,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'error',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    });
  }, 60_000);

  beforeEach(() => {
    home = realTempDir('nested-home');
    stubHome(home);
    vi.stubEnv('SHELL', '/bin/sh');
    vi.stubEnv('PATH', '/usr/bin:/bin');
    project = join(home, 'proj');
    mkdirSync(project);
    writeFileSync(join(project, 'README.md'), 'read me\n');
    mkdirSync(join(home, 'Library/Messages'), { recursive: true });
    writeFileSync(join(home, 'Library/Messages/chat.db'), 'PRIVATE\n');
  });
  afterEach(() => vi.unstubAllEnvs());

  const run = async (command: string, sandbox: ToolContext['sandbox']) =>
    (await runCommandTool.run({ command } as never, { ...toolCtx(project), sandbox } as never)) as ToolResult;
  /** The words that start a quail which does as it is told (test/fixtures/inner-quail.ts). */
  const quailWith = (told: Record<string, unknown>) => [process.execPath, quail, JSON.stringify(told)];
  /** Those for one which runs `command` as one that only reads. */
  const innerQuail = (command: string) => quailWith({ command, cwd: project, sandbox: 'reads' });
  /** What a quail answers when a command starts it in auto mode. */
  const inAutoMode = (words: string[]) => run(words.map((word) => `'${word}'`).join(' '), true);
  const inner = (command: string) => inAutoMode(innerQuail(command));
  /** The words for one which starts an MCP server that tries to read the messages, itself and through a shell. */
  const quailWithServer = () => {
    const args = [join(__dirname, 'fixtures', 'nosy-server.mjs'), join(home, 'Library/Messages/chat.db'), project];
    return quailWith({ server: { command: process.execPath, args } });
  };

  it('runs the commands that only read', async () => {
    const { output, sandboxBlocked } = await inner('cat README.md | head -1');
    expect(output).toBe('read me\n[exit 0]\n[exit 0]');
    expect(sandboxBlocked).toBeUndefined();
  }, 30_000);

  it('keeps them from what is private all the same', async () => {
    const { output } = await inner(`cat ${home}/Library/Messages/chat.db`);
    expect(output).toMatch(/chat\.db: Operation not permitted/);
    expect(output).not.toContain('PRIVATE');
  }, 30_000);

  it("goes by the sandbox, not by a sign that says it is in quail's", async () => {
    // An app that a command opened has the environment of that command, and no sandbox.
    const { output } = await run('/usr/bin/env', true);
    for (const [, name, value] of output.matchAll(/^(QUAIL_\w+)=(.*)$/gm)) vi.stubEnv(name, value);
    expect(process.env.QUAIL_IN_SANDBOX).toBeTruthy();
    const read = await run(`cat ${home}/Library/Messages/chat.db; cat README.md`, 'reads');
    expect(read.output).toMatch(/Operation not permitted[\s\S]*read me/);
    expect(read.output).not.toContain('PRIVATE');
  });

  it("runs nothing in a sandbox that isn't quail's, which may leave what is private open", () => {
    const anyone = ['-p', '(version 1)(allow default)', ...innerQuail(`cat ${home}/Library/Messages/chat.db`)];
    const { stdout } = spawnSync('/usr/bin/sandbox-exec', anyone, { encoding: 'utf8' });
    expect(stdout).toMatch(/sandbox_apply: Operation not permitted[\s\S]*\[exit 71\]/);
    expect(stdout).not.toContain('PRIVATE');
  }, 30_000);

  it('starts an MCP server, which is kept from what is private by the same sandbox', async () => {
    const { output } = await inAutoMode(quailWithServer());
    const tried = { read: 'EPERM', write: 'written', shellRead: 'refused', shellWrite: 'written' };
    expect(output).toBe(`${JSON.stringify(tried)}\n[exit 0]`);
  }, 30_000);

  it("starts none in a sandbox that isn't quail's, and doesn't blame a browser for it", () => {
    const anyone = ['-p', '(version 1)(allow default)', ...quailWithServer()];
    const { stdout } = spawnSync('/usr/bin/sandbox-exec', anyone, { encoding: 'utf8' });
    expect(stdout).toBe('exited with code 71: sandbox-exec: sandbox_apply: Operation not permitted\n');
  }, 30_000);
});
