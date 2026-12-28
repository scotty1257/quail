import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { canSandbox, type Offline } from '../src/sandbox';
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
    quail = join(realTempDir('inner-quail'), 'quail.mjs');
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
  /** The words that start a quail which runs `command` as one that only reads. */
  const innerQuail = (command: string, offline?: Offline) => [
    process.execPath,
    quail,
    JSON.stringify({ command, cwd: project, sandbox: 'reads', offline }),
  ];
  /** What such a quail answers when a command starts it in auto mode. */
  const inner = (command: string, offline?: Offline) =>
    run(
      innerQuail(command, offline)
        .map((word) => `'${word}'`)
        .join(' '),
      true,
    );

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

  it('runs none that has to be offline, as the sandbox it is in may have the network', async () => {
    const { output } = await inner('cat README.md', { note: '', localPorts: [] });
    expect(output).toMatch(/sandbox_apply: Operation not permitted[\s\S]*\[exit 71\]/);
    expect(output).not.toContain('read me');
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
});
