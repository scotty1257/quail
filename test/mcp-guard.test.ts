import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioTransport } from '../src/mcp/stdio';
import type { TransportEvents } from '../src/mcp/transport';
import { KILL_GRACE_MS } from '../src/sandbox';
import { tempDir } from './helpers';

/*
 * What becomes of an MCP server's processes when quail stops it or when it ends by itself, and that the guard which
 * ends it with quail (test/command-guard.test.ts) is nothing a server notices.
 */

const script = join(__dirname, 'fixtures', 'fake-mcp.mjs');
/** Whether a process, or with a negative number a process group, is there. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (done: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return done();
};
/** The process ids of a process group's guards. */
const guardsOf = (pgid: number) =>
  spawnSync('pgrep', ['-f', `quail-guard ${pgid}$`], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter(Boolean);

const transports: StdioTransport[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const transport of transports.splice(0)) transport.stop();
});

/** A started transport, what the server said, why it closed, and its process id. */
function start(command: string, args: string[], env: Record<string, string> = {}, cwd?: string) {
  const closed: string[] = [];
  let text = '';
  const events = { onText: (t: string) => (text += t), onClosed: (why: string) => closed.push(why) };
  const transport = new StdioTransport({ command, args, env, cwd }, events as unknown as TransportEvents);
  transport.connect();
  transports.push(transport);
  const { child } = transport as unknown as { child?: { pid?: number } };
  return { transport, closed, said: () => text, pid: child?.pid ?? 0 };
}

/** The process groups signalled, by a spy that lets nothing through. */
const signals = () => {
  const spy = vi.spyOn(process, 'kill').mockImplementation(() => true);
  return () => spy.mock.calls.filter(([, signal]) => signal !== 0).map(([pid]) => pid);
};

