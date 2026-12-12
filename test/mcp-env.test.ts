import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioTransport } from '../src/mcp/stdio';
import type { McpServerConfig } from '../src/mcp/transport';
import { serverEnv } from '../src/util/childenv';

/** Start a "server" that writes the environment it was given to a file and exits; resolve with that env and why it closed. */
async function envSeenBy(cfg: Partial<McpServerConfig>): Promise<{ env: Record<string, string>; closed: string }> {
  const out = join(mkdtempSync(join(tmpdir(), 'quail-mcp-env-')), 'env.json');
  const script = `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`;
  const closed = await new Promise<string>((resolve) => {
    const t = new StdioTransport(
      { command: process.execPath, args: ['-e', script], ...cfg },
      {
        onText: () => {},
        onClosed: resolve,
        onRequestFailed: () => {},
        onRequestOpened: () => false,
        onSessionLost: async () => false,
      },
    );
    t.connect();
  });
  return { env: JSON.parse(readFileSync(out, 'utf8')), closed };
}

afterEach(() => vi.unstubAllEnvs());

describe('a stdio MCP server', () => {
  it('does not see your secrets by default, only a minimal environment', async () => {
    vi.stubEnv('HF_TOKEN', 'hf_secret');
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or');
    vi.stubEnv('LC_ALL', 'en_GB.UTF-8');
    const { env } = await envSeenBy({});
    expect(env.HF_TOKEN).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.LC_ALL).toBe('en_GB.UTF-8');
  });

  it('sees everything with inheritEnv = true', async () => {
    vi.stubEnv('HF_TOKEN', 'hf_secret');
    expect((await envSeenBy({ inheritEnv: true })).env.HF_TOKEN).toBe('hf_secret');
  });

  it('gets what its env table names, with $NAME read from your environment', async () => {
    vi.stubEnv('HF_TOKEN', 'hf_secret');
    const { env } = await envSeenBy({ env: { HF_TOKEN: '$HF_TOKEN', MODE: 'fast' } });
    expect(env).toMatchObject({ HF_TOKEN: 'hf_secret', MODE: 'fast' });
  });

  it('names an env variable it asked for that is not set, without any value', async () => {
    vi.stubEnv('GITHUB_TOKEN', '');
    const { closed } = await envSeenBy({ env: { GITHUB_TOKEN: '$GITHUB_TOKEN' } });
    expect(closed).toContain('GITHUB_TOKEN is not set');
  });
});

describe('serverEnv (also used for language servers)', () => {
  it('keeps the allowlist and drops keys, tokens and secrets', () => {
    vi.stubEnv('AWS_SECRET', 'x');
    vi.stubEnv('TERM', 'xterm-256color');
    const env = serverEnv();
    expect(env.AWS_SECRET).toBeUndefined();
    expect(env.TERM).toBe('xterm-256color');
  });
});
