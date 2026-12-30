import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFile, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: a plain .mjs script with no type declarations.
import { buildLauncher } from '../scripts/sense-build.mjs';
import { KILL_GRACE_MS, LOOK_AGAIN_MS } from '../src/sandbox';
import { runHooks, runShell } from '../src/settings';
import { jobsTool, killAllJobs, killJob, runCommandTool, runningJobs, startJob } from '../src/tools/shell';
import { imageParts } from './fake-sd';
import { realTempDir, tempDir, toolCtx } from './helpers';
import { canStartSandbox, isRunInSandbox } from './own-sandbox';

/*
 * What becomes of a command's processes when quail ends (#518), and of the guard that sees to them. quail stops its
 * commands as it leaves; an engine that is stuck, or killed, stops nothing.
 */

/** Whether a process, or with a negative number a process group, is there. */
const there = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Whether `done` comes true in time. Once is enough: pgrep leaves out a process that is just becoming a program. */
const until = async (done: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
};
/** The number a command has written to a file. */
const numberIn = async (file: string) => {
  expect(await until(() => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n'), 10_000)).toBe(true);
  return Number(readFileSync(file, 'utf8'));
};
/** The process ids of a process group's guards. */
const guardsOf = (pgid: number) => {
  const { stdout } = spawnSync('pgrep', ['-f', `quail-guard ${pgid}$`], { encoding: 'utf8' });
  return stdout.split('\n').filter(Boolean).map(Number);
};

beforeEach(() => vi.stubEnv('SHELL', '/bin/sh'));
afterEach(() => {
  vi.restoreAllMocks();
  killAllJobs();
  vi.unstubAllEnvs();
});

describe('when quail ends', () => {
  let quail: string;
  beforeAll(async () => {
    const folder = tempDir('command-quail');
    quail = join(folder, 'quail.mjs');
    // Beside the bundle, as scripts/build.mjs has it: what starts an MCP server.
    buildLauncher(join(folder, 'quail-disclaim'));
    await build({
      entryPoints: [join(__dirname, 'fixtures', 'command-quail.ts')],
      outfile: quail,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'error',
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    });
  }, 60_000);

  /** How the quail starts its command. */
  type Started = { background: boolean; sandbox?: boolean; shellPart?: boolean };
  const started: ChildProcess[] = [];
  const groups: number[] = [];
  afterEach(() => {
    for (const child of started.splice(0)) child.kill('SIGKILL');
    for (const pgid of groups.splice(0)) if (there(-pgid)) process.kill(-pgid, 'SIGKILL');
  });
  /** Starts a quail with one command, which writes its process group's number to the file `pgid`. */
  const quailWith = async (command: string, o: Started & { ready?: string }) =>
    quailIn(realTempDir('command-guard'), { ...o, command });
  const quailIn = async (cwd: string, o: { ready?: string; [option: string]: unknown }) => {
    const ready = o.ready && join(cwd, o.ready);
    const child = spawn(process.execPath, [quail, JSON.stringify({ sandbox: false, ...o, cwd, ready })], {
      stdio: 'ignore',
    });
    started.push(child);
    const pgid = await numberIn(join(cwd, 'pgid'));
    groups.push(pgid);
    return { child, cwd, pgid };
  };

  /** It ignores SIGTERM, and so does its `sleep`. */
  const STUBBORN = 'trap "" TERM; echo $$ > pgid; sleep 30';
  /** Its shell ends at once and leaves the server. */
  const LEFT_BEHIND = 'sleep 30 > out.txt 2>&1 & echo $$ > pgid';

  const cases: [string, string, Started & { shell?: string }][] = [
    ['a background command', STUBBORN, { background: true }],
    ['a server a background command left behind', LEFT_BEHIND, { background: true }],
    ['a command quail waits for', STUBBORN, { background: false }],
    ['a shell part of a custom command', STUBBORN, { background: false, shellPart: true }],
  ];
  if (canStartSandbox) cases.push(['a sandboxed background command', STUBBORN, { background: true, sandbox: true }]);
  if (existsSync('/bin/dash')) cases.push(['a command of dash', STUBBORN, { background: true, shell: '/bin/dash' }]);

  it.each(cases)(
    'stuck and then killed, %s ends too',
    async (_, command, { shell, ...o }) => {
      if (shell) vi.stubEnv('SHELL', shell);
      const { child, pgid } = await quailWith(command, o);
      await new Promise((r) => setTimeout(r, 200));
      expect(there(-pgid)).toBe(true);
      child.kill('SIGKILL');
      expect(await until(() => !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
    },
    25_000,
  );

  it('stuck and then killed, an MCP server that ignores SIGTERM and its input closing ends too', async () => {
    const cwd = realTempDir('command-guard');
    const args = [join(__dirname, 'fixtures', 'fake-mcp.mjs')];
    const server = { command: process.execPath, args, env: { FAKE_MCP_STUBBORN: join(cwd, 'pgid') } };
    const { child, pgid } = await quailIn(cwd, { server });
    expect(there(-pgid)).toBe(true);
    child.kill('SIGKILL');
    expect(await until(() => !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
  }, 25_000);

  // While it draws it holds up to 10 GB.
  it.each([
    ['is stuck and then killed', undefined],
    ['quits', 'pgid'],
  ])(
    'the picture server ends too when quail %s',
    async (_how, ready) => {
      const cwd = realTempDir('command-guard');
      const images = imageParts();
      writeFileSync(images.server, `#!/bin/sh\ntrap "" TERM\necho $$ > '${join(cwd, 'pgid')}'\nsleep 30\n`);
      chmodSync(images.server, 0o755);
      const { child, pgid } = await quailIn(cwd, { images, ready });
      if (!ready) {
        expect(there(pgid)).toBe(true);
        child.kill('SIGKILL');
      }
      // Also what a script in its place started.
      expect(await until(() => !there(pgid) && !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
      // The guard stays no longer than what it guards.
      expect(await until(() => !guardsOf(pgid).length, KILL_GRACE_MS + 4000)).toBe(true);
    },
    25_000,
  );

  it.each([
    ['exits', 'exit 3'],
    // As an abort for want of memory does, but with no crash report on this Mac.
    ['is ended by a signal', 'kill -KILL $$'],
  ])(
    'the guard of a picture server that %s goes while quail lives',
    async (_how, end) => {
      const cwd = realTempDir('command-guard');
      const images = imageParts();
      // It lasts until its guard was seen.
      const wait = `while [ ! -e '${join(cwd, 'seen')}' ]; do sleep 0.05; done`;
      writeFileSync(images.server, `#!/bin/sh\necho $$ > '${join(cwd, 'pgid')}'\n${wait}\n${end}\n`);
      chmodSync(images.server, 0o755);
      const { child, pgid } = await quailIn(cwd, { images, ready: 'never' });
      expect(await until(() => guardsOf(pgid).length > 0, 10_000)).toBe(true);
      writeFileSync(join(cwd, 'seen'), '');
      expect(await until(() => !guardsOf(pgid).length, KILL_GRACE_MS + 4000)).toBe(true);
      expect(child.exitCode).toBeNull();
    },
    25_000,
  );

  // npx, npm exec and uv run pass a SIGTERM on to the server they started, which then got a second one (#535).
  const launchers = [
    ['by itself', []],
    ['by one that passes the signal on', ['forwards']],
    ['by one that ignores the signal', ['keeps']],
    ['by one that ends without passing the signal on', ['ends']],
  ] as const;
  describe.each(launchers)('an MCP server started %s', (_, way) => {
    it.each([
      ['quits', 'pgid'],
      ['is stuck and then killed', undefined],
    ])(
      'gets one SIGTERM and the time to save when quail %s, also when its PATH has no sleep',
      async (_how, ready) => {
        const cwd = realTempDir('command-guard');
        const fixture = (name: string) => join(__dirname, 'fixtures', name);
        const launcher = way.length ? [fixture('launcher.mjs'), ...way, process.execPath] : [];
        const args = [...launcher, fixture('saving-server.cjs')];
        const server = { command: process.execPath, args, cwd, env: { PATH: '/nowhere' } };
        const { child, pgid } = await quailIn(cwd, { server, ready });
        if (!ready) child.kill('SIGKILL');
        expect(await until(() => !there(-pgid), 2 * KILL_GRACE_MS + 4000)).toBe(true);
        expect(readFileSync(join(cwd, 'told'), 'utf8')).toBe('SIGTERM\n');
        expect(existsSync(join(cwd, 'saved'))).toBe(true);
      },
      25_000,
    );
  });

  it('by itself, a command is told once to stop', async () => {
    const command = 'trap "echo stop >> told" TERM; echo $$ > pgid; sleep 1 & wait; sleep 1 & wait';
    const { cwd, pgid } = await quailWith(command, { background: true, ready: 'pgid' });
    expect(await until(() => !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
    expect(readFileSync(join(cwd, 'told'), 'utf8')).toBe('stop\n');
  }, 25_000);
});

describe('the guard of a command', () => {
  const list = async (cwd: string) =>
    ((await jobsTool.run({ action: 'list' } as never, toolCtx(cwd) as never)) as { output: string }).output;

  it('is not one of the command’s processes, and goes when they have ended', async () => {
    const cwd = tempDir('guard-ended');
    const job = startJob('echo out; sleep 0.5; echo err >&2; exit 3', cwd, false);
    const pgid = job.pid!;
    expect(await until(() => guardsOf(pgid).length === 1, 5000)).toBe(true);
    expect(await list(cwd)).toMatch(/^#\d+ running /);
    // Not by its exit code: macOS may need a moment more to say that its processes are gone.
    expect(await until(() => !runningJobs().includes(job), 5000)).toBe(true);
    expect(await list(cwd)).toMatch(/^#\d+ exited 3 /);
    expect(job.out).toBe('out\nerr\n');
    expect(await until(() => guardsOf(pgid).length === 0, 1000)).toBe(true);
  }, 20_000);

  it('goes with a command quail waited for', async () => {
    const cwd = tempDir('guard-waited');
    const kill = vi.spyOn(process, 'kill');
    const { output } = (await runCommandTool.run({ command: 'echo $$; exit 4' } as never, toolCtx(cwd) as never)) as {
      output: string;
    };
    expect(output).toMatch(/^\d+\n\[exit 4\]$/);
    const pgid = Number.parseInt(output, 10);
    // Now and then macOS can't say yet that the command is gone, and its guard stays until quail looks again.
    const isUnsure = kill.mock.results.some(
      ({ type, value }, n) => kill.mock.calls[n]?.[0] === -pgid && type === 'throw' && value.code === 'EPERM',
    );
    expect(await until(() => guardsOf(pgid).length === 0, isUnsure ? LOOK_AGAIN_MS + 1000 : 1000)).toBe(true);
  }, 20_000);

  it('is not what a command names that has no shell to run it', async () => {
    vi.stubEnv('SHELL', '/nonexistent/sh');
    const cwd = tempDir('guard-shell');
    expect(await runCommandTool.run({ command: 'true' } as never, toolCtx(cwd) as never)).toEqual({
      output: 'Failed to start: spawn /nonexistent/sh ENOENT',
      isError: true,
    });
    const job = startJob('true', cwd, false);
    expect(await until(() => job.exitCode !== undefined, 5000)).toBe(true);
    expect([job.exitCode, job.out.trim()]).toEqual([127, 'Failed to start: spawn /nonexistent/sh ENOENT']);
  });

  // A guard that were its child would keep such a program waiting until quail ends.
  it('is no child of the command, which may wait for all the children it has', async () => {
    const command = "exec perl -e '1 while wait() != -1; print qq(waited\\n)'";
    const ctx = toolCtx(tempDir('guard-child'));
    const { output } = (await runCommandTool.run({ command, timeout_sec: 5 } as never, ctx as never)) as {
      output: string;
    };
    expect(output).toBe('waited\n[exit 0]');
  }, 20_000);

  it.skipIf(isRunInSandbox)(
    'does not name the command, so that a command which stops others by name leaves it alone',
    async () => {
      const job = startJob('sleep 30; echo some-dev-server', tempDir('guard-name'), false);
      expect(await until(() => guardsOf(job.pid!).length === 1, 5000)).toBe(true);
      const args = execFileSync('ps', ['-o', 'args=', '-p', String(guardsOf(job.pid!)[0])], { encoding: 'utf8' });
      expect(args).toContain('quail-guard');
      expect(args).not.toContain('some-dev-server');
    },
    20_000,
  );

  it('takes the command with it when it is killed: a command is never without one', async () => {
    const job = startJob('sleep 30', tempDir('guard-killed'), false);
    expect(await until(() => guardsOf(job.pid!).length === 1, 5000)).toBe(true);
    process.kill(guardsOf(job.pid!)[0]!, 'SIGKILL');
    expect(await until(() => job.exitCode !== undefined && !there(-job.pid!), 5000)).toBe(true);
    expect(runningJobs()).not.toContain(job);
  }, 20_000);

  /** It ignores SIGTERM, so only a SIGKILL ends it. */
  const STUBBORN = 'trap "" TERM; while :; do sleep 0.1; done';
  /** A job with its guard, which has read nothing yet. */
  const guarded = async (command: string, name: string) => {
    const job = startJob(command, tempDir(name), false);
    expect(await until(() => guardsOf(job.pid!).length === 1, 5000)).toBe(true);
    return { job, pgid: job.pid!, guard: guardsOf(job.pid!)[0]! };
  };

  // The guard is outside the sandbox, and a sandboxed command may write the project's own tool folders.
  it('runs no program that the command could have put on PATH', async () => {
    const cwd = realTempDir('guard-path');
    const bin = join(cwd, '.venv', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'sleep'), `#!/bin/sh\ntouch ${join(cwd, 'ran')}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const job = startJob('/bin/sleep 30', cwd, false);
    expect(await until(() => guardsOf(job.pid!).length === 1, 5000)).toBe(true);
    expect(killJob(job.id)).toBe(true);
    expect(await until(() => guardsOf(job.pid!).length === 0, KILL_GRACE_MS + 4000)).toBe(true);
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  }, 20_000);

  it('does not take a TMOUT in the environment for a quail that is gone', async () => {
    vi.stubEnv('TMOUT', '1');
    const job = startJob('sleep 1.5; echo finished', tempDir('guard-tmout'), false);
    expect(await until(() => job.exitCode !== undefined, 10_000)).toBe(true);
    expect([job.exitCode, job.out]).toEqual([0, 'finished\n']);
  }, 20_000);

  it.each(['SIGSTOP', 'SIGKILL'] as const)(
    'saves no command from a stop when it got a %s itself',
    async (signal) => {
      const { job, pgid, guard } = await guarded(STUBBORN, 'guard-gone');
      try {
        if (signal === 'SIGSTOP') process.kill(guard, signal);
        expect(killJob(job.id)).toBe(true);
        if (signal === 'SIGKILL') {
          // Killed while it waits to send its own SIGKILL.
          expect(await until(() => spawnSync('pgrep', ['-P', String(guard)]).status === 0, 1500)).toBe(true);
          process.kill(guard, signal);
        }
        expect(await until(() => !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
      } finally {
        if (guardsOf(pgid).includes(guard)) process.kill(guard, 'SIGKILL');
        if (there(-pgid)) process.kill(-pgid, 'SIGKILL');
      }
    },
    20_000,
  );

  // Past the guard's own SIGKILL and before quail's: neither would come if quail went by the time alone.
  it('saves no command from a stop when it was frozen first and killed late', async () => {
    const { job, pgid, guard } = await guarded(STUBBORN, 'guard-late');
    try {
      process.kill(guard, 'SIGSTOP');
      expect(killJob(job.id)).toBe(true);
      await new Promise((r) => setTimeout(r, KILL_GRACE_MS + 200));
      process.kill(guard, 'SIGKILL');
      expect(await until(() => !there(-pgid), 3000)).toBe(true);
    } finally {
      if (there(-pgid)) process.kill(-pgid, 'SIGKILL');
    }
  }, 20_000);

  it('saves nothing that a hook left behind when its time was up', async () => {
    const cwd = tempDir('guard-hook-late');
    const command = `echo $$ > pgid; (${STUBBORN}) > /dev/null 2>&1 & wait`;
    const ended = runShell(command, { cwd, timeoutSec: 2 });
    const pgid = await numberIn(join(cwd, 'pgid'));
    try {
      expect(await until(() => guardsOf(pgid).length === 1, 1500)).toBe(true);
      process.kill(guardsOf(pgid)[0]!, 'SIGSTOP');
      expect((await ended).timedOut).toBe(true);
      expect(there(-pgid)).toBe(true);
      expect(await until(() => !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
    } finally {
      for (const guard of guardsOf(pgid)) process.kill(guard, 'SIGKILL');
      if (there(-pgid)) process.kill(-pgid, 'SIGKILL');
    }
  }, 20_000);

  it('saves no command by its end, also when the shell that stands in for it is killed too', async () => {
    const { pgid, guard } = await guarded(STUBBORN, 'guard-both');
    const standIn = () => spawnSync('pgrep', ['-f', `kill -s KILL -- -${pgid}$`], { encoding: 'utf8' }).stdout;
    try {
      process.kill(guard, 'SIGKILL');
      expect(await until(() => standIn() !== '', 1500)).toBe(true);
      process.kill(Number.parseInt(standIn(), 10), 'SIGKILL');
      expect(await until(() => !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
    } finally {
      if (there(-pgid)) process.kill(-pgid, 'SIGKILL');
    }
  }, 20_000);

  it('leaves the command no descriptor of its own or of the shell that starts it', async () => {
    const list = 'for n in 3 4 5 6 7 8 9 10 11 12 13; do [ -e /dev/fd/$n ] && echo $n; done; echo listed';
    const { output } = (await runCommandTool.run(
      { command: list } as never,
      toolCtx(tempDir('guard-fd')) as never,
    )) as {
      output: string;
    };
    expect(output).toBe('listed\n[exit 0]');
  }, 20_000);

  it('is stood in for by a shell that takes no function from the environment', async () => {
    const ran = join(tempDir('guard-function'), 'ran');
    vi.stubEnv('BASH_FUNC_kill%%', `() { /usr/bin/touch ${ran}\n}`);
    const { pgid, guard } = await guarded(STUBBORN, 'guard-function');
    process.kill(guard, 'SIGKILL');
    expect(await until(() => !there(-pgid), KILL_GRACE_MS + 4000)).toBe(true);
    expect(existsSync(ran)).toBe(false);
  }, 20_000);

  // Then quail's own SIGKILL is due while the guard's word is unread, and the number may be another program's.
  it('is taken at its word by a quail that was stuck while it did its work', async () => {
    const { job, pgid } = await guarded(STUBBORN, 'guard-stuck');
    const kill = vi.spyOn(process, 'kill');
    expect(killJob(job.id)).toBe(true);
    await new Promise<void>((resolve) =>
      readFile(__filename, () => {
        const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        sleep(KILL_GRACE_MS + 1000);
        // On a busy machine the guard takes longer, and until it is done quail's own SIGKILL is right.
        for (let i = 0; i < 50 && guardsOf(pgid).length; i++) sleep(100);
        resolve();
      }),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(there(-pgid)).toBe(false);
    // Only its own: the group of the test before lost its guard, and quail's SIGKILL for that one may come due here.
    expect(kill.mock.calls.filter(([pid, signal]) => pid === -pgid && signal === 'SIGKILL')).toEqual([]);
  }, 20_000);

  // macOS says EPERM for a moment when the last processes of a command end together.
  it('goes once nothing is left, also when the system could not say so at first', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    const { output } = (await runCommandTool.run(
      { command: 'echo $$' } as never,
      toolCtx(tempDir('guard-unsure')) as never,
    )) as { output: string };
    const pgid = Number.parseInt(output, 10);
    const looks = () => kill.mock.calls.filter(([pid]) => pid === -pgid).length;
    const first = looks();
    expect(await until(() => looks() > first, LOOK_AGAIN_MS + 4000)).toBe(true);
    // Not listed at once: a command this short can end before its guard has started.
    expect(await until(() => guardsOf(pgid).length === 1, 5000)).toBe(true);
    kill.mockRestore();
    expect(await until(() => guardsOf(pgid).length === 0, LOOK_AGAIN_MS + 4000)).toBe(true);
  }, 20_000);

  it('stays with a command that quail may not signal', async () => {
    const { job, pgid } = await guarded('sleep 30', 'guard-eperm');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    expect(killJob(job.id)).toBe(false);
    kill.mockRestore();
    expect(guardsOf(pgid)).toHaveLength(1);
    expect(killJob(job.id)).toBe(true);
    expect(await until(() => !runningJobs().includes(job), 5000)).toBe(true);
  }, 20_000);

  it('leaves nothing for quail to signal once a command has ended, when its number may be another program’s', async () => {
    const job = startJob('exit 0', tempDir('guard-number'), false);
    expect(await until(() => job.exitCode !== undefined && !runningJobs().includes(job), 5000)).toBe(true);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    expect(killJob(job.id)).toBe(false);
    killAllJobs();
    expect(kill.mock.calls.filter(([pid]) => pid === -job.pid!)).toEqual([]);
  });

  it('lets what a hook left running go on', async () => {
    const cwd = tempDir('guard-hook');
    const command = 'sleep 30 > /dev/null 2>&1 & echo $! > left; echo $$ > pgid';
    await runHooks([{ event: 'PostToolUse', command }], 'PostToolUse', { cwd, sessionId: 's1', tool: 'read_file' });
    const left = await numberIn(join(cwd, 'left'));
    const pgid = await numberIn(join(cwd, 'pgid'));
    try {
      expect(await until(() => guardsOf(pgid).length === 0, 1000)).toBe(true);
      expect(there(left)).toBe(true);
    } finally {
      process.kill(left, 'SIGKILL');
    }
  }, 20_000);
});
