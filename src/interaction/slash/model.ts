import { saveModelChoice } from '../../config/edit';
import { makeRoomFor } from '../../llm/client';
import { isRemote, KEY_PAGES, listProviders, missingKey, remoteModel } from '../../llm/providers';
import { startingLevel, thinkOf } from '../../llm/thinklevels';
import { managedLocal } from '../../models/llamastart';
import { configPath } from '../../paths';
import { tildify } from '../../util/format';
import { listModelChoices, PICKER_CATALOGUE_MAX_AGE_MS } from '../modellist';
import { type ModelChoice, modelHint } from '../models';
import { type CommandContext, type PickItem, wantedOn } from './host';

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
  if (target === heavy) await makeRoomFor(s.config.host, heavy); // the big model needs the GPU to itself
  s.model = target;
  host.refresh(); // the status line names the model
  notice(`Model → ${target}${target === heavy ? ' (heavy — first reply loads it, may take a moment)' : ''}`, 'ok');
}

/**
 * Moves the session to a model, by name (`/model <id>`, which a page's picker sends) or from the list, and says so
 * the same way for both. The status line is told, so every client's model button follows. A provider with no key
 * is the first thing to say, since nothing works until it is connected; otherwise a hosted model says where the
 * owner's messages now go, which matters most when a click moved a local conversation to a provider.
 */
function switchModel(host: CommandContext['host'], model: string): void {
  const s = host.session();
  s.model = model;
  s.think = thinkOf(startingLevel(s.config, model, s.mode)); // each model remembers its own level
  host.refresh();
  const r = remoteModel(model);
  if (r && missingKey(r)) {
    host.notice(
      `Model → ${model}, but ${r.provider} isn't connected yet — /connect ${r.provider} to add your key`,
      'warn',
    );
    return;
  }
  const hosted = isRemote(model) && !managedLocal(s.config, model);
  host.notice(
    `Model → ${model}${hosted ? ' (hosted: your messages go to the provider)' : ''} · /model save keeps it for ${s.mode} mode`,
    'ok',
  );
}

export async function cmdModel(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const notice = host.notice;
  if (arg === 'save') {
    // The heavy model is a one-off: saving it would make it the mode's default for every later session.
    if (s.model === s.config.models.heavy && s.config.models.heavy !== s.config.models[s.mode])
      return notice("You're on the heavy model; /heavy to switch back, then /model save", 'warn');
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
    switchModel(host, arg);
  } else {
    try {
      // The same list every surface shows (../modellist.ts), each row's hint saying lab, local or remote, and price.
      const { models, local, warnings } = await listModelChoices(s.config, {
        current: s.model,
        catalogueMaxAgeMs: PICKER_CATALOGUE_MAX_AGE_MS,
      });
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
        if (v.startsWith('__connect:')) return host.open('connect', v.slice('__connect:'.length));
        switchModel(host, v);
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
