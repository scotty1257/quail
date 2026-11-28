import chalk from 'chalk';
import type { Config } from '../config';
import { tildify } from '../ui/components';
import { theme } from '../ui/theme';
import type { CliArgs } from './args';
import { fail } from './fail';
import { startMcpServers } from './mcp';

/** `quail serve [port]`: the local HTTP API, with its token and auto-mode policy printed once at start. */
export async function serveCommand(config: Config, { rest, values }: CliArgs) {
  const cwd = process.cwd();
  const { startServer, serverAddress, serveToken } = await import('../server');
  const port = Number(rest[0] ?? 4317);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`Not a port: ${rest[0]}`);
  const { token, source } = serveToken(values.token);
  await startMcpServers(config, false);
  const server = await startServer(config, { port, token, allowAuto: !!values.auto, root: cwd }).catch((e: Error) =>
    fail(e.message),
  );
  const dim = chalk.hex(theme.faint);
  // A token the user chose isn't echoed: it may be reused elsewhere, and stdout often ends up in a log.
  const shown = source === 'generated' ? token : `the one from ${source === 'flag' ? '--token' : 'QUAIL_SERVE_TOKEN'}`;
  console.log(
    [
      `quail API on ${serverAddress(server)} — POST /sessions, then POST /sessions/:id/messages (SSE)`,
      `token: ${shown}`,
      dim(
        '  send it on every request as Authorization: Bearer <token>; set your own with --token or QUAIL_SERVE_TOKEN',
      ),
      `sessions work in ${tildify(cwd)} and below`,
      values.auto
        ? 'auto: on — sessions created with auto: true approve their own edits and commands'
        : dim('auto: off — restart with quail serve --auto to allow auto: true sessions'),
    ].join('\n'),
  );
}
