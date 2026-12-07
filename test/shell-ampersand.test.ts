import { describe, expect, it, vi } from 'vitest';
import { hasBackgroundAmpersand } from '../src/tools/setuphints';
import { runCommandTool } from '../src/tools/shell';
import { realTempDir, toolCtx } from './helpers';

// The hint names the fix: run the command with background=true and read it with the jobs tool.
const AMPERSAND_HINT = /background=true/;

describe('hasBackgroundAmpersand', () => {
  it.each(['sleep 9 & echo hi', 'npm run dev &', 'npm run dev & sleep 1', 'a &\nb', 'echo x; sleep 9 &'])(
    '%j runs a statement in the background',
    (command) => {
      expect(hasBackgroundAmpersand(command)).toBe(true);
    },
  );

  it.each(['a && b', 'a 2>&1', 'a &> out', 'a >& out', 'a |& b', "echo '&'", 'echo "a & b"', 'echo \\&', 'ls'])(
    '%j has no background statement',
    (command) => {
      expect(hasBackgroundAmpersand(command)).toBe(false);
    },
  );
});

/** The output of a foreground run_command that is cut off by its timeout (the tool returns a result or a bare string). */
async function timedOutOutput(command: string): Promise<string> {
  const r = await runCommandTool.run({ command, timeout_sec: 1 }, toolCtx(realTempDir('amp')));
  return typeof r === 'string' ? r : r.output;
}

describe('run_command: a command that timed out because of a trailing &', () => {
  it('says to run it with background=true', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const output = await timedOutOutput('sleep 20 & echo started');
    expect(output).toContain('started');
    expect(output).toContain('[timed out after 1s]');
    expect(output).toMatch(AMPERSAND_HINT);
    vi.unstubAllEnvs();
  });

  it('does not add the hint to a command that only timed out', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const output = await timedOutOutput('sleep 20');
    expect(output).toContain('[timed out after 1s]');
    expect(output).not.toMatch(AMPERSAND_HINT);
    vi.unstubAllEnvs();
  });

  it('does not add the hint for && or a redirect that merges output', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const output = await timedOutOutput('sleep 20 2>&1 && echo started');
    expect(output).toContain('[timed out after 1s]');
    expect(output).not.toMatch(AMPERSAND_HINT);
    vi.unstubAllEnvs();
  });
});
