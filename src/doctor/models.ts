import {
  CONFIG_FILE,
  changeModelAdvice,
  inShell,
  SERVER_CONFIG_FILE,
  setKeyAdvice,
  signInAddressAdvice,
} from '../advice';
import { thinkToggleMarked } from '../agent/think';
import type { Config } from '../config';
import { allCalibrations } from '../llm/calibration';
import { listModels } from '../llm/client';
import { missingKey, remoteModel } from '../llm/providers';
import { managedLocal } from '../models/llamastart';
import { gb } from '../util/bytes';
import { countOf } from '../util/count';
import { holdsSignIn, shownAddress, withShownAddresses } from '../util/http';
import { type Surface, surface } from '../util/surface';
import { within } from '../util/within';
import type { Check } from './check';

/**
 * The model server and the models each role uses: whether Ollama answers, whether each Ollama model is pulled, and whether each hosted model's provider has a key. Ollama is only checked when a role uses it, and
 * quail's own llama-server is checked in ./local.ts.
 */
export async function modelChecks(config: Config, at = surface()): Promise<Check[]> {
  const out: Check[] = [];
  const add = (c: Check) => out.push(c);
  const ollama = Object.entries(config.models).filter(([, m]) => m && !remoteModel(m));
  if (ollama.length) await ollamaChecks(config, ollama, add, at);
  for (const [role, m] of Object.entries(config.models)) {
    const r = m && !managedLocal(config, m) ? remoteModel(m) : undefined;
    if (!r) continue;
    const name = `Provider ${r.provider}`;
    const uses = `${role}: ${m}`;
    if (holdsSignIn(r.baseUrl))
      add({ name, status: 'fail', detail: `unusable address (${uses})`, fix: signInAddressAdvice(r, at) });
    else if (missingKey(r))
      add({
        name,
        status: 'fail',
        detail: `no API key (${uses})`,
        fix: at === 'terminal' ? r.keyHint : setKeyAdvice(r.provider, config.providers[r.provider], at),
      });
    else add({ name, status: 'ok', detail: uses });
  }
  return out;
}

/** Whether Ollama answers, and whether each role's Ollama model (`ollama`: role → model pairs) is pulled. */
async function ollamaChecks(config: Config, ollama: [string, string][], add: (c: Check) => void, at: Surface) {
  let installed: Set<string> | undefined;
  const sizes = new Map<string, number>();
  const started = Date.now();
  try {
    const models = await within(5000, listModels(config.host));
    if (!models) throw new Error('no answer in 5 s');
    installed = new Set(models.flatMap((m) => [m.name, m.name.replace(/:latest$/, '')]));
    for (const m of models) {
      sizes.set(m.name, m.size);
      sizes.set(m.name.replace(/:latest$/, ''), m.size);
    }
    let version = '';
    try {
      const r = await fetch(`${config.host.replace(/\/$/, '')}/api/version`, { signal: AbortSignal.timeout(3000) });
      version = ((await r.json()) as { version?: string }).version ?? '';
    } catch {}
    add({
      name: 'Ollama',
      status: 'ok',
      detail: `${shownAddress(config.host)}${version ? ` · v${version}` : ''} · ${countOf(models.length, 'model')} · ${Date.now() - started} ms`,
    });
  } catch (e) {
    add({
      name: 'Ollama',
      status: 'fail',
      detail: `${shownAddress(config.host)}: ${withShownAddresses((e as Error).message.split('\n')[0])}`,
      // Such an address is never asked, and the detail says what to do about it.
      fix: holdsSignIn(config.host)
        ? undefined
        : {
            terminal: 'Start it with `ollama serve` (or open the Ollama app), or set host in the config',
            app: `Open the Ollama app, or set host in ${CONFIG_FILE}`,
            web: `Set host in ${SERVER_CONFIG_FILE} and restart Quail, or choose another model in Settings ▸ Models`,
          }[at],
    });
  }
  if (installed) {
    const byModel = new Map<string, string[]>();
    for (const [role, m] of ollama) byModel.set(m, [...(byModel.get(m) ?? []), role]);
    for (const [m, roles] of byModel) {
      const ok = installed.has(m) || installed.has(`${m}:latest`) || installed.has(m.replace(/:latest$/, ''));
      const size = sizes.get(m) ?? sizes.get(`${m}:latest`);
      add(
        ok
          ? { name: `Model ${m}`, status: 'ok', detail: `${roles.join(', ')}${size ? ` · ${gb(size)}` : ''}` }
          : {
              name: `Model ${m}`,
              status: roles.some((r) => r !== 'embed' && r !== 'heavy') ? 'fail' : 'warn',
              detail: `not installed (used for ${roles.join(', ')})`,
              fix:
                at === 'terminal'
                  ? `\`ollama pull ${m}\`, or set models.${roles[0]} in the config`
                  : `Run ${inShell(`ollama pull ${m}`, at)}, or ${changeModelAdvice(roles[0], at)}`,
            },
      );
    }
  }
}

/**
 * The models quail has learned to keep on fixed thinking (their template re-reads the prompt when the think flag
 * flips), so a user wondering why the router never turns reasoning off for one can see why. Nothing when none are.
 */
export function thinkingCheck(now = new Date()): Check | undefined {
  const fixed = Object.entries(allCalibrations())
    .filter(([, c]) => thinkToggleMarked(c.thinkToggle, now))
    .map(([m]) => m);
  if (!fixed.length) return undefined;
  const why = fixed.length === 1 ? 'its template re-reads' : 'their templates re-read';
  return {
    name: 'Thinking',
    status: 'ok',
    detail: `kept fixed for ${fixed.join(', ')} (${why} the prompt when thinking switches)`,
  };
}
