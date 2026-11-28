import { remoteModel } from '../llm/providers';
import type { Check } from './check';

/** OpenRouter: once a key is set (environment, config or `quail setup openrouter`), check it's accepted. */
export async function openRouterCheck(): Promise<Check> {
  const or = remoteModel('openrouter/x');
  if (!or?.apiKey)
    return {
      name: 'OpenRouter',
      status: 'ok',
      detail: 'not connected (optional) — quail setup openrouter to use hosted models',
    };
  const { checkOpenRouterKey } = await import('../llm/openrouter');
  const r = await checkOpenRouterKey(or.apiKey);
  return r.ok
    ? {
        name: 'OpenRouter',
        status: 'ok',
        detail: `key accepted${r.label ? ` (${r.label})` : ''}${typeof r.remaining === 'number' ? ` · $${r.remaining.toFixed(2)} credit left` : ''}`,
      }
    : { name: 'OpenRouter', status: 'fail', detail: r.error, fix: 'quail setup openrouter (paste a new key)' };
}

/** NVIDIA NIM: once a key is set, check it's accepted (without spending quota; see checkNvidiaKey). */
export async function nvidiaCheck(): Promise<Check> {
  const nv = remoteModel('nvidia/x');
  if (!nv?.apiKey)
    return {
      name: 'NVIDIA NIM',
      status: 'ok',
      detail: 'not connected (optional) — quail setup nvidia to use hosted models',
    };
  const { checkNvidiaKey } = await import('../llm/nvidia');
  const r = await checkNvidiaKey(nv.apiKey);
  return r.ok
    ? { name: 'NVIDIA NIM', status: 'ok', detail: 'key accepted' }
    : { name: 'NVIDIA NIM', status: 'fail', detail: r.error, fix: 'quail setup nvidia (paste a new key)' };
}
