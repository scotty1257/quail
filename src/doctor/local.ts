import { existsSync } from 'node:fs';
import { advice, inShell, SERVER_CONFIG_FILE } from '../advice';
import type { Config } from '../config';
import {
  findLlamaServer,
  llamaHealth,
  managedLocal,
  modelsFolderPath,
  readModelList,
  singleModelMessage,
} from '../models/llamastart';
import { type LocalModel, listLocalModels, missingLocalModel } from '../models/local';
import { whyPassedBy } from '../sandbox';
import { type Surface, surface } from '../util/surface';
import type { Check } from './check';

/**
 * quail's own llama-server, when some role uses a `local/…` model: the binary, the models folder (and that each
 * role's model is in it) and whether the server answers. A stopped server is fine while `[local] start` is on, since
 * quail starts it when a session needs it. Nothing when no role uses it. `findBin` stands in for the PATH search
 * (tests).
 */
export async function localChecks(
  config: Config,
  o: { findBin?: () => string | undefined; at?: Surface } = {},
): Promise<Check[]> {
  const at = o.at ?? surface();
  const roles = Object.entries(config.models)
    .filter(([, m]) => m && managedLocal(config, m))
    .map(([role]) => role);
  if (!roles.length) return [];
  const { local } = config;
  const out: Check[] = [];
  const url = `http://127.0.0.1:${local.port}`;
  const list = await readModelList(local.port);
  if (list && 'single' in list) {
    if (local.start) out.push(binaryCheck((o.findBin ?? findLlamaServer)(), at));
    out.push({
      name: 'Local server',
      status: 'fail',
      detail: `${url} · serves one model (${list.single}), not the folder in [local] models`,
      fix:
        at === 'terminal'
          ? singleModelMessage(local.port, list.single).replace(/^.*: stop it/, 'Stop it')
          : `Run ${inShell('pkill llama-server', at)} so Quail starts one that serves every model, or set another ${at === 'app' ? 'Port in Settings ▸ Local server' : `[local] port in ${SERVER_CONFIG_FILE} and restart Quail`}`,
    });
    return out;
  }
  if (local.start) out.push(binaryCheck((o.findBin ?? findLlamaServer)(), at), await modelsCheck(config, roles, at));
  const health = await llamaHealth(local.port);
  const used = roles.join(', ');
  if (health === 'ok') out.push({ name: 'Local server', status: 'ok', detail: `${url} · running · ${used}` });
  else if (health === 'loading')
    out.push({ name: 'Local server', status: 'ok', detail: `${url} · loading the model · ${used}` });
  else if (local.start)
    out.push({
      name: 'Local server',
      status: 'ok',
      detail: `${url} · not running; quail starts it when a session needs it · ${used}`,
    });
  else
    out.push({
      name: 'Local server',
      status: 'fail',
      detail: `${url} · not running (used for ${used})`,
      fix: {
        terminal: 'Start llama-server on that port, or set [local] start = true to let quail start it',
        app: 'Turn on Start llama-server if it is not running in Settings ▸ Local server',
        web: `Set [local] start = true in ${SERVER_CONFIG_FILE} and restart Quail`,
      }[at],
    });
  return out;
}

function binaryCheck(bin: string | undefined, at: Surface): Check {
  return bin
    ? { name: 'llama-server', status: 'ok', detail: bin }
    : {
        name: 'llama-server',
        status: 'fail',
        detail: whyPassedBy('llama-server') ?? 'not found on PATH',
        fix: {
          terminal: 'brew install llama.cpp, or set [local] start = false and run a server yourself',
          app: `Run ${inShell('brew install llama.cpp', 'app')}`,
          web: advice('llamaServer', 'web').replace(/\.$/, ''),
        }[at],
      };
}

/** Where the models folder is set. */
const MODELS_SETTING: Record<Surface, string> = {
  terminal: '[local] models in the config',
  app: 'Models folder in Settings ▸ Local server',
  web: `[local] models in ${SERVER_CONFIG_FILE}`,
};

/** The models folder: it exists, and every role's `local/<id>` is one of its models (or the running server's). */
async function modelsCheck(config: Config, roles: string[], at: Surface): Promise<Check> {
  const folder = config.local.models;
  const models = await listLocalModels(config);
  if (!models.length && !existsSync(modelsFolderPath(config.local)))
    return {
      name: 'Local models',
      status: 'fail',
      detail: `${folder} doesn't exist`,
      fix: `Put your GGUF models there, or set ${MODELS_SETTING[at]} to the folder that has them${at === 'web' ? ' and restart Quail' : ''}`,
    };
  const missing = roles
    .map((role) => [role, config.models[role as keyof Config['models']].slice('local/'.length)] as const)
    .filter(([, id]) => missingLocalModel(id, models, folder));
  const ids = models.map((m) => m.id).join(', ');
  if (missing.length)
    return {
      name: 'Local models',
      status: 'fail',
      detail: `not in ${folder}: ${missing.map(([role, id]) => `${role}: local/${id}`).join(', ')}`,
      fix: models.length
        ? `${at === 'terminal' ? `Use one of ${ids} (local/<name>)` : `Choose one of ${ids} in Settings ▸ Models`}, or put the GGUF in ${folder}`
        : `Put the GGUF in ${folder}: a file there is local/<file name>, a folder of one is local/<folder name>`,
    };
  const detail = `${folder} · ${models.map(describe).join(', ')}`;
  // The router reads the folder when it starts: a projector put there since is on disk but not in use.
  const unseen = models.filter((m) => m.projector && m.vision === false).map((m) => m.id);
  if (unseen.length) return { name: 'Local models', status: 'warn', detail, fix: unseenProjectors(unseen, at) };
  return { name: 'Local models', status: 'ok', detail };
}

/** What to do about models whose vision projector the running server started without. */
function unseenProjectors(ids: string[], at: Surface): string {
  const many = ids.length > 1;
  const what = `${listed(ids)} ${many ? 'have vision projectors' : 'has a vision projector'} the running server didn't load`;
  const them = many ? 'they' : 'it';
  return at === 'terminal'
    ? `${what}: restart llama-server (pkill llama-server; quail starts it again) so ${them} can see images`
    : `${what}. Run ${inShell('pkill llama-server', at)}: Quail starts it again, and then ${them} can see images`;
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0]);

/**
 * `ornith-35b-gguf (loaded, vision)`: a model and, when the server has it in memory or is loading it, that, and
 * whether it can see images.
 */
const describe = (m: LocalModel) => {
  const notes = [m.status === 'unloaded' ? '' : m.status, m.vision ? 'vision' : ''].filter(Boolean);
  return notes.length ? `${m.id} (${notes.join(', ')})` : m.id;
};
