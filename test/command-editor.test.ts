import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import type { ToolResult } from '../src/tools/registry';
import { runCommandTool } from '../src/tools/shell';
import { HOLDS_NOTHING, realTempDir } from './helpers';

afterEach(() => vi.unstubAllEnvs());

describe('run_command and editors', () => {
  it('a git commit that would open an editor fails at once instead of hanging until the timeout', async () => {
    const cwd = realTempDir('editor');
    execFileSync('git', ['init', '-q'], { cwd });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd });
    execFileSync('git', ['config', 'user.name', 't'], { cwd });
    vi.stubEnv('EDITOR', 'vi');
    vi.stubEnv('GIT_EDITOR', 'vi');
    vi.stubEnv('VISUAL', 'vi');
    const ctx = { cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal, ...HOLDS_NOTHING };

    const started = Date.now();
    const r = (await runCommandTool.run({ command: 'git commit --allow-empty', timeout_sec: 5 }, ctx)) as ToolResult;
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(4000);
    expect(r.output).not.toContain('timed out');
    expect(r.output).toMatch(/-m/);
  }, 15_000);
});
