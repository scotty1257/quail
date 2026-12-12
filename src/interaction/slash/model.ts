import { saveModelChoice } from '../../configedit';
import { managedLocal } from '../../llamastart';
import { listModels, makeRoomFor, modelCapabilities } from '../../llm/client';
import { isRemote, KEY_PAGES, listProviders, missingKey, remoteModel } from '../../llm/providers';
import { listLocalModels } from '../../localmodels';
import { fitHint } from '../../memfit';
import { configPath } from '../../paths';
import { tildify } from '../../util/format';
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
  notice(`Model → ${target}${target === heavy ? ' (heavy — first reply loads it, may take a moment)' : ''}`, 'ok');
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
    s.model = arg;
    const r = remoteModel(arg);
    if (r && missingKey(r))
      notice(`Model → ${arg}, but ${r.provider} isn't connected yet — /connect ${r.provider} to add your key`, 'warn');
    else notice(`Model → ${arg}`, 'ok');
  } else {
    try {
      const providers = listProviders().filter((p) => p.ready);
      // quail's llama-server: every model in its folder (asking the router, on this machine, which is loaded).
      const managed = !!managedLocal(s.config, 'local/x');
      const local = managed
        ? await listLocalModels(s.config).catch((e: Error) => {
            notice(e.message, 'warn');
            return [];
          })
        : [];
      // With a hosted provider set up, a stopped Ollama shouldn't block the picker.
      const all = await listModels(s.config.host).catch((e) => (providers.length ? [] : Promise.reject(e)));
      const caps = await Promise.all(all.map((m) => modelCapabilities(s.config.host, m.name)));
      const models = all
        .map((m, i) => ({ ...m, caps: caps[i] }))
        .filter((m) => !m.caps.length || m.caps.includes('completion'));
      const remote = providers.flatMap((p) =>
        [...p.models, ...(s.model.startsWith(`${p.name}/`) && !p.models.includes(s.model) ? [s.model] : [])].map(
          (name) => ({ name, provider: p.name, hint: 'hosted' }),
        ),
      );
      // OpenRouter and NVIDIA: the whole catalog once connected (tool callers first); otherwise a way to connect.
      const catalogItems = async (
        provider: string,
        label: string,
        load: () => Promise<{ id: string; hint: string }[]>,
      ): Promise<{ label: string; value: string; hint: string }[]> => {
        if (!providers.some((p) => p.name === provider)) return [];
        try {
          const items = (await load()).map((m) => ({
            label: `${provider}/${m.id}`,
            value: `${provider}/${m.id}`,
            hint: `${m.hint}${`${provider}/${m.id}` === s.model ? ' · (current)' : ''}`,
          }));
          // Configured models that are in the catalog are listed from it, with its details.
          const listed = new Set(items.map((i) => i.value));
          for (let i = remote.length - 1; i >= 0; i--) if (listed.has(remote[i].name)) remote.splice(i, 1);
          return items;
        } catch (e) {
          notice(`${(e as Error).message} — showing the configured ${label} models only`, 'warn');
          return [];
        }
      };
      const orItems = await catalogItems('openrouter', 'OpenRouter', async () => {
        const { openRouterModels, modelHint, sortForPicker } = await import('../../llm/openrouter');
        return sortForPicker(await openRouterModels()).map((m) => ({ id: m.id, hint: modelHint(m) }));
      });
      const nvItems = await catalogItems('nvidia', 'NVIDIA', async () => {
        const { nvidiaModels, modelHint, sortForPicker } = await import('../../llm/nvidia');
        return sortForPicker(await nvidiaModels()).map((m) => ({ id: m.id, hint: modelHint(m) }));
      });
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
      const others: PickItem[] = [
        ...models.map((m) => ({
          label: m.name,
          value: m.name,
          hint: [
            m.params,
            `${(m.size / 1e9).toFixed(1)} GB`,
            fitHint(m.size),
            m.caps.includes('vision') ? 'vision' : '',
            m.caps.includes('tools') ? '' : 'no tools',
            m.name === s.model ? '(current)' : '',
          ]
            .filter(Boolean)
            .join(' · '),
        })),
        // The installed local models are listed above these, from the folder.
        ...remote
          .filter((m) => !(managed && m.provider === 'local'))
          .map((m) => ({
            label: m.name,
            value: m.name,
            hint: [m.hint, m.name === s.model ? '(current)' : ''].filter(Boolean).join(' · '),
          })),
        ...orItems,
        ...nvItems,
        ...connectItems,
      ];
      const select = (v: string) => {
        if (v.startsWith('__connect:')) return host.open('connect', v.slice('__connect:'.length));
        s.model = v;
        notice(
          `Model → ${v}${isRemote(v) && !managedLocal(s.config, v) ? ' (hosted: your messages go to the provider)' : ''} · /model save keeps it for ${s.mode} mode`,
          'ok',
        );
      };
      if (host.browseModels) return host.browseModels({ local, others, select });
      // A plain list where the front end has no model browser: installed models first, as the browser lists them.
      const installed = local.map((m) => {
        const name = `local/${m.id}`;
        const hint = [
          m.status === 'loaded' ? 'loaded' : '',
          m.vision ? 'vision' : '',
          name === s.model ? '(current)' : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return { label: name, value: name, hint };
      });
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
