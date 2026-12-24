import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Config, parseConfigText } from '../src/config';
import { StdioTransport } from '../src/mcp/stdio';
import type { McpServerConfig } from '../src/mcp/transport';
import { languageServerEnv, serverEnv } from '../src/util/childenv';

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

  it('gets a number or a flag of its env table in config.toml as text, and a date only in quotes', async () => {
    const { raw } = parseConfigText(
      '[mcp.servers.a.env]\nDEBUG=1\nVERBOSE = true\nDAY = "2024-06-01"\nSINCE = 2024-06-01\n',
    );
    const { env } = (raw as unknown as Config).mcp.servers.a;
    for (const inheritEnv of [false, true]) {
      const seen = (await envSeenBy({ env, inheritEnv })).env;
      expect(seen).toMatchObject({ DEBUG: '1', VERBOSE: 'true', DAY: '2024-06-01' });
      expect(seen.SINCE).toBeUndefined();
    }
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

describe('languageServerEnv', () => {
  it('adds the toolchain locations language servers need, still without keys or tokens', () => {
    vi.stubEnv('DOTNET_ROOT', '/opt/homebrew/opt/dotnet/libexec');
    vi.stubEnv('JAVA_HOME', '/Library/Java/Home');
    vi.stubEnv('GOPATH', '/Users/me/go');
    vi.stubEnv('VIRTUAL_ENV', '/p/.venv');
    vi.stubEnv('RUSTUP_TOOLCHAIN', 'stable');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_secret');
    vi.stubEnv('GOPROXY_TOKEN', 'secret');
    const env = languageServerEnv();
    expect(env.DOTNET_ROOT).toBe('/opt/homebrew/opt/dotnet/libexec');
    expect(env.JAVA_HOME).toBe('/Library/Java/Home');
    expect(env.GOPATH).toBe('/Users/me/go');
    expect(env.VIRTUAL_ENV).toBe('/p/.venv');
    expect(env.RUSTUP_TOOLCHAIN).toBe('stable');
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GOPROXY_TOKEN).toBeUndefined();
    expect(serverEnv().DOTNET_ROOT).toBeUndefined();
  });
});
