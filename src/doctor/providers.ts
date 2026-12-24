import { keyPlace } from '../advice';
import { remoteModel } from '../llm/providers';
import { surface } from '../util/surface';
import type { Check } from './check';

/**
 * OpenRouter: once a key is set (environment, config, `quail setup openrouter`, or Settings ▸ Keys in the app),
 * check it's accepted.
 */
export async function openRouterCheck(at = surface()): Promise<Check> {
  const or = remoteModel('openrouter/x');
  if (!or?.apiKey)
    return {
      name: 'OpenRouter',
      status: 'ok',
      detail: `not connected (optional) — ${at === 'terminal' ? 'quail setup openrouter' : `set ${keyPlace('OPENROUTER_API_KEY', at)}`} to use hosted models`,
    };
  const { checkOpenRouterKey, creditNote } = await import('../llm/openrouter');
  const r = await checkOpenRouterKey(or.apiKey);
  return r.ok
    ? {
        name: 'OpenRouter',
        status: 'ok',
        detail: `key accepted${r.label ? ` (${r.label})` : ''}${creditNote(r.remaining)}`,
      }
    : {
        name: 'OpenRouter',
        status: 'fail',
        detail: r.error,
        fix:
          at === 'terminal'
            ? 'quail setup openrouter (paste a new key)'
            : `Set a new ${keyPlace('OPENROUTER_API_KEY', at)}`,
      };
}

/** NVIDIA NIM: once a key is set, check it's accepted (without spending quota; see checkNvidiaKey). */
export async function nvidiaCheck(at = surface()): Promise<Check> {
  const nv = remoteModel('nvidia/x');
  if (!nv?.apiKey)
    return {
      name: 'NVIDIA NIM',
      status: 'ok',
      detail: `not connected (optional) — ${at === 'terminal' ? 'quail setup nvidia' : `set ${keyPlace('NVIDIA_API_KEY', at)}`} to use hosted models`,
    };
  const { checkNvidiaKey } = await import('../llm/nvidia');
  const r = await checkNvidiaKey(nv.apiKey);
  return r.ok
    ? { name: 'NVIDIA NIM', status: 'ok', detail: 'key accepted' }
    : {
        name: 'NVIDIA NIM',
        status: 'fail',
        detail: r.error,
        fix: at === 'terminal' ? 'quail setup nvidia (paste a new key)' : `Set a new ${keyPlace('NVIDIA_API_KEY', at)}`,
      };
}
