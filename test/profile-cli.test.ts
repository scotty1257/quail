import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/privatefs', async (orig) => {
  const real = await orig<typeof import('../src/privatefs')>();
  return { ...real, writePrivateFile: vi.fn(real.writePrivateFile) };
});

const { writePrivateFile } = await import('../src/privatefs');
const { profileCommand } = await import('../src/cli/profilerun');
const { PROFILE_TIMEOUTS } = await import('../src/models/profile');
const { DEFAULTS } = await import('../src/config');
const { configPath } = await import('../src/paths');

describe('quail profile use', () => {
  it('rewrites config.toml through writePrivateFile', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // The first call creates config.toml (through writePrivateFile already); the second is a plain rewrite.
    await profileCommand(DEFAULTS, ['use', 'none'], {});
    vi.mocked(writePrivateFile).mockClear();
    await profileCommand(DEFAULTS, ['use', 'none'], {});
    expect(writePrivateFile).toHaveBeenCalledWith(configPath(), expect.any(String));
    expect(readFileSync(configPath(), 'utf8')).not.toMatch(/^profile\s*=/m);
  });
});

describe('quail profile llama', () => {
  let server: Server;
  let url = '';
  const saved = { ...PROFILE_TIMEOUTS };
  beforeAll(async () => {
    server = createServer(() => {});
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    PROFILE_TIMEOUTS.request = 200;
  });
  afterAll(() => {
    Object.assign(PROFILE_TIMEOUTS, saved);
    server.closeAllConnections();
    server.close();
  });

  it('says the server timed out instead of waiting forever', async () => {
    const errors: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => errors.push(String(s)) > 0);
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
    await expect(profileCommand(DEFAULTS, ['llama', 'l'], { url })).rejects.toThrow('exit');
    expect(errors.join('\n')).toMatch(/timed out/);
  });
});
