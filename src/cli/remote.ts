import { hostname } from 'node:os';
import type { Config } from '../config';
import { saveKey } from '../config/credentials';
import { saveConfigValue } from '../config/edit';
import { forgetRemoteToken, REMOTE_KEY, syncMemory, syncSummary } from '../memory/sync';
import { configPath } from '../paths';
import type { CliArgs } from './args';
import { fail } from './fail';

/** How often login asks whether the owner has approved the link, and how long it waits in all (the link's life). */
const POLL_MS = 2000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

export interface LoginDeps {
  print: (line: string) => void;
  pollMs?: number;
  timeoutMs?: number;
}

/**
 * Links this Mac to a quail web server: asks it for a device link, prints the link for the owner to open in a
 * signed-in browser, and waits for them to approve it. The token the server then hands over goes into
 * credentials.json (mode 600) and the address into memory.remote. Returns the device name the server recorded.
 * Throws a sentence when the server refuses or the link is not approved in time.
 */
export async function remoteLogin(origin: string, device: string, deps: LoginDeps): Promise<string> {
  const base = new URL(origin).origin;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      // The server checks Origin on every POST; this is its own address, which is what the page sends too.
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  const started = await post('/api/device/start', { device });
  const link = (await started.json()) as { secret?: string; link?: string; check?: string; error?: string };
  if (!started.ok || !link.secret) throw new Error(link.error ?? `the server answered ${started.status}`);
  deps.print(`Open this link in a browser signed in to quail, and approve "${device}":\n\n  ${link.link}\n`);
  deps.print(`Check that the page shows ${link.check}. Waiting for approval…`);
  const end = Date.now() + (deps.timeoutMs ?? LOGIN_TIMEOUT_MS);
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, deps.pollMs ?? POLL_MS));
    const res = await post('/api/device/poll', { secret: link.secret });
    if (res.status === 202) continue;
    const reply = (await res.json()) as { token?: string; device?: string; error?: string };
    if (!res.ok || !reply.token) throw new Error(reply.error ?? `the server answered ${res.status}`);
    saveKey(REMOTE_KEY, reply.token);
    saveConfigValue(configPath(), 'memory', 'remote', base);
    return reply.device ?? device;
  }
  throw new Error('The link was not approved in time. Run quail remote login again.');
}

/** Forgets this Mac's token. Memory stays here; the server keeps the token until it is revoked in Settings. */
export function remoteLogout(): void {
  forgetRemoteToken();
}

/** One sentence on where memory syncs and how a sync just now went. Runs a sync. */
export async function remoteStatus(config: Config): Promise<string> {
  return syncSummary(await syncMemory(config), config.memory.remote).text;
}

/** `quail remote login <address> [device name]`, `quail remote status`, `quail remote logout`. */
export async function remoteCommand(config: Config, { rest }: CliArgs) {
  const [action, ...args] = rest;
  if (action === 'login') {
    const [origin, ...name] = args;
    if (!origin) fail('Usage: quail remote login <address>, such as quail remote login https://quail.example.com');
    const device = name.join(' ').trim() || hostname().replace(/\.local$/, '');
    try {
      const recorded = await remoteLogin(origin, device, { print: (l) => console.log(l) });
      console.log(`Signed in as ${recorded}. Memory now syncs with ${new URL(origin).origin}.`);
    } catch (e) {
      fail(`Could not sign in: ${(e as Error).message}`);
    }
    return;
  }
  if (action === 'status') return console.log(await remoteStatus(config));
  if (action === 'logout') {
    remoteLogout();
    return console.log('Signed out. Memory stays on this Mac; revoke the device in Settings on quail web too.');
  }
  fail('Usage: quail remote login <address> | quail remote status | quail remote logout');
}
