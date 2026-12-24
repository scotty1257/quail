import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TIMER_MS, spawnSandboxed } from '../src/sandbox';
import type { ToolResult } from '../src/tools/registry';
import { runCommandTool, timeoutSeconds } from '../src/tools/shell';
import { realTempDir, toolCtx } from './helpers';

/**
 * run_command's timeout_sec as models send it (#318). 0 or -1 means "no limit" or "not used", and a number of seconds
 * past Node's timer limit fires the timer at once; each of them used to stop the command before it did anything.
 */

beforeEach(() => vi.stubEnv('SHELL', '/bin/sh'));
afterEach(() => vi.unstubAllEnvs());

const run = async (timeout_sec?: number, command = 'sleep 0.3; echo finished') =>
  (await runCommandTool.run({ command, timeout_sec }, toolCtx(realTempDir('timeout')))) as ToolResult;

describe('run_command timeout_sec', () => {
  it.each([0, -1, 9_999_999])('%d lets the command finish', async (timeout) => {
    const r = await run(timeout);
    expect(r.output).toContain('finished');
    expect(r.output).toContain('[exit 0]');
    expect(r.isError).toBe(false);
  });

  it('says which limit applied when the one asked for is too long', async () => {
    expect((await run(9_999_999)).output).toContain('timeout_sec 9999999 is too long; the limit was 2147483 seconds');
    expect((await run(60)).output).not.toContain('timeout_sec');
    expect((await run(0)).output).not.toContain('timeout_sec');
  });

  it('still stops a command at an ordinary timeout', async () => {
    const r = await run(0.2, 'sleep 5');
    expect(r.output).toContain('[timed out after 0.2s]');
    expect(r.isError).toBe(true);
  });
});

describe('timeoutSeconds', () => {
  it('is 120 when the call gives none, or 0 or less', () => {
    expect([undefined, 0, -1, -0.5].map(timeoutSeconds)).toEqual([120, 120, 120, 120]);
  });

  it('keeps an ordinary value and stops at the most a timer can wait', () => {
    expect([0.2, 1, 600].map(timeoutSeconds)).toEqual([0.2, 1, 600]);
    expect(timeoutSeconds(9_999_999)).toBe(Math.floor(MAX_TIMER_MS / 1000));
  });
});

// Hooks and automatic checks take their timeout from the config and start their commands here too.
it("spawnSandboxed doesn't stop a command at once for a timeout past the timer's limit", async () => {
  const run = spawnSandboxed('sleep 0.3', { cwd: realTempDir('timeout'), timeoutMs: MAX_TIMER_MS + 1 });
  await new Promise<void>((resolve) => run.onEnded(() => resolve()));
  expect(run.stoppedFor).toBeUndefined();
});

// Adding a listener to a signal that has fired already hears nothing, so the command used to run to its end.
it('spawnSandboxed stops a command at once when its signal was aborted before it started', async () => {
  const run = spawnSandboxed('sleep 2', { cwd: realTempDir('aborted'), signal: AbortSignal.abort() });
  let said = '';
  run.child.stderr.on('data', (d) => (said += d));
  const signal = await new Promise((resolve) => run.onEnded((_code, by) => resolve(by)));
  expect(said).toBe('');
  expect(run.stoppedFor).toBe('abort');
  expect(signal).toBe('SIGTERM');
});
