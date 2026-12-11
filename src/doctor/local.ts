import { existsSync, statSync } from 'node:fs';
import type { Config } from '../config';
import { expandHome, findLlamaServer, llamaHealth, managedLocal } from '../llamastart';
import { gb } from '../memfit';
import type { Check } from './check';

/**
 * quail's own llama-server, when some role uses a `local/…` model: the binary, the model file and whether the server
 * answers. A stopped server is fine while `[local] start` is on, since quail starts it when a session needs it.
 * Nothing when no role uses it. `findBin` stands in for the PATH search (tests).
 */
export async function localChecks(config: Config, o: { findBin?: () => string | undefined } = {}): Promise<Check[]> {
  const roles = Object.entries(config.models)
    .filter(([, m]) => m && managedLocal(config, m))
    .map(([role]) => role);
  if (!roles.length) return [];
  const { local } = config;
  const out: Check[] = [];
  if (local.start) out.push(binaryCheck((o.findBin ?? findLlamaServer)()), modelFileCheck(local.model));
  const url = `http://127.0.0.1:${local.port}`;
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
      fix: 'Start llama-server on that port, or set [local] start = true to let quail start it',
    });
  return out;
}

function binaryCheck(bin: string | undefined): Check {
  return bin
    ? { name: 'llama-server', status: 'ok', detail: bin }
    : {
        name: 'llama-server',
        status: 'fail',
        detail: 'not found on PATH',
        fix: 'brew install llama.cpp, or set [local] start = false and run a server yourself',
      };
}

function modelFileCheck(model: string): Check {
  const path = expandHome(model);
  if (!existsSync(path))
    return {
      name: 'Local model',
      status: 'fail',
      detail: `${model} doesn't exist`,
      fix: 'Download the GGUF there, or set [local] model in the config to one you have',
    };
  return { name: 'Local model', status: 'ok', detail: `${model} · ${gb(statSync(path).size)}` };
}
