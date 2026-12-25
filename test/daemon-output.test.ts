import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { spawnSandboxed } from '../src/sandbox';
import { runCheck, runHooks } from '../src/settings';
import { killJob, listJobs, runCommandTool, runningJobs, startJob } from '../src/tools/shell';
import { tempDir } from './helpers';

// A daemon has a session of its own, so no stop of the command reaches it, and this one keeps the command's output open.

/** Far less than the daemon lives, and enough for a loaded machine to start and end a command. */
const SOON_MS = 6000;
const DAEMON_MS = 20_000;

beforeEach(() => vi.stubEnv('SHELL', '/bin/sh'));
afterEach(() => vi.unstubAllEnvs());

/** A folder with a daemon.cjs that starts the daemon, which writes all the time when it is `chatty`. */
function folder({ chatty = false } = {}) {
  const cwd = tempDir('daemon');
  writeFileSync(
    join(cwd, 'body.cjs'),
    `setTimeout(() => process.exit(), ${DAEMON_MS});
    let n = 0;
    ${chatty ? "setInterval(() => { process.stdout.write('chatter '); require('node:fs').writeFileSync('wrote', String(++n)); }, 5);" : ''}`,
  );
  writeFileSync(
    join(cwd, 'daemon.cjs'),
    `const daemon = require('node:child_process').spawn(process.execPath, ['body.cjs'], { detached: true, stdio: 'inherit' });
    require('node:fs').writeFileSync('pid', String(daemon.pid));
    daemon.unref();`,
  );
  const pid = () => Number(readFileSync(join(cwd, 'pid'), 'utf8'));
  onTestFinished(() => {
    if (existsSync(join(cwd, 'pid')) && lives(pid())) process.kill(pid());
  });
  return { cwd, daemonLives: () => lives(pid()), wrote: () => Number(readFileSync(join(cwd, 'wrote'), 'utf8')) };
}

function lives(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts the daemon, then runs `then`. */
const withDaemon = (then: string) => `"${process.execPath}" daemon.cjs; ${then}`;

type Run = (command: string, o: { cwd: string; sec: number; signal: AbortSignal }) => Promise<string>;

/** Each way quail runs a command that it waits for; the result as text. */
const RUNS: [string, Run][] = [
  [
    'a hook',
    async (command, { cwd, sec, signal }) =>
      JSON.stringify(
        await runHooks([{ event: 'UserPromptSubmit', command, timeout: sec }], 'UserPromptSubmit', {
          cwd,
          sessionId: 's',
          signal,
        }),
      ),
  ],
  [
    'an automatic check',
    async (command, { cwd, sec, signal }) => JSON.stringify(await runCheck(command, cwd, signal, sec)),
  ],
  [
    'run_command',
    async (command, { cwd, sec, signal }) =>
      JSON.stringify(
        await runCommandTool.run({ command, timeout_sec: sec } as never, { cwd, signal, config: DEFAULTS } as never),
      ),
  ],
];

async function until(check: () => boolean) {
  const end = Date.now() + SOON_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error('waited too long');
    await sleep(20);
  }
}

describe.each(RUNS)('%s that leaves a daemon with its output', { timeout: DAEMON_MS + 10_000 }, (_name, run) => {
  const never = new AbortController().signal;

  it('has its own result soon after it ended, and the daemon runs on', async () => {
    const { cwd, daemonLives } = folder();
    const from = Date.now();
    const result = await run(withDaemon('echo ready'), { cwd, sec: 15, signal: never });
    expect(Date.now() - from).toBeLessThan(SOON_MS);
    expect(result).toContain('ready');
    expect(result).not.toContain('timed out');
    expect(daemonLives()).toBe(true);
  });

  it('ends at its limit', async () => {
    const { cwd, daemonLives } = folder();
    const from = Date.now();
    const result = await run(withDaemon('sleep 30'), { cwd, sec: 1, signal: never });
    expect(Date.now() - from).toBeLessThan(SOON_MS);
    expect(result).toContain('timed out');
    expect(daemonLives()).toBe(true);
  });

  it('ends at Stop', async () => {
    const { cwd, daemonLives } = folder();
    const stop = new AbortController();
    const running = run(withDaemon('sleep 30'), { cwd, sec: 60, signal: stop.signal });
    await until(() => existsSync(join(cwd, 'pid')));
    const from = Date.now();
    stop.abort();
    await running;
    expect(Date.now() - from).toBeLessThan(SOON_MS);
    expect(daemonLives()).toBe(true);
  });
});

