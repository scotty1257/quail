import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Offline } from '../src/sandbox';
import type { ToolContext, ToolResult } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { realTempDir, stubHome, toolCtx } from './helpers';
import { canStartSandbox } from './own-sandbox';

/*
 * A quail that a command started in quail's sandbox: `quail -p`, or quail's own tests in auto mode. macOS applies no
 * other profile in a sandbox, and the one for commands that only read is another one. Under the real sandbox-exec, with
 * a made-up home folder.
 */
describe.runIf(canStartSandbox)('a quail in a sandbox', () => {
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
      // Under a name of its own: quail imports createRequire as well.
      banner: { js: "import { createRequire as from } from 'node:module'; const require = from(import.meta.url);" },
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
  /** The words that start a quail with `given` (test/fixtures/inner-quail.ts). */
  const quailWith = (given: object) => [process.execPath, quail, JSON.stringify({ cwd: project, ...given })];
  /** What it says when a command starts it in auto mode. */
  const start = (given: object) =>
    run(
      quailWith(given)
        .map((word) => `'${word}'`)
        .join(' '),
      true,
    );
  /** What a quail answers there that runs `command` as one that only reads. */
  const inner = (command: string, offline?: Offline) => start({ command, sandbox: 'reads', offline });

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

  it('starts a language server, but none that has to be offline', async () => {
    const ran = join(project, 'ran');
    const server = join(home, 'server.sh');
    writeFileSync(server, `echo ran > '${ran}'\nexit 3\n`);
    const { output } = await start({ server: `/bin/sh ${server}`, offline: { note: '', localPorts: [] } });
    expect(output).toMatch(/language server was not started: the conversation has read a secret/);
    expect(existsSync(ran)).toBe(false);
    expect((await start({ server: `/bin/sh ${server}` })).output).toMatch(/exited \(code 3\)|code 3/);
    expect(existsSync(ran)).toBe(true);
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

  /** What it says in a sandbox that isn't quail's. A profile with no more than quail tries it out with is let through. */
  const startElsewhere = (given: object): string => {
    const words = ['-p', '(version 1)(allow default)(deny file-write* (subpath "/Library"))', ...quailWith(given)];
    const { QUAIL_IN_SANDBOX: _, ...env } = process.env;
    return spawnSync('/usr/bin/sandbox-exec', words, { encoding: 'utf8', env }).stdout;
  };

  it("runs nothing in a sandbox that isn't quail's, which may leave what is private open", () => {
    const stdout = startElsewhere({ command: `cat ${home}/Library/Messages/chat.db`, sandbox: 'reads' });
    expect(stdout).toMatch(/sandbox_apply: Operation not permitted[\s\S]*\[exit 71\]/);
    expect(stdout).not.toContain('PRIVATE');
  }, 30_000);

  it('blames no language server for a sandbox that keeps quail from starting any', () => {
    for (const offline of [undefined, { note: '', localPorts: [] }]) {
      const [why, fix] = startElsewhere({ server: '/usr/bin/true', offline }).trim().split('\n');
      expect(why).toBe(
        "Error: typescript language server was not started: quail runs in another program's sandbox, where it can't have a language server in one of its own",
      );
      expect(fix).toBe('Start quail outside of that sandbox, or set [lsp] typescript = "off" to stop this notice.');
    }
  }, 30_000);
});
