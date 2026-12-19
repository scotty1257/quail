import type { Config } from '../config';
import { BackendError } from '../llm/backend';
import { remoteModel } from '../llm/providers';
import { managedLocal } from '../models/llamastart';
import { startableProvider } from '../models/providerstart';

/** A local server quail may start again when it stops in the middle of a turn. */
export interface RestartableServer {
  /** For the notice: "Lost the connection to <name>". */
  name: string;
  /** Start it and wait until it answers; throws (`failed`, or why the start failed) when it can't. */
  restart(failed: Error): Promise<void>;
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
          async restart() {
            const { ensureLlamaServer } = await import('../models/llamastart');
            try {
              await ensureLlamaServer(local);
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
      async restart() {
        const { ensureProviderServer } = await import('../models/providerstart');
        try {
          await ensureProviderServer(config, provider);
        } catch (e) {
          throw new BackendError((e as Error).message, 'unavailable');
        }
      },
    };
  if (remoteModel(model) || !config.startOllama) return undefined;
  return {
    name: 'Ollama',
    async restart(failed) {
      const { startOllama } = await import('../models/ollamastart');
      if (!(await startOllama(config.host))) throw failed;
    },
  };
}

/** The provider's start command, or undefined when it has none or quail won't run the one it has. */
function startableOrNone(config: Config, model: string) {
  try {
    return startableProvider(config, model);
  } catch {
    return undefined;
  }
}
