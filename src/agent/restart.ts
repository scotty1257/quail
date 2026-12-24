import type { Config } from '../config';
import { BackendError } from '../llm/backend';
import { remoteModel } from '../llm/providers';
import { managedLocal } from '../models/llamastart';
import { startableProvider } from '../models/providerstart';
import { localAddress, serverSeen } from '../models/seen';

/** A local server quail may start again when it stops in the middle of a turn. */
export interface RestartableServer {
  /** For the notice: "Starting <name>…", "Lost the connection to <name>". */
  name: string;
  /** Where it answers, as src/models/seen.ts knows it. */
  address: string;
  /**
   * Start it and wait until it answers; throws (`failed`, or why the start failed) when it can't. Returns at once when
   * `signal` aborts: the server goes on starting, and the turn's next request sees the abort.
   */
  restart(failed: Error, signal?: AbortSignal): Promise<void>;
}

/**
 * The server behind `model` that quail started or would start, when the config lets it: Ollama for a bare name
 * (`startOllama`), the `[local]` llama-server for a `local/…` model on the built-in provider (`[local] start`), and
 * the server of a provider with a `start` command.
 * Undefined for hosted models and a user's own servers, whose failure is only reported.
 */
export function restartableServer(config: Config, model: string): RestartableServer | undefined {
  const local = managedLocal(config, model);
  if (local)
    return local.start
      ? {
          name: 'llama-server',
          address: localAddress(local.port),
          async restart(_failed, signal) {
            const { ensureLlamaServer } = await import('../models/llamastart');
            try {
              await ensureLlamaServer(local, { signal });
            } catch (e) {
              throw new BackendError((e as Error).message, 'unavailable');
            }
          },
        }
      : undefined;
  const provider = startableOrNone(config, model);
  if (provider)
    return {
      name: `the server for ${provider.name}`,
      address: localAddress(provider.port),
      async restart(_failed, signal) {
        const { ensureProviderServer } = await import('../models/providerstart');
        try {
          await ensureProviderServer(config, provider, { signal });
        } catch (e) {
          throw new BackendError((e as Error).message, 'unavailable');
        }
      },
    };
  if (remoteModel(model) || !config.startOllama) return undefined;
  return {
    name: 'Ollama',
    address: config.host,
    async restart(failed, signal) {
      const { startOllama } = await import('../models/ollamastart');
      if (!(await startOllama(config.host, { signal })) && !signal?.aborted) throw failed;
    },
  };
}

/**
 * What the owner reads as the server is started: only starting, which is routine and no warning, for one that was
 * never up: nothing listened at its address (the connection was refused) and it hasn't answered since quail started.
 * Anything else is a lost connection, a server that took the first message and crashed too.
 */
export function restartNotice(
  server: RestartableServer,
  failed: Error,
): { text: string; tone?: 'info'; discard?: true } {
  const refused = failed instanceof BackendError && failed.code === 'ECONNREFUSED';
  if (refused && !serverSeen(server.address)) return { text: `Starting ${server.name}…`, tone: 'info' };
  return { text: `Lost the connection to ${server.name} — restarting it and trying again`, discard: true };
}

/** The provider's start command, or undefined when it has none or quail won't run the one it has. */
function startableOrNone(config: Config, model: string) {
  try {
    return startableProvider(config, model);
  } catch {
    return undefined;
  }
}
