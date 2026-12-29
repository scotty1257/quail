import { mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config';
import { keyAdvice } from '../llm/keyadvice';
import { projectsDir } from '../paths';
import { stopOnSignals } from '../shutdown';
import { servesBrowsers } from '../util/surface';
import { type AuthOptions, enrolmentLink } from '../web/auth';
import { issueDeviceToken } from '../web/passkeys';
import type { CliArgs } from './args';
import { fail } from './fail';
import { readPort } from './flags';
import { say } from './print';

/**
 * The passkey options for the configured address, or a sentence naming the setting to fix. The origin must be an
 * https URL (or http://localhost) with nothing after the host, because a passkey is bound to the host name and the browser sends exactly
 * this string as Origin.
 */
export function authOptionsFor(origin: string): AuthOptions | string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return 'Set web.origin in config.toml to the address you open quail web at, such as https://quail.example.';
  }
  // Browsers treat http://localhost as a secure context (passkeys and __Host- cookies work there), so trying quail
  // web on the Mac needs no certificate. Every other address must be https.
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost');
  if (!secure || url.origin !== origin.replace(/\/$/, '')) {
    return `web.origin must be https://host with no path, or http://localhost:port (it is ${origin}).`;
  }
  return { origin: url.origin, rpId: url.hostname };
}

/**
 * Where `quail web` listens and the address it answers to: flags first, then [web] in config.toml. Returns a sentence
 * naming the flag or setting to fix when one is wrong.
 */
export function webServeOptions(
  config: Config,
  values: { port?: string; host?: string; origin?: string },
): { origin: string; port: number; host: string } | string {
  const port = readPort(values.port ?? String(config.web.port));
  if (typeof port === 'string') return port;
  const auth = authOptionsFor(values.origin ?? config.web.origin);
  if (typeof auth === 'string') return auth;
  return { origin: auth.origin, port, host: values.host ?? '127.0.0.1' };
}

/**
 * `quail web enroll`: print a one-time link that registers a passkey (run it on the server:
 * `fly ssh console -C "quail web enroll"`). `quail web token <device>`: print a bearer token for a machine with no
 * browser, such as the Mac's memory sync. Both are only reachable from the server's own command line.
 */
export async function webCommand(config: Config, { rest, values }: CliArgs) {
  const [action, ...args] = rest;
  if (action === undefined) return serveWeb(config, values);
  if (action === 'enroll' || action === 'enrol') {
    const auth = authOptionsFor(config.web.origin);
    if (typeof auth === 'string') fail(auth);
    say(`Open this within 10 minutes on the device to add, then follow the page:\n\n  ${enrolmentLink(auth)}\n`);
    return;
  }
  if (action === 'token') {
    const device = args.join(' ').trim();
    if (!device) fail('Usage: quail web token <device name>, such as quail web token mac');
    say(issueDeviceToken(device));
    return;
  }
  fail('Usage: quail web [--port n] [--host h] [--origin url] | quail web enroll | quail web token <device>');
}

/**
 * Runs the server until SIGTERM or SIGINT, then saves every conversation and the database; a second signal doesn't wait
 * for that. Conversations run in the projects folder (the clones, and chats at its top). The browser client is the
 * bundle beside this file (dist/web).
 */
async function serveWeb(config: Config, values: CliArgs['values']) {
  const options = webServeOptions(config, values);
  if (typeof options === 'string') fail(options);
  const [{ SessionHub }, { settleOnceStarted }, { startWebServer }, { closeDb, getDb }] = await Promise.all([
    import('../engine/hub'),
    import('../engine/assistant'),
    import('../web/server'),
    import('../store/db'),
  ]);
  // Before it listens: right after an update this can wait for another quail (LockedDatabase), and nobody is answered
  // while it does.
  getDb();
  mkdirSync(projectsDir(), { recursive: true });
  servesBrowsers();
  const hub = new SessionHub({ config, roots: [projectsDir()], keyAdvice });
  const staticDir = fileURLToPath(new URL('./web', import.meta.url));
  const server = await startWebServer(config, {
    ...options,
    staticDir,
    hub,
    // Fly sets FLY_APP_NAME on its machines; only there is Fly-Client-IP the proxy's word rather than the client's.
    trustProxy: process.env.FLY_APP_NAME !== undefined,
  }).catch((e: Error) => fail(`quail web could not start: ${e.message}`));
  const { port } = server.address() as AddressInfo; // the one the system picked, for --port 0
  say(`quail web on ${options.host}:${port}, answering at ${options.origin}`);
  // Said once at startup: a container without whisper.cpp or the Caramel-2 model serves no voice, and the log says why.
  const voiceOff = hub.voiceOff();
  say(voiceOff ? `Voice is off: ${voiceOff}` : 'Voice is on: whisper.cpp hears and Caramel-2 speaks.');
  const cancelSettling = settleOnceStarted({ changed: () => hub.assistantChanged(), log: say });
  stopOnSignals(async () => {
    cancelSettling();
    server.close();
    await hub.closeAll();
    closeDb();
  });
}
