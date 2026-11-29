import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canSandbox, sandboxProfile, spawnSandboxed } from '../src/sandbox';
import { runCheck } from '../src/settings';
import { realTempDir } from './helpers';

/**
 * The sandbox with the network off, which the egress guard asks for once a conversation is tainted. 192.0.2.1 is a
 * documentation address nothing answers at: outside the sandbox a connection to it only times out.
 */
const CONNECT_OUT =
  "node -e \"require('net').connect(9, '192.0.2.1').on('error', (e) => { console.log(e.code); process.exit(1); }); setTimeout(() => { console.log('timeout'); process.exit(2); }, 3000)\"";

/** Run `command` in the sandbox and collect its output and exit code. */
function sandboxed(command: string, cwd: string, offline: boolean): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve) => {
    const { child } = spawnSandboxed(command, { cwd, sandbox: true, offline, timeoutMs: 10_000 });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ out, code }));
  });
}

let server: Server;
let port: number;
beforeAll(async () => {
  server = createServer((_q, r) => r.end('local ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

describe('the offline sandbox profile', () => {
  it('adds the network rules only when asked', () => {
    expect(sandboxProfile('/tmp/x')).not.toContain('network-outbound');
    expect(sandboxProfile('/tmp/x', true)).toContain('(deny network-outbound)');
    expect(sandboxProfile('/tmp/x', true)).toContain('(allow network-outbound (remote ip "localhost:*"))');
  });

  it.runIf(canSandbox)(
    'refuses a connection out, allows one to localhost',
    async () => {
      const cwd = realTempDir('offline');
      expect((await sandboxed(CONNECT_OUT, cwd, true)).out.trim()).toBe('EPERM');
      const local = await sandboxed(
        `curl -s http://127.0.0.1:${port}/ && curl -s http://localhost:${port}/`,
        cwd,
        true,
      );
      expect(local.out).toBe('local oklocal ok');
    },
    20_000,
  );

  it.runIf(canSandbox)(
    'refuses DNS lookups, which can carry data out in the name',
    async () => {
      const cwd = realTempDir('offline');
      const lookup = `node -e "require('dns').lookup('example.com', (e) => console.log(e ? e.code : 'resolved'))"`;
      expect((await sandboxed(lookup, cwd, true)).out.trim()).toBe('ENOTFOUND');
    },
    20_000,
  );

  it.runIf(canSandbox)(
    'a failed check that ran offline says why',
    async () => {
      const cwd = realTempDir('offline');
      const note = '\n[network blocked: test note]';
      const r = await runCheck(CONNECT_OUT, cwd, undefined, 10, true, note);
      expect(r.ok).toBe(false);
      expect(r.output).toContain('EPERM');
      expect(r.output.endsWith(note)).toBe(true);
    },
    20_000,
  );
});
