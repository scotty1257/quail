import chalk from 'chalk';
import type { Config } from '../config';
import { theme } from '../style';
import { tildify } from '../util/format';
import type { CliArgs } from './args';
import { fail } from './fail';
import { startMcpServers } from './mcp';

const DEFAULT_PORT = 4317;

/**
 * The port `quail serve` listens on: `--port n`, or the word after `serve`. Returns a sentence when it isn't a port,
 * or when both are given and differ, since using either would leave the other ignored.
 */
function servePort({ rest, values }: CliArgs): number | string {
  const [word] = rest;
  const flag = values.port;
  if (word !== undefined && flag !== undefined && word !== flag)
    return `Two ports given, ${word} and --port ${flag}. Give one of them.`;
  const given = flag ?? word;
  if (given === undefined) return DEFAULT_PORT;
  // Digits only: Number() reads an empty value as 0, which would pick a random port.
  if (!/^\d+$/.test(given) || Number(given) > 65535)
    return `Not a port: ${given || '""'}. Give a number from 0 to 65535 (0 picks a free port).`;
  return Number(given);
}

/** `quail serve [port]`: the local HTTP API, with its token and auto-mode policy printed once at start. */
export async function serveCommand(config: Config, args: CliArgs) {
  const { values } = args;
  const cwd = process.cwd();
  const { startServer, serverAddress, serveToken } = await import('../serve');
  const port = servePort(args);
  if (typeof port === 'string') fail(port);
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
