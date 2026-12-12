import chalk from 'chalk';
import type { Config } from '../config';
import { managedLocal } from '../llamastart';
import { listModels } from '../llm/client';
import { listProviders, remoteModel } from '../llm/providers';
import { listLocalModels } from '../localmodels';
import { fitHint, modelFit } from '../memfit';
import { configPath } from '../paths';
import { theme } from '../style';
import type { CliArgs } from './args';
import { fail } from './fail';

/** `quail models`: local models with quail's defaults; `quail models openrouter|nvidia [words]`: a hosted catalog. */
export function modelsCommand(config: Config, { rest, values }: CliArgs) {
  if (rest[0] === 'openrouter' || rest[0] === 'nvidia')
    return catalogModelsCommand(config, rest[0], rest.slice(1).join(' '), !!values.refresh);
  return localModelsCommand(config);
}

/** `quail models openrouter|nvidia [search]`: a hosted catalog (tool callers first), with context and price. */
async function catalogModelsCommand(
  config: Config,
  provider: 'openrouter' | 'nvidia',
  search: string,
  refresh: boolean,
) {
  const label = provider === 'nvidia' ? 'NVIDIA NIM' : 'OpenRouter';
  const all: { id: string; name: string; tools: boolean | undefined; hint: string }[] = await (provider === 'nvidia'
    ? import('../llm/nvidia').then(async ({ nvidiaModels, modelHint, sortForPicker }) =>
        sortForPicker(await nvidiaModels({ refresh })).map((m) => ({ ...m, name: m.id, hint: modelHint(m) })),
      )
    : import('../llm/openrouter').then(async ({ openRouterModels, modelHint, sortForPicker }) =>
        sortForPicker(await openRouterModels({ refresh })).map((m) => ({ ...m, hint: modelHint(m) })),
      )
  ).catch((e: Error) => fail(e.message));
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = all.filter((m) => words.every((w) => `${m.id} ${m.name}`.toLowerCase().includes(w)));
  const r = remoteModel(`${provider}/x`);
  const roles = new Map<string, string[]>();
  for (const [role, name] of Object.entries(config.models)) roles.set(name, [...(roles.get(name) ?? []), role]);
  const tools = all.filter((m) => m.tools).length;
  console.log(
    `\n  ${chalk.hex(theme.cream).bold(label)}  ${r?.apiKey ? chalk.hex(theme.ok)('✓ connected') : chalk.hex(theme.warn)(`not connected — quail setup ${provider}`)}  ${chalk.hex(theme.faint)(`${hits.length} of ${all.length} models${search ? ` matching “${search}”` : ''} · ${tools} known to call tools (needed for code mode)`)}\n`,
  );
  const w = Math.min(60, Math.max(20, ...hits.slice(0, 200).map((m) => m.id.length + provider.length + 1)));
  for (const m of hits.slice(0, 200)) {
    const name = `${provider}/${m.id}`;
    const role = roles.get(name);
    console.log(
      `  ${chalk.hex(role ? theme.accent : theme.text)(name.padEnd(w))}  ${chalk.hex(theme.faint)(m.hint)}${role ? '  ' + chalk.hex(theme.accent2)(role.join(', ')) : ''}`,
    );
  }
  if (hits.length > 200)
    console.log(
      chalk.hex(theme.faint)(`\n  … ${hits.length - 200} more — narrow it: quail models ${provider} <words>`),
    );
  console.log(
    chalk.hex(theme.faint)(
      `\n  Use one: /model in quail (type to filter), -m ${provider}/<id>, or [models] code = "${provider}/<id>" in the config.\n`,
    ),
  );
}

/**
 * `quail models`: installed Ollama models (size, quantisation, fit), the providers (quail's own llama-server first),
 * and which role uses which. Ollama not answering only stops it when a role uses an Ollama model.
 */
async function localModelsCommand(config: Config) {
  const roles = new Map<string, string[]>();
  for (const [role, name] of Object.entries(config.models)) roles.set(name, [...(roles.get(name) ?? []), role]);
  const usesOllama = [...roles.keys()].some((n) => n && !remoteModel(n));
  let models: Awaited<ReturnType<typeof listModels>> = [];
  try {
    models = await listModels(config.host);
  } catch (e) {
    if (usesOllama) fail((e as Error).message);
  }
  const w = Math.max(...models.map((m) => m.name.length), 10);
  console.log();
  for (const m of models.sort((a, b) => a.name.localeCompare(b.name))) {
    const r = roles.get(m.name);
    console.log(
      `  ${chalk.hex(r ? theme.accent : theme.text)(m.name.padEnd(w))}  ${chalk.hex(theme.muted)(`${(m.size / 1e9).toFixed(1).padStart(5)} GB`)}  ${chalk.hex(
        theme.faint,
      )(
        [m.params, m.quant].filter(Boolean).join(' · ').padEnd(16),
      )}${r ? chalk.hex(theme.accent2)(r.join(', ')) : ''}${fitHint(m.size) ? chalk.hex(modelFit(m.size) === 'too-big' ? theme.warn : theme.faint)(`  ${fitHint(m.size)}`) : ''}`,
    );
  }
  // A single-model server on the port is reported, and its folder isn't listed: it wouldn't serve those models.
  const local = managedLocal(config, 'local/x')
    ? await listLocalModels(config).catch((e: Error) => {
        console.log(chalk.hex(theme.warn)(`  ▲ ${e.message}`));
        return [];
      })
    : [];
  for (const p of listProviders()) {
    const status = p.ready ? chalk.hex(theme.ok)('✓ ready') : chalk.hex(theme.faint)(`no key — ${p.keyHint}`);
    const server =
      p.name === 'local' && managedLocal(config, 'local/x')
        ? chalk.hex(theme.faint)(`  llama-server on port ${config.local.port} · ${config.local.models}`)
        : '';
    console.log(`\n  ${chalk.hex(theme.cream).bold(p.name)}  ${status}${server}`);
    // quail's llama-server offers every model in its folder; other providers their picker list.
    const offered = p.name === 'local' && local.length ? local.map((m) => `local/${m.id}`) : p.models;
    const used = [...roles.keys()].filter((n) => n.startsWith(`${p.name}/`) && !offered.includes(n));
    for (const m of [...offered, ...used]) {
      const r = roles.get(m);
      console.log(
        `    ${chalk.hex(r ? theme.accent : p.ready ? theme.text : theme.faint)(m)}${r ? '  ' + chalk.hex(theme.accent2)(r.join(', ')) : ''}`,
      );
    }
  }
  const missing = [...roles.keys()].filter((n) => n && !remoteModel(n) && !models.some((m) => m.name === n));
  if (missing.length) console.log(chalk.hex(theme.warn)(`\n  ▲ configured but not installed: ${missing.join(', ')}`));
  console.log(chalk.hex(theme.faint)(`\n  change defaults in ${configPath()}\n`));
}
