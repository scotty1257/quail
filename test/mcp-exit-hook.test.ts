import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startMcpServersFrom, stopMcp } from '../src/mcp';

// Its own file: the hook is registered once per module instance, and vitest gives each file a fresh one.

const script = join(__dirname, 'fixtures', 'fake-mcp.mjs');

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
});
