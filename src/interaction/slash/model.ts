import { routeModel } from '../../config';
import { saveModelChoice } from '../../config/edit';
import { makeRoomFor } from '../../llm/client';
import { isOllamaCloud, KEY_PAGES, listProviders, missingKey, remoteModel } from '../../llm/providers';
import { startingLevel, thinkOf } from '../../llm/thinklevels';
import { configPath } from '../../paths';
import { tildify } from '../../util/format';
import { isLocalHost } from '../../util/http';
import { nameInOneLine } from '../../util/text';
import { within } from '../../util/within';
import { listModelChoices, type OfferedModels, offeredModels, PICKER_CATALOGUE_MAX_AGE_MS } from '../modellist';
import { type ModelChoice, modelHint } from '../models';
import { type CommandContext, type PickItem, stillIdle, wantedOn } from './host';

export async function cmdHeavy(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  const heavy = s.config.models.heavy;
  const onHeavy = s.model === heavy;
  const on = wantedOn(arg, onHeavy);
  if (on === undefined) return notice('Usage: /heavy [on|off]', 'warn');
  if (on === onHeavy) return notice(`Heavy model is already ${onHeavy ? 'on' : 'off'}`, 'info');
  const target = on ? heavy : s.config.models[s.mode];
  if (target === s.model)
    return notice(
      `${heavy} is both the heavy model and ${s.mode} mode’s own, so there is nothing to switch to. /model picks another.`,
      'info',
    );
  if (target === heavy) await makeRoomFor(s.config.host, heavy); // the big model needs the GPU to itself
  if (!stillIdle(ctx)) return;
  s.model = target;
  host.refresh(); // the status line names the model
  sayMoved(host, target, { here: target === heavy ? ' (heavy — first reply loads it, may take a moment)' : '' });
}

/**
 * Moves the session to a model, by name (`/model <id>`, which a page's picker sends) or from the list, and says so
 * the same way for both. The status line is told, so every client's model button follows. Refused when a turn started
 * while the list was open or being read: the turn's next step would go to the other model.
 */
function switchModel(ctx: CommandContext, model: string): void {
  if (!stillIdle(ctx)) return;
  const { host } = ctx;
  const s = host.session();
  s.model = model;
  s.think = thinkOf(startingLevel(s.config, model, s.mode)); // each model remembers its own level
  host.refresh();
  sayMoved(host, model, { more: ` · /model save keeps it for ${s.mode} mode` });
}

/**
 * Says which model answers from now on, for /model and /heavy. A provider with no key is the first thing to say, since
 * nothing works until it is connected. Otherwise a hosted model says where the owner's messages now go, which matters
 * most when a click moved a local conversation to a provider; `here` is what to say of one on this machine. It goes by
 * the model a profile routes the name to, since that is the one that gets them.
 */
function sayMoved(host: CommandContext['host'], model: string, { here = '', more = '' }): void {
  const { config, egress } = host.session();
  egress.fromElsewhere = false; // the owner chose who gets the conversation, with what another window read in it
  const routed = routeModel(config, model);
  const r = remoteModel(routed);
  const name = nameInOneLine(model);
  if (r && missingKey(r)) {
    const provider = nameInOneLine(r.provider);
    host.notice(`Model → ${name}, but ${provider} isn't connected yet — /connect ${provider} to add your key`, 'warn');
    return;
  }
  let to: string | undefined;
  if (isOllamaCloud(routed)) to = "Ollama's cloud";
  else if (!isLocalHost(r?.baseUrl ?? config.host)) to = r ? 'the provider' : `Ollama at ${nameInOneLine(config.host)}`;
  host.notice(`Model → ${name}${to ? ` (hosted: your messages go to ${to})` : here}${more}`, 'ok');
}

/** How long a typed name waits for the model list before it goes through unchecked, as the engine's open check does. */
export const MODEL_NAME_CHECK_MS = 5000;

/**
 * The ids a typed name may stand for: itself, the name a profile routes it to, an untagged Ollama name with its
 * `:latest` tag (`qwen3` for `qwen3:latest`), and a hosted name without a variant suffix (`openrouter/x/y:online`,
 * `:nitro`, `:floor`, `:free` are routing options on a listed model).
 */
function candidateIds(config: Parameters<typeof routeModel>[0], name: string): string[] {
  const routed = routeModel(config, name);
  const ids = [name, routed];
  for (const id of [name, routed]) {
    if (!id.includes(':')) ids.push(`${id}:latest`);
    else ids.push(id.replace(/:[^:/]+$/, ''));
  }
  return [...new Set(ids)];
}

/** How many model names a refusal lists before it points to `/model` for the rest. */
const NAMES_IN_REFUSAL = 12;

/**
 * Why `/model <name>` cannot move to a typed name, or undefined when it can. A name is fine when it is one the
 * session already uses (the current model, a mode's default, the heavy model) or one the engine offers: an installed
 * or Ollama model, a configured one or a catalogue entry. The refusal lists what exists. When a hosted catalogue could
 * not be read the name may still be real, so it goes through, and `unchecked` says so for a warning.
 */
