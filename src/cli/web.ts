import type { Config } from '../config';
import { type AuthOptions, enrolmentLink } from '../web/auth';
import { issueDeviceToken } from '../web/passkeys';
import type { CliArgs } from './args';
import { fail } from './fail';

/**
 * The passkey options for the configured address, or a sentence naming the setting to fix. The origin must be an
 * https URL with nothing after the host, because a passkey is bound to the host name and the browser sends exactly
 * this string as Origin.
 */
export function authOptionsFor(origin: string): AuthOptions | string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return 'Set web.origin in config.toml to the address you open quail web at, such as https://quail.example.';
  }
  if (url.protocol !== 'https:' || url.origin !== origin.replace(/\/$/, '')) {
    return `web.origin must be https://host with no path (it is ${origin}).`;
  }
  return { origin: url.origin, rpId: url.hostname };
}

/**
 * `quail web enroll`: print a one-time link that registers a passkey (run it on the server:
 * `fly ssh console -C "quail web enroll"`). `quail web token <device>`: print a bearer token for a machine with no
 * browser, such as the Mac's memory sync. Both are only reachable from the server's own command line.
 */
export async function webCommand(config: Config, { rest }: CliArgs) {
  const [action, ...args] = rest;
  if (action === 'enroll' || action === 'enrol') {
    const auth = authOptionsFor(config.web.origin);
    if (typeof auth === 'string') fail(auth);
    console.log(
      `Open this within 10 minutes on the device to add, then follow the page:\n\n  ${enrolmentLink(auth)}\n`,
    );
    return;
  }
  if (action === 'token') {
    const device = args.join(' ').trim();
    if (!device) fail('Usage: quail web token <device name>, such as quail web token mac');
    console.log(issueDeviceToken(device));
    return;
  }
  fail('Usage: quail web enroll | quail web token <device>');
}