describe('stopping a server', () => {
  it('signals nothing once its processes are gone, when their number may be another program’s', async () => {
    const { transport, closed, pid } = start(process.execPath, [script]);
    expect(await until(() => running(-pid), 5000)).toBe(true);
    process.kill(-pid, 'SIGKILL');
    expect(await until(() => closed.length > 0 && !running(-pid), 5000)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    const signalled = signals();
    transport.stop();
    expect(signalled()).toEqual([]);
  });

  it('signals once, however often it is stopped', async () => {
    const { transport, pid } = start(process.execPath, [script]);
    transport.stop();
    expect(await until(() => !running(-pid), KILL_GRACE_MS + 4000)).toBe(true);
    const signalled = signals();
    transport.stop();
    expect(signalled()).toEqual([]);
  }, 15_000);
});

// A server that is edited, switched off or removed is stopped so, while quail runs on.
describe.each([
  ['by itself', []],
  ['by a launcher that passes the signal on', ['forwards']],
  ['by a launcher that ignores the signal', ['keeps']],
  ['by a launcher that ends without passing the signal on', ['ends']],
])('stopping a server started %s', (_, way) => {
  const fixture = (name: string) => join(__dirname, 'fixtures', name);
  const args = [
    ...(way.length ? [fixture('launcher.mjs'), ...way, process.execPath] : []),
    fixture('saving-server.cjs'),
  ];
  const started = async (env: Record<string, string> = {}) => {
    const cwd = tempDir('mcp-saves');
    const { transport, pid } = start(process.execPath, args, env, cwd);
    expect(await until(() => existsSync(join(cwd, 'pgid')), 5000)).toBe(true);
    return { transport, cwd, pid };
  };

  it('gives it one SIGTERM and the time to save', async () => {
    const { transport, cwd, pid } = await started();
    transport.stop();
    expect(await until(() => !running(-pid), 2 * KILL_GRACE_MS + 4000)).toBe(true);
    expect(readFileSync(join(cwd, 'told'), 'utf8')).toBe('SIGTERM\n');
    expect(existsSync(join(cwd, 'saved'))).toBe(true);
  }, 15_000);

  it('leaves nothing running when it ignores SIGTERM', async () => {
    const { transport, cwd, pid } = await started({ STUBBORN: '1' });
    transport.stop();
    expect(await until(() => !running(-pid), 2 * KILL_GRACE_MS + 4000)).toBe(true);
    expect(existsSync(join(cwd, 'told'))).toBe(true);
    expect(await until(() => guardsOf(pid).length === 0, KILL_GRACE_MS + 2000)).toBe(true);
  }, 15_000);
});

describe('a server that ends by itself', () => {
  it('takes its guard with it', async () => {
    const { closed, pid } = start(process.execPath, ['-e', 'setTimeout(() => process.exit(3), 500)']);
    expect(await until(() => guardsOf(pid).length === 1, 5000)).toBe(true);
    expect(await until(() => closed.length > 0, 5000)).toBe(true);
    expect(closed).toEqual([expect.stringMatching(/^exited with code 3\./)]);
    expect(await until(() => guardsOf(pid).length === 0, 2000)).toBe(true);
  }, 15_000);

  // A wrapper such as npx that is killed leaves the server it started, which nothing talks to any more.
  it('takes what it left running with it, also a process that ignores SIGTERM', async () => {
    const left = join(tempDir('mcp-left'), 'pid');
    const { closed } = start('/bin/sh', ['-c', '(trap "" TERM; exec sleep 60) & echo $! > "$0"', left]);
    expect(await until(() => closed.length > 0 && existsSync(left), 5000)).toBe(true);
    const pid = Number(readFileSync(left, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    expect(await until(() => !running(pid), KILL_GRACE_MS + 4000)).toBe(true);
  }, 15_000);

  // A guard that were its child would keep it waiting until quail ends.
  it('ends also when it first waits for all the children it has', async () => {
    const { closed } = start('perl', ['-e', '1 while wait() != -1']);
    expect(await until(() => closed.length > 0, 5000)).toBe(true);
    expect(closed).toEqual([expect.stringMatching(/^exited with code 0\./)]);
  });
});

describe('starting a server', () => {
  const closedBy = async (started: ReturnType<typeof start>) => {
    expect(await until(() => started.closed.length > 0, 5000)).toBe(true);
    return started.closed;
  };

  it('says that a command is not there', async () => {
    expect(await closedBy(start('no-such-mcp-server', []))).toEqual([
      'could not start `no-such-mcp-server`: command not found',
    ]);
    expect(await closedBy(start('./no/such/server', []))).toEqual([
      'could not start `./no/such/server`: command not found',
    ]);
  });

  it('says that a file is not executable, whether it is named by its path or found by its name', async () => {
    const dir = tempDir('mcp-forbidden');
    const file = join(dir, 'my-server');
    writeFileSync(file, '#!/bin/sh\n');
    const why = "is not executable. Run chmod +x on it, or correct the server's command.";
    expect(await closedBy(start(file, []))).toEqual([`could not start \`${file}\`: it ${why}`]);
    expect(await closedBy(start('./my-server', [], {}, dir))).toEqual([
      `could not start \`./my-server\`: ${file} ${why}`,
    ]);
    expect(await closedBy(start('my-server', [], { PATH: `/usr/bin:${dir}` }))).toEqual([
      `could not start \`my-server\`: ${file} ${why}`,
    ]);
  });

  // An upgrade of Python takes away the one that an installed server's first line names.
  it('says that the program a script runs with is not there', async () => {
    const file = join(tempDir('mcp-interpreter'), 'my-server');
    writeFileSync(file, '#!/nowhere/bin/python3.12 -u\nprint("up")\n', { mode: 0o755 });
    expect(await closedBy(start(file, []))).toEqual([
      `could not start \`${file}\`: it runs with /nowhere/bin/python3.12, which is not there. Install the server again, or correct its command.`,
    ]);
  });

  it('says that its folder is not there', async () => {
    const cwd = join(tempDir('mcp-folder'), 'gone');
    expect(await closedBy(start(process.execPath, [script], {}, cwd))).toEqual([
      `could not start \`${process.execPath}\`: its folder ${cwd} does not exist`,
    ]);
  });

  it('gives it every argument and variable as they are written', async () => {
    const names = ['with-dash', 'a.b', 'DYLD_QUAIL_TEST'];
    const values = ['one', '$ two', 'x\ny'];
    const args = ['a b', '--', '$HOME', '', '-x'];
    const print =
      'console.log(JSON.stringify([...process.argv.slice(2), ...process.argv[1].split(" ").map((n) => process.env[n])]))';
    const env = Object.fromEntries(names.map((name, i) => [name, values[i]!]));
    const { said } = start(process.execPath, ['-e', print, names.join(' '), ...args], env);
    expect(await until(() => said() !== '', 5000)).toBe(true);
    expect(JSON.parse(said())).toEqual([...args, ...values]);
  });

  it('starts a command whose name begins with a dash', async () => {
    const bin = join(tempDir('mcp-dash'), 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, '-server'), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    const { said } = start('-server', ['ready'], { PATH: bin });
    expect(await until(() => said() !== '', 5000)).toBe(true);
    expect(said()).toBe('ready');
  });
});