async function refusalFor(
  host: CommandContext['host'],
  s: ReturnType<CommandContext['host']['session']>,
  name: string,
): Promise<{ refusal?: string; unchecked?: boolean }> {
  const known = [s.model, s.config.models.heavy, ...Object.values(s.config.models)];
  if (known.some((m) => m === name || routeModel(s.config, m) === name)) return {};
  // A hosted model with no key can't be listed: the switch says to connect it first.
  const r = remoteModel(name);
  if (r && missingKey(r)) return {};
  const candidates = candidateIds(s.config, name);
  let offered: OfferedModels | undefined;
  try {
    offered = await within(
      MODEL_NAME_CHECK_MS,
      host.offeredModels?.(candidates) ?? offeredModels(s.config, candidates),
    );
  } catch {
    return { unchecked: true };
  }
  // A slow list is no reason to refuse: the name goes through with a warning.
  if (!offered) return { unchecked: true };
  if (candidates.some((id) => offered.ids.includes(id))) return {};
  if (offered.incomplete) return { unchecked: true };
  const names = offered.ids.slice(0, NAMES_IN_REFUSAL);
  const more = offered.ids.length > names.length ? `, … (/model lists them all)` : '';
  const list = names.length ? `Available: ${names.join(', ')}${more}` : 'No models are installed or configured';
  return { refusal: `No model called "${name}" — the model stays ${s.model}. ${list}` };
}

export async function cmdModel(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  if (arg === 'save') {
    // The heavy model is a one-off: saving it would make it the mode's default for every later session.
    if (s.model === s.config.models.heavy && s.config.models.heavy !== s.config.models[s.mode])
      return notice("You're on the heavy model; /heavy to switch back, then /model save", 'warn');
    if (host.maySave?.(`models.${s.mode}`, s.model) === false) return;
    // Make the current model this mode's default, editing only that line of config.toml.
    try {
      saveModelChoice(configPath(), s.mode, s.model);
      s.config.models[s.mode] = s.model;
      notice(`Saved: ${s.mode} mode now starts with ${s.model} (${tildify(configPath())}, [models] ${s.mode})`, 'ok');
    } catch (e) {
      notice(`Couldn't save to ${tildify(configPath())}: ${(e as Error).message}`, 'error');
    }
    return;
  }
  if (arg) {
    const { refusal, unchecked } = await refusalFor(host, s, arg);
    if (refusal) return notice(refusal, 'warn');
    if (unchecked) notice(`Couldn't check that "${arg}" exists: a model list could not be read`, 'warn');
    switchModel(ctx, arg);
  } else {
    try {
      // The same list every surface shows (../modellist.ts), each row's hint saying lab, local or remote, and price.
      const { models, local, warnings } = await listModelChoices(s.config, {
        current: s.model,
        catalogueMaxAgeMs: PICKER_CATALOGUE_MAX_AGE_MS,
      });
      if (!stillIdle(ctx)) return;
      for (const warning of warnings) notice(warning, 'warn');
      const row = (m: ModelChoice): PickItem => ({ label: m.label, value: m.id, hint: modelHint(m, s.model) });
      const inFolder = new Set(local.map((m) => `local/${m.id}`));
      const connectItems = listProviders()
        .filter((p) => !p.ready && KEY_PAGES[p.name])
        .map((p) => ({
          label: `Connect ${p.name}…`,
          value: `__connect:${p.name}`,
          hint:
            p.name === 'nvidia'
              ? 'hosted NIM models, free quota — paste an API key'
              : 'hosted models — paste an API key',
        }));
      const others: PickItem[] = [...models.filter((m) => !inFolder.has(m.id)).map(row), ...connectItems];
      const select = (v: string) => {
        if (!v.startsWith('__connect:')) return switchModel(ctx, v);
        if (stillIdle(ctx)) host.open('connect', v.slice('__connect:'.length));
      };
      if (host.browseModels) return host.browseModels({ local, others, select });
      // A plain list where the front end has no model browser: installed models first, as the browser lists them.
      const installed = models.filter((m) => inFolder.has(m.id)).map(row);
      const chosen = await host.pick({ title: 'Model', items: [...installed, ...others] });
      if (chosen !== undefined) select(chosen);
    } catch (e) {
      notice((e as Error).message, 'error');
    }
  }
}

export function cmdConnect(ctx: CommandContext) {
  const { host, arg } = ctx;
  const notice = host.notice;
  const provider = arg || 'openrouter';
  if (!listProviders().some((p) => p.name === provider))
    return notice(
      `No provider "${provider}" — known: ${listProviders()
        .map((p) => p.name)
        .join(', ')}`,
      'warn',
    );
  if (host.busy()) return notice('/connect has to wait until quail is done', 'warn');
  host.open('connect', provider);
}
