import chalk from 'chalk';
import type { Config } from '../config';
import { listModels, OllamaUnavailable } from '../llm/client';
import { missingKey, remoteModel } from '../llm/providers';
import { managedLocal } from './llamastart';

/** The model can't run; the message says why and what to do. */
export class ModelNotReady extends Error {}

/** How getting a model ready talks to whoever waits for it. */
export interface Waiting {
  /** Says what is being started. */
  log: (line: string) => void;
  /** Offers to download an Ollama model that isn't installed; resolves to whether it is there now. */
  offerPull?: (model: string) => Promise<boolean>;
}

/**
 * Make sure the model can run before the session starts: a `local/…` one needs quail's llama-server (started if it's
 * down and `[local] start` allows) and the model in its folder; a hosted one needs its key; an Ollama one needs the
 * server (started if it's down and config startOllama allows) and the model installed. Throws ModelNotReady.
 */
export async function readyModel(config: Config, model: string, { log, offerPull }: Waiting): Promise<void> {
  const local = managedLocal(config, model);
  if (local?.start) {
    const { ensureLlamaServer } = await import('./llamastart');
    await ensureLlamaServer(local, { log }).catch(notReady);
    const { listLocalModels, missingLocalModel } = await import('./local');
    const missing = missingLocalModel(model.slice('local/'.length), await listLocalModels(config), local.models);
    if (missing) throw new ModelNotReady(missing);
    return;
  }
  const remote = remoteModel(model);
  const { prepareModelServer } = await import('./providerstart');
  try {
    for await (const line of prepareModelServer(config, model)) log(line);
  } catch (e) {
    notReady(e as Error);
  }
  if (remote) {
    if (missingKey(remote))
      throw new ModelNotReady(`No API key for ${remote.provider}. Set it with ${chalk.bold(remote.keyHint)}`);
    return;
  }
  const models = await installedModels(config, log);
  const names = new Set(models.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
  if (names.has(model) || names.has(`${model}:latest`) || (await offerPull?.(model))) return;
  throw new ModelNotReady(
    `Model ${chalk.bold(model)} isn't installed. Pull it with ${chalk.bold(`ollama pull ${model}`)}, or pick one with -m:\n` +
      models.map((m) => `    ${m.name}`).join('\n'),
  );
}

function notReady(e: Error): never {
  throw new ModelNotReady(e.message);
}

/** Ollama's models. When it isn't running it is started, as you would have (config startOllama = false: it isn't). */
async function installedModels(config: Config, log: (line: string) => void) {
  try {
    return await listModels(config.host);
  } catch (e) {
    const { startOllama } = await import('./ollamastart');
    if (e instanceof OllamaUnavailable && config.startOllama && (await startOllama(config.host, { log })))
      return await listModels(config.host);
    throw new ModelNotReady(e instanceof OllamaUnavailable ? e.message : `Ollama error: ${(e as Error).message}`);
  }
}
