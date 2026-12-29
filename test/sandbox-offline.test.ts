import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvalFor } from '../src/agent/approval';
import { localServicePorts } from '../src/agent/egress';
import { DEFAULTS } from '../src/config';
import { type Offline, sandboxProfile, spawnSandboxed } from '../src/sandbox';
import { runCheck, runHooks } from '../src/settings';
import { runCommandTool } from '../src/tools/shell';
import { realTempDir, toolCtx } from './helpers';
import { canStartSandbox } from './own-sandbox';

/**
 * The sandbox with the network off, which the egress guard asks for once a conversation is tainted. 192.0.2.1 is a
 * documentation address nothing answers at: outside the sandbox a connection to it only times out.
 */
const CONNECT_OUT =
  "node -e \"require('net').connect(9, '192.0.2.1').on('error', (e) => { console.log(e.code); process.exit(1); }); setTimeout(() => { console.log('timeout'); process.exit(2); }, 3000)\"";

const NO_LOCAL: Offline = { note: '', localPorts: [] };

/** Run `command` in the sandbox and collect its output and exit code. */
function sandboxed(
  command: string,
  cwd: string,
  offline: Pick<Offline, 'localPorts'> | undefined,
): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve) => {
    const { child, onEnded } = spawnSandboxed(command, { cwd, sandbox: true, offline, timeoutMs: 10_000 });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    onEnded((code) => resolve({ out, code }));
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
  it('denies Launch Services and Apple Events always, and adds the network rules only when offline', () => {
    const online = sandboxProfile('/tmp/x');
    expect(online).toContain('(deny lsopen)');
    expect(online).toContain('(deny appleevent-send)');
    expect(online).not.toContain('network-outbound');
    // The launchservicesd mach-lookup is no longer denied: with it unreachable `open` fell back to a local launch
    // that escaped the sandbox (#189). The lsopen operation blocks the open cleanly with the daemon reachable.
    expect(online).not.toContain('launchservicesd');
    const offline = sandboxProfile('/tmp/x', NO_LOCAL);
    expect(offline).toContain('(deny network-outbound)');
    expect(offline).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(offline).toContain('(deny lsopen)');
    expect(offline).toContain('(deny appleevent-send)');
  });

  it('denies localhost too when a known local service listens there', () => {
    expect(sandboxProfile('/tmp/x', { localPorts: [11434] })).not.toContain('localhost');
  });

  it.runIf(canStartSandbox)(
    'refuses a connection out, allows one to localhost when no local service is known',
    async () => {
      const cwd = realTempDir('offline');
      expect((await sandboxed(CONNECT_OUT, cwd, NO_LOCAL)).out.trim()).toBe('EPERM');
      const local = await sandboxed(
        `curl -s http://127.0.0.1:${port}/ && curl -s http://localhost:${port}/`,
        cwd,
        NO_LOCAL,
      );
      expect(local.out).toBe('local oklocal ok');
    },
    20_000,
  );

  it.runIf(canStartSandbox)(
    'refuses localhost when a local service is known (the model server could forward the data)',
    async () => {
      const cwd = realTempDir('offline');
      const r = await sandboxed(`curl -sS -m 2 http://127.0.0.1:${port}/`, cwd, { localPorts: [port] });
      expect(r.code).not.toBe(0);
      expect(r.out).not.toContain('local ok');
    },
    20_000,
  );

  it.runIf(canStartSandbox)(
    'refuses DNS lookups, which can carry data out in the name',
    async () => {
      const cwd = realTempDir('offline');
      const lookup = `node -e "require('dns').lookup('example.com', (e) => console.log(e ? e.code : 'resolved'))"`;
      expect((await sandboxed(lookup, cwd, NO_LOCAL)).out.trim()).toBe('ENOTFOUND');
    },
    20_000,
  );

  it.runIf(canStartSandbox)(
    'refuses Launch Services (open) and Apple Events (osascript), while node and tsc still run',
    async () => {
      const cwd = realTempDir('offline');
      writeFileSync(join(cwd, 'page.html'), '<html></html>');
      // `open` asks Launch Services to run another app, which would be outside the sandbox; the lsopen operation is
      // denied, so it fails with LS error -54 and starts nothing (#189).
      const open = await sandboxed('open -g page.html', cwd, NO_LOCAL);
      expect(open.out).toMatch(/error -54/);
      // Asks Finder something that needs an Apple Event; the send is denied (-600), so it reaches nothing.
      const ae = await sandboxed(`osascript -e 'tell application "Finder" to count windows'`, cwd, NO_LOCAL);
      expect(ae.out).toMatch(/\((-600|-13056)\)/);
      const tools = await sandboxed(
        'node -e "console.log(\'node ok\')" && npx --no-install tsc --version',
        process.cwd(),
        NO_LOCAL,
      );
      expect(tools.out).toMatch(/node ok\nVersion \d/);
    },
    30_000,
  );

  it.runIf(canStartSandbox)(
    'a failed check that ran offline says why',
    async () => {
      const cwd = realTempDir('offline');
      const offline = { note: '\n[network blocked: test note]', localPorts: [] };
      const r = await runCheck(CONNECT_OUT, cwd, undefined, 10, true, offline);
      expect(r.ok).toBe(false);
      expect(r.output).toContain('EPERM');
      expect(r.output.endsWith(offline.note)).toBe(true);
    },
    20_000,
  );

  it.runIf(canStartSandbox)(
    'a sandboxed hook runs offline after a taint',
    async () => {
      const cwd = realTempDir('offline');
      const hooks = [{ event: 'UserPromptSubmit' as const, command: CONNECT_OUT }];
      const offline = { note: '', localPorts: [] };
      const r = await runHooks(hooks, 'UserPromptSubmit', { cwd, sessionId: 's', sandbox: true, offline });
      expect(r.warnings.join('\n')).toMatch(/exited 1/);
    },
    20_000,
  );
});

describe('localServicePorts', () => {
  it('finds the local model server, local providers and SearXNG, not remote hosts', () => {
    const config = structuredClone(DEFAULTS);
    config.host = 'http://127.0.0.1:11434';
    config.web.searxngUrl = 'http://localhost:8888';
    config.providers = {
      local: { baseUrl: 'http://localhost:8080/v1' },
      remote: { baseUrl: 'https://openrouter.ai/api/v1' },
    } as never;
    expect(localServicePorts(config)).toEqual([8080, 8888, 11434]);
  });
});

describe('approvalFor without the offline sandbox', () => {
  const approval = (command: string, egressOffline: boolean) =>
    approvalFor(runCommandTool, { command }, 'exec', {
      rules: { allow: [], deny: [], ask: [] },
      cwd: realTempDir('offline'),
      ctx: toolCtx(realTempDir('offline')),
      auto: true,
      allowed: new Set(),
      egress: { read: 'read ~/.zshrc (a secret file)' },
      egressOffline,
    });

  it('asks for every exec command after a taint; with it, a local command runs', () => {
    expect(approval('mkdir -p out', false).ask).toBe(true);
    expect(approval('mkdir -p out', true).ask).toBe(false);
  });
});
