import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkProfile,
  hash12,
  type LlamaServerProfile,
  type OllamaProfile,
  PROFILE_TIMEOUTS,
} from '../src/models/profile';

describe('profile checks time out', () => {
  let server: Server;
  let host = '';
  const saved = { ...PROFILE_TIMEOUTS };
  beforeAll(async () => {
    process.env.QUAIL_PROFILES_DIR = mkdtempSync(join(tmpdir(), 'quail-prof-'));
    // Accepts the connection and never answers: a half-open server.
    server = createServer(() => {});
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    PROFILE_TIMEOUTS.request = 200;
    PROFILE_TIMEOUTS.load = 200;
  });
  afterAll(() => {
    Object.assign(PROFILE_TIMEOUTS, saved);
    server.closeAllConnections();
    server.close();
  });

  it('reports a silent Ollama as timed out', async () => {
    const p: OllamaProfile = {
      id: 't',
      backend: 'ollama',
      model: 'm',
      base: 'm',
      digest: 'd',
      templateHash: hash12('T'),
      templateSource: 'gguf',
      numCtx: 4096,
      keepAlive: '-1',
      env: {},
      ollamaVersion: '1',
      createdAt: '',
    };
    const checks = await checkProfile(p, host);
    expect(checks[0].ok).toBe(false);
    expect(checks[0].actual).toMatch(/timed out/);
  });

  it('reports a silent llama-server as timed out', async () => {
    const p: LlamaServerProfile = {
      id: 'l',
      backend: 'llama-server',
      provider: 'local',
      url: `${host}/v1`,
      model: 'm',
      nCtx: 4096,
      args: [],
      createdAt: '',
    };
    const checks = await checkProfile(p, host);
    expect(checks[0].ok).toBe(false);
    expect(checks[0].actual).toMatch(/timed out/);
  });
});