describe('the output of a command that leaves a daemon', { timeout: DAEMON_MS + 10_000 }, () => {
  const run = (command: string, cwd: string) =>
    RUNS[2][1](command, { cwd, sec: 15, signal: new AbortController().signal });

  it('is whole, also when quail comes to read it only after the command has ended', async () => {
    const { cwd } = folder();
    // As much as fits in the pipe: more than that, and the command waits for a reader before it can end.
    const running = run(withDaemon(`printf '%05000d' 0; echo THE-END; touch ended`), cwd);
    const end = Date.now() + SOON_MS;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(join(cwd, 'ended')) && Date.now() < end) Atomics.wait(pause, 0, 0, 20);
    Atomics.wait(pause, 0, 0, 500);
    const result = await running;
    expect(result).toContain(`${'0'.repeat(5000)}THE-END`);
  });

  it('is whole when there is a lot of it', async () => {
    const { cwd } = folder();
    const result = await run(withDaemon(`head -c 900000 /dev/zero | tr '\\0' x; echo THE-END`), cwd);
    expect(result).toContain(`${'x'.repeat(900_000)}THE-END`);
  });

  it('does not wait for a daemon that writes all the time, nor end it', async () => {
    const { cwd, daemonLives, wrote } = folder({ chatty: true });
    const from = Date.now();
    const result = await run(withDaemon('while [ ! -f wrote ]; do sleep 0.05; done; echo ready'), cwd);
    expect(Date.now() - from).toBeLessThan(SOON_MS);
    expect(result).toContain('ready');
    // It goes on writing: a closed pipe would end it at its next word.
    const before = wrote();
    await until(() => wrote() > before + 20);
    expect(daemonLives()).toBe(true);
  });

  it('is still waited for while a process of the command’s own writes it', async () => {
    const { cwd } = folder();
    expect(await run('(sleep 0.6; echo late) & echo early', cwd)).toMatch(/early.*late/);
  });
});

describe('a command that has ended while quail still reads after a daemon', { timeout: DAEMON_MS + 10_000 }, () => {
  it('is not stopped any more, and leaves nothing that would keep its output', async () => {
    const { cwd } = folder({ chatty: true });
    const late = new AbortController();
    const run = spawnSandboxed(withDaemon('exit 3'), { cwd, signal: late.signal });
    run.child.stdout.on('data', () => {});
    run.child.on('exit', () => late.abort());
    expect(await new Promise((resolve) => run.onEnded(resolve))).toBe(3);
    expect(run.stoppedFor).toBeUndefined();
    expect(run.child.stdout.listenerCount('close')).toBe(0);
  });
});

describe('a background job that leaves a daemon with its output', { timeout: DAEMON_MS + 10_000 }, () => {
  it('has ended soon after its command, with its own exit code and output', async () => {
    const { cwd, daemonLives } = folder();
    const job = startJob(withDaemon('echo ready; exit 3'), cwd, false);
    await until(() => runningJobs(cwd).length === 0);
    expect(listJobs(cwd)).toEqual([expect.objectContaining({ id: job.id, exitCode: 3, out: 'ready\n' })]);
    expect(daemonLives()).toBe(true);
  });

  it('is no longer listed as running once it is stopped', async () => {
    const { cwd, daemonLives } = folder();
    const job = startJob(withDaemon('sleep 30'), cwd, false);
    await until(() => existsSync(join(cwd, 'pid')));
    expect(killJob(job.id)).toBe(true);
    await until(() => runningJobs(cwd).length === 0);
    expect(daemonLives()).toBe(true);
  });
});
