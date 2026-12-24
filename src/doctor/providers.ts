import { remoteModel } from '../llm/providers';
import { inDesktopApp } from '../util/inapp';
import type { Check } from './check';

/**
 * OpenRouter: once a key is set (environment, config, `quail setup openrouter` or, `inApp`, Settings ▸ Keys), check
 * it's accepted.
 */
export async function openRouterCheck(inApp = inDesktopApp()): Promise<Check> {
  const or = remoteModel('openrouter/x');
  if (!or?.apiKey)
    return {
      name: 'OpenRouter',
      status: 'ok',
      detail: `not connected (optional) — ${inApp ? 'set OPENROUTER_API_KEY in Settings ▸ Keys' : 'quail setup openrouter'} to use hosted models`,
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
        fix: inApp ? 'Set a new OPENROUTER_API_KEY in Settings ▸ Keys' : 'quail setup openrouter (paste a new key)',
      };
}

/** NVIDIA NIM: once a key is set, check it's accepted (without spending quota; see checkNvidiaKey). */
export async function nvidiaCheck(inApp = inDesktopApp()): Promise<Check> {
  const nv = remoteModel('nvidia/x');
  if (!nv?.apiKey)
    return {
      name: 'NVIDIA NIM',
      status: 'ok',
      detail: `not connected (optional) — ${inApp ? 'set NVIDIA_API_KEY in Settings ▸ Keys' : 'quail setup nvidia'} to use hosted models`,
    };
  const { checkNvidiaKey } = await import('../llm/nvidia');
  const r = await checkNvidiaKey(nv.apiKey);
  return r.ok
    ? { name: 'NVIDIA NIM', status: 'ok', detail: 'key accepted' }
    : {
        name: 'NVIDIA NIM',
        status: 'fail',
        detail: r.error,
        fix: inApp ? 'Set a new NVIDIA_API_KEY in Settings ▸ Keys' : 'quail setup nvidia (paste a new key)',
      };
}
