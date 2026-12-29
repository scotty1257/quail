import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS, type Hook } from '../src/config';
import { loadSettings, runHooks, trustProject } from '../src/settings';
import { realTempDir } from './helpers';
import { canStartSandbox } from './own-sandbox';

let project: string;
beforeEach(() => {
  project = realTempDir('hook-failclosed');
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('PATH', '/usr/bin:/bin');
});
afterEach(() => vi.unstubAllEnvs());

const pre = (command: string, more: Partial<Hook> = {}): Hook => ({ event: 'PreToolUse', command, ...more });
const run = (hook: Hook, o: { sandbox?: boolean; event?: Hook['event'] } = {}) =>
  runHooks([hook], o.event ?? 'PreToolUse', {
    cwd: project,
    sessionId: 's1',
    tool: 'run_command',
    args: { command: 'ls' },
    sandbox: o.sandbox,
  });

/** A hook script in the project that isn't executable, so the shell can't run it (exit 126). */
function notExecutable(): string {
  const path = join(project, 'hook.sh');
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o644);
  return path;
}

const FAILURES: [string, () => Hook, RegExp][] = [
  ['times out', () => pre('sleep 5', { timeout: 0.3 }), /timed out after 0\.3s/],
  ['exits with a code other than 0 or 2', () => pre('echo boom >&2; exit 1'), /exited with 1/],
  ['names a command that does not exist', () => pre('/nonexistent/quail-hook'), /couldn't start/],
  ['is not executable', () => pre(notExecutable()), /couldn't start/],
  ['is killed by a signal', () => pre('kill -9 $$'), /killed by SIGKILL/],
];

describe('a PreToolUse hook with failClosed', () => {
  for (const [what, hook, how] of FAILURES) {
    it(`blocks the call when it ${what}`, async () => {
      const h = hook();
      const out = await run({ ...h, failClosed: true });
      expect(out.block).toBeDefined();
      expect(out.block).toContain(h.command);
      expect(out.block).toMatch(how);
      expect(out.block).toMatch(/not run/);
      const notice = out.warnings.join('\n');
      expect(notice).toContain(h.command);
      expect(notice).toContain('failClosed');
    }, 10_000);

    it(`lets the call run when it ${what} without failClosed`, async () => {
      const out = await run(hook());
      expect(out.block).toBeUndefined();
      expect(out.warnings).toHaveLength(1);
      expect(out.warnings[0]).not.toContain('failClosed');
    }, 10_000);
  }

  // 0 reads as "no limit", and read as a number it stopped the hook at once, which here blocked every call (#342).
  it.each([0, -5, Number.NaN, 'soon'])('gives a hook with timeout = %j the default time', async (timeout) => {
    const hook = pre('sleep 0.3; echo checked', { failClosed: true, timeout: timeout as number });
    expect(await run(hook)).toEqual({ context: ['checked'], warnings: [] });
  });

  it('blocks the call when the shell itself cannot start', async () => {
    vi.stubEnv('SHELL', '/nonexistent/sh');
    const out = await run(pre('true', { failClosed: true }));
    expect(out.block).toMatch(/couldn't start/);
    expect((await run(pre('true'))).block).toBeUndefined();
  });

  it('still allows on exit 0 and blocks with its own message on exit 2', async () => {
    const ok = await run(pre('echo fine', { failClosed: true }));
    expect(ok).toEqual({ context: ['fine'], warnings: [] });
    const no = await run(pre('echo "no rm here" >&2; exit 2', { failClosed: true }));
    expect(no.block).toBe('no rm here');
    expect(no.warnings).toEqual([]);
  });

  it('treats a value other than false as on, so a typo in the type never fails open', async () => {
    const out = await run({ ...pre('exit 1'), failClosed: 'yes' as unknown as boolean });
    expect(out.block).toBeDefined();
    expect((await run(pre('exit 1', { failClosed: false }))).block).toBeUndefined();
  });

  it('blocks without blaming the hook when the user stops the turn while it runs', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    const out = await runHooks([pre('sleep 5', { failClosed: true })], 'PreToolUse', {
      cwd: project,
      sessionId: 's1',
      tool: 'run_command',
      signal: stop.signal,
    });
    expect(out.block).toMatch(/stopped/);
    expect(out.block).not.toMatch(/failed|fixing/);
    expect(out.warnings).toEqual([]);
  }, 10_000);

  it('only changes PreToolUse hooks', async () => {
    const out = await run({ event: 'PostToolUse', command: 'exit 1', failClosed: true }, { event: 'PostToolUse' });
    expect(out.block).toBeUndefined();
    expect(out.warnings).toHaveLength(1);
  });

  it.runIf(canStartSandbox)(
    'blocks the call when the sandbox stops the hook',
    async () => {
      // The sandbox denies writes to PATH folders, even inside the project (as in hook-sandbox.test.ts).
      mkdirSync(join(project, 'bin'));
      vi.stubEnv('PATH', [join(project, 'bin'), '/usr/bin', '/bin'].join(':'));
      const out = await run(pre('echo x > bin/planted || exit 3', { failClosed: true }), { sandbox: true });
      expect(out.block).toMatch(/exited with 3/);
      expect(out.warnings.join('\n')).toMatch(/auto mode's sandbox/);
    },
    10_000,
  );
});

describe('failClosed in project settings', () => {
  it('comes through from a trusted .quail/settings.toml', async () => {
    vi.stubEnv('QUAIL_DATA_DIR', realTempDir('hook-failclosed-data'));
    mkdirSync(join(project, '.quail'));
    writeFileSync(
      join(project, '.quail', 'settings.toml'),
      '[[hooks]]\nevent = "PreToolUse"\ncommand = "exit 1"\nfailClosed = true\n',
    );
    trustProject(project);
    const { hooks } = loadSettings(structuredClone(DEFAULTS), project);
    expect(hooks).toEqual([{ event: 'PreToolUse', command: 'exit 1', failClosed: true }]);
    const out = await runHooks(hooks, 'PreToolUse', { cwd: project, sessionId: 's1', tool: 'read_file' });
    expect(out.block).toMatch(/exited with 1/);
  });
});

describe('a hook whose match is an invalid regex', () => {
  it('runs for every tool, so a failClosed guard blocks a tool it was not written for', async () => {
    const hooks: Hook[] = [pre('exit 1', { match: 'run_(', failClosed: true })];
    const out = await runHooks(hooks, 'PreToolUse', { cwd: project, sessionId: 's1', tool: 'read_file' });
    expect(out.block).toMatch(/exited with 1/);
  });
});
