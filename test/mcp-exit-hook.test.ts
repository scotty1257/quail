import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startMcpServersFrom, stopMcp } from '../src/mcp';
import { KILL_GRACE_MS } from '../src/sandbox';
import { tempDir } from './helpers';

// Its own file: the hook is registered once per module instance, and vitest gives each file a fresh one.

const script = join(__dirname, 'fixtures', 'fake-mcp.mjs');

/** What listened for the exit before any server started: vitest's own and the shell tool's. */
const others = process.listeners('exit');

afterEach(() => stopMcp());

describe('the MCP exit hook', () => {
  it('is set before a server is spawned, so quitting while it starts still stops its process', async () => {
    const before = process.listeners('exit').filter((l) => l === stopMcp).length;
    const start = startMcpServersFrom(
      { slow: { command: process.execPath, args: [script], env: { FAKE_MCP_TOOLS: 'hang' } } },
      60_000,
    );
    // Still starting (tools/list is never answered), yet the hook is there.
    expect(process.listeners('exit').filter((l) => l === stopMcp).length).toBe(before + 1);
    stopMcp();
    await start;
  });

  it('ends a server that ignores its input closing and SIGTERM, though no timer fires once quail exits', async () => {
    const pidFile = join(tempDir('mcp-stubborn'), 'pid');
    await startMcpServersFrom(
      { stubborn: { command: process.execPath, args: [script], env: { FAKE_MCP_STUBBORN: pidFile } } },
      60_000,
    );
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const running = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(running()).toBe(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const hook of process.listeners('exit').filter((l) => !others.includes(l))) hook.call(process, 0);
      const end = Date.now() + KILL_GRACE_MS + 3000;
      while (running() && Date.now() < end) await new Promise((r) => setImmediate(r));
      expect(running()).toBe(false);
    } finally {
      vi.useRealTimers();
      if (running()) process.kill(pid, 'SIGKILL');
    }
  }, 15_000);
});
