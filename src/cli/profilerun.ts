import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import chalk from 'chalk';
import { diffLines } from 'diff';
import { type Config, numCtx as configuredCtx, ensureConfigFile } from '../config';
import { ollamaClient } from '../llm/ollama';
import {
  type Check,
  checkProfile,
  failed,
  hash12,
  type LlamaServerProfile,
  listProfiles,
  loadProfile,
  modelfileParameters,
  type OllamaEnv,
  type OllamaProfile,
  ollamaServerProcess,
  ollamaVersion,
  PROFILE_TIMEOUTS,
  pinnedTag,
  profilePath,
  saveProfile,
} from '../models/profile';
import { configPath } from '../paths';
import { writePrivateFile } from '../privatefs';
import { theme } from '../style';
import { shownAddress } from '../util/http';
import { wholeNumber } from '../util/number';

const PROFILE_HELP = `quail profile — pin a model's build, template and server settings, and refuse to run when they drift

  quail profile                         list profiles (★ = active)
  quail profile pin [model]             pin an Ollama model: a tag with the template, num_ctx and draft settings
      --ctx N  --id name  --kv q8_0|f16|q4_0  --parallel N  --keep-alive 2h  --reasoning preserve|drop  --no-draft
  quail profile llama <id> --url http://127.0.0.1:8080 [-m name]
                                        profile a running llama-server (n_ctx, template, build)
  quail profile check [id]              compare the running server with the profile (loads the model)
  quail profile use <id|none>           make it the active profile (config: profile = "<id>")
  quail profile diff [id]               the pinned template vs. the base model's current one
  quail profile serve <id>              start llama-server with the profile's flags

  With an active profile quail never sends num_ctx (it lives in the pinned Modelfile) and won't start when the
  server doesn't match. Emergency override: QUAIL_PROFILE_CHECK=0.`;

export interface ProfileArgs {
  model?: string;
  ctx?: string;
  id?: string;
  kv?: string;
  parallel?: string;
  keepAlive?: string;
  reasoning?: string;
  noDraft?: boolean;
  url?: string;
}

const hex = (h: string) => chalk.hex(h);
const dim = (s: string) => hex(theme.faint)(s);

function fail(msg: string): never {
  console.error(hex(theme.err)(`quail profile: ${msg}`));
  process.exit(1);
}

function formatChecks(checks: Check[]): string {
  const icon = (c: Check) =>
    c.ok === true
      ? hex(theme.ok)('✔')
      : c.ok === false
        ? hex(theme.err)('✗')
        : c.ok === 'warn'
          ? hex(theme.warn)('▲')
          : dim('–');
  const w = Math.max(...checks.map((c) => c.name.length));
  return checks
    .map((c) => {
      const detail =
        c.ok === true
          ? dim(c.actual ?? c.expected ?? '')
          : `${c.actual !== undefined ? `${c.actual}` : ''}${c.expected !== undefined ? dim(` (want ${c.expected})`) : ''}`;
      return `  ${icon(c)} ${c.name.padEnd(w)}  ${detail}${c.fix && c.ok !== true ? `\n    ${' '.repeat(w)}${hex(theme.accent)('→')} ${c.fix}` : ''}`;
    })
    .join('\n');
}

/** Run at startup when a profile is active: refuse to start against a server that doesn't match it. */
export async function enforceProfile(config: Config): Promise<void> {
  if (!config.profile || process.env.QUAIL_PROFILE_CHECK === '0') return;
  const p = loadProfile(config.profile);
  if (!p) return; // loadConfig already reported it
  const checks = await checkProfile(p, config.host);
  const bad = failed(checks);
  if (!bad.length) return;
  console.error(hex(theme.err).bold(`\n  The server doesn't match profile "${p.id}":\n`));
  console.error(formatChecks(checks));
  console.error(
    dim(
      `\n  quail won't run against a mismatched server: a different context or template silently throws away the KV cache.`,
    ),
  );
  console.error(
    dim(
      `  Fix it, re-pin (quail profile pin), switch profiles (quail profile use none), or override once with QUAIL_PROFILE_CHECK=0.\n`,
    ),
  );
  process.exit(1);
}

function setActive(id: string | undefined) {
  ensureConfigFile();
  let text = readFileSync(configPath(), 'utf8');
  const line = id ? `profile = "${id}"` : '';
  if (/^profile\s*=.*$/m.test(text)) text = text.replace(/^profile\s*=.*\n?/m, line ? `${line}\n` : '');
  else if (line) {
    // Top-level keys must come before the first [table].
    const at = text.search(/^\[/m);
    text = at < 0 ? `${text.trimEnd()}\n${line}\n` : `${text.slice(0, at)}${line}\n\n${text.slice(at)}`;
  }
  // config.toml can hold keys: rewrite it the private way (0600, and atomic where privatefs makes it so).
  writePrivateFile(configPath(), text);
}

function toParamValue(v: string): string | number {
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
}

const KV_TYPES = ['q8_0', 'f16', 'q4_0'];

/** `--reasoning`, or undefined when it isn't given; anything but the two policies stops quail. */
function reasoningOf(a: ProfileArgs): 'preserve' | 'drop' | undefined {
  if (a.reasoning !== undefined && a.reasoning !== 'preserve' && a.reasoning !== 'drop')
    fail('--reasoning is preserve or drop');
  return a.reasoning;
}

/** Stops quail on a setting it can't pin, before Ollama creates a tag with it; the context size to pin. */
function pinnedCtx(config: Config, a: ProfileArgs, base: string): number {
  if (a.kv !== undefined && !KV_TYPES.includes(a.kv)) fail(`--kv is ${KV_TYPES.join(', ')} (got ${a.kv})`);
  if (a.parallel !== undefined && wholeNumber(a.parallel, 1) === undefined)
    fail(`--parallel must be a whole number from 1 up (got ${a.parallel})`);
  // Ollama's durations: 2h, 1h30m, a number of seconds, or a negative number for ever.
  if (a.keepAlive !== undefined && !/^(-?\d+|(\d+(ms|s|m|h))+)$/.test(a.keepAlive))
    fail(`--keep-alive is a duration such as 2h or 30m, or -1 for ever (got ${a.keepAlive})`);
  const numCtx = a.ctx === undefined ? configuredCtx(config, base) : wholeNumber(a.ctx, 512);
  if (numCtx === undefined) fail(`--ctx must be a whole number of tokens, 512 or more (got ${a.ctx})`);
  return numCtx;
}

async function pin(config: Config, a: ProfileArgs, base: string) {
  const numCtx = pinnedCtx(config, a, base);
  const reasoning = reasoningOf(a);
  const host = config.host;
  const version = await ollamaVersion(host);
  if (!version) fail(`can't reach Ollama at ${shownAddress(host)}`);
  const api = ollamaClient(host);
  let show: { template?: string; template_source?: string; modelfile?: string };
  try {
    show = (await api.show({ model: base })) as typeof show;
  } catch (e) {
    fail(`${base}: ${(e as Error).message}`);
  }
  const params = modelfileParameters(show.modelfile ?? '');
  delete params.num_ctx;
  const draft: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!/^draft/.test(k)) continue;
    if (a.noDraft) delete params[k];
    else draft[k] = v[0];
  }
  const parameters: Record<string, unknown> = { num_ctx: numCtx };
  for (const [k, v] of Object.entries(params)) parameters[k] = v.length > 1 || k === 'stop' ? v : toParamValue(v[0]);
  const templateSource =
    show.template_source === 'gguf_chat_template' || /^\s*\{\{\s*\.Prompt\s*\}\}\s*$/.test(show.template ?? '')
      ? 'gguf'
      : 'modelfile';
  const tag = pinnedTag(base, numCtx);
  console.log(
    dim(
      `  pinning ${base} → ${tag} (num_ctx ${numCtx}, template from ${templateSource === 'gguf' ? 'the GGUF' : 'its Modelfile'})`,
    ),
  );
  try {
    await api.create({
      model: tag,
      from: base,
      parameters,
      ...(templateSource === 'modelfile' && show.template ? { template: show.template } : {}),
    });
  } catch (e) {
    fail(`ollama create failed: ${(e as Error).message}`);
  }
  const pinnedShow = (await api.show({ model: tag })) as { template?: string };
  const digest = (await api.list()).models.find((m) => m.name === tag || m.name === `${tag}:latest`)?.digest ?? '';
  const proc = ollamaServerProcess();
  const env: OllamaEnv = {
    OLLAMA_FLASH_ATTENTION: proc?.env.OLLAMA_FLASH_ATTENTION,
    OLLAMA_KV_CACHE_TYPE: a.kv ?? proc?.env.OLLAMA_KV_CACHE_TYPE,
    OLLAMA_NUM_PARALLEL: a.parallel ?? proc?.env.OLLAMA_NUM_PARALLEL,
  };
  if (a.kv && a.kv !== 'f16') env.OLLAMA_FLASH_ATTENTION = '1'; // a quantized KV cache needs flash attention
  for (const k of Object.keys(env) as (keyof OllamaEnv)[]) if (env[k] === undefined) delete env[k];
  const id = a.id ?? tag.replace(/^quail\//, '').replace(/[:]/g, '-');
  const profile: OllamaProfile = {
    id,
    backend: 'ollama',
    model: tag,
    base,
    digest,
    templateHash: pinnedShow.template ? hash12(pinnedShow.template) : '',
    templateSource,
    numCtx,
    keepAlive: a.keepAlive ?? '-1',
    ...(Object.keys(draft).length ? { draft } : {}),
    env,
    ollamaVersion: version,
    ...(reasoning ? { reasoning } : {}),
    createdAt: new Date().toISOString(),
  };
  const file = saveProfile(profile);
  writeFileSync(
    file.replace(/\.json$/, '.Modelfile'),
    modelfileText(base, parameters, templateSource === 'modelfile' ? show.template : undefined),
  );
  console.log(`  ${hex(theme.ok)('✔')} profile ${hex(theme.accent).bold(id)} → ${dim(file)}`);
  for (const [k, v] of Object.entries(env))
    if (proc?.env[k] !== v)
      console.log(
        `  ${hex(theme.warn)('▲')} the server needs ${k}=${v} (not set now) — ${process.platform === 'darwin' ? `launchctl setenv ${k} ${v} and restart Ollama` : 'set it for the Ollama service'}`,
      );
  console.log(dim(`  activate it: quail profile use ${id}`));
}

function modelfileText(base: string, parameters: Record<string, unknown>, template?: string) {
  const lines = [`# Pinned by quail ${new Date().toISOString().slice(0, 10)}`, `FROM ${base}`];
  if (template) lines.push(`TEMPLATE """${template}"""`);
  for (const [k, v] of Object.entries(parameters))
    for (const x of Array.isArray(v) ? v : [v])
      lines.push(`PARAMETER ${k} ${typeof x === 'string' && /\s/.test(x) ? JSON.stringify(x) : x}`);
  return lines.join('\n') + '\n';
}

async function llamaProfile(a: ProfileArgs, id?: string) {
  if (!id) fail('usage: quail profile llama <id> --url http://127.0.0.1:8080 [-m model]');
  const reasoning = reasoningOf(a);
  const url = (a.url ?? 'http://127.0.0.1:8080').replace(/\/+$/, '').replace(/\/v1$/, '');
  let props: {
    default_generation_settings?: { n_ctx?: number };
    n_ctx?: number;
    chat_template?: string;
    build_info?: string;
    model_path?: string;
  };
  try {
    const res = await fetch(`${url}/props`, { signal: AbortSignal.timeout(PROFILE_TIMEOUTS.request) });
    props = (await res.json()) as typeof props;
  } catch (e) {
    const why = (e as Error).name === 'TimeoutError' ? ' (timed out: is it still loading the model?)' : '';
    fail(`can't reach llama-server at ${shownAddress(url)}${why}. Start it first, or use quail profile serve.`);
  }
  const nCtx = props.default_generation_settings?.n_ctx ?? props.n_ctx ?? 0;
  const model =
    a.model ??
    (props.model_path
      ?.split('/')
      .pop()
      ?.replace(/\.gguf$/, '') ||
      'default');
  const existing = loadProfile(id);
  const profile: LlamaServerProfile = {
    id,
    backend: 'llama-server',
    provider: 'llama',
    url: `${url}/v1`,
    model,
    ...(existing?.backend === 'llama-server' && existing.base ? { base: existing.base } : {}),
    build: props.build_info,
    nCtx,
    templateHash: props.chat_template ? hash12(props.chat_template) : undefined,
    args: existing?.backend === 'llama-server' ? existing.args : ['-c', String(nCtx), '--jinja'],
    ...(reasoning ? { reasoning } : {}),
    createdAt: new Date().toISOString(),
  };
  console.log(
    `  ${hex(theme.ok)('✔')} profile ${hex(theme.accent).bold(id)} (llama-server ${props.build_info ?? ''}, n_ctx ${nCtx}) → ${dim(saveProfile(profile))}`,
  );
  console.log(
    dim(`  use it as model "llama/${model}", or set "base" in the profile to route a configured model to it`),
  );
}

export async function profileCommand(config: Config, positionals: string[], a: ProfileArgs) {
  const sub = positionals[0];
  switch (sub) {
    case undefined:
    case 'list': {
      const ps = listProfiles();
      if (!ps.length) return console.log(dim(`  no profiles yet — quail profile pin ${config.models.code}`));
      for (const p of ps) {
        const active = p.id === config.profile;
        const what =
          p.backend === 'ollama'
            ? `${p.model} ← ${p.base} · ctx ${p.numCtx} · KV ${p.env.OLLAMA_KV_CACHE_TYPE ?? 'f16'} · Ollama ${p.ollamaVersion}`
            : `${p.provider}/${p.model} · ${shownAddress(p.url)} · ctx ${p.nCtx}`;
        console.log(`  ${active ? hex(theme.accent)('★') : ' '} ${chalk.bold(p.id)}  ${dim(what)}`);
      }
      return;
    }
    case 'help':
      return console.log(PROFILE_HELP);
    case 'pin':
      // With a profile active, the configured model is already the pinned tag: pin its base again.
      return pin(
        config,
        a,
        positionals[1] ??
          a.model ??
          Object.entries(config.aliases ?? {}).find(([, v]) => v === config.models.code)?.[0] ??
          config.models.code,
      );
    case 'llama':
      return llamaProfile(a, positionals[1]);
    case 'use': {
      const id = positionals[1];
      if (!id) fail('usage: quail profile use <id|none>');
      if (id === 'none') {
        setActive(undefined);
        return console.log(`  ${hex(theme.ok)('✔')} no active profile`);
      }
      if (!loadProfile(id)) fail(`no profile "${id}" (${profilePath(id)})`);
      setActive(id);
      return console.log(`  ${hex(theme.ok)('✔')} active profile: ${chalk.bold(id)} ${dim(`(${configPath()})`)}`);
    }
    case 'show': {
      const p = loadProfile(positionals[1] ?? config.profile);
      if (!p) fail('no such profile');
      return console.log(JSON.stringify(p, null, 2));
    }
    case 'check': {
      const id = positionals[1] ?? config.profile;
      const p = id ? loadProfile(id) : undefined;
      if (!p) fail(id ? `no profile "${id}"` : 'no active profile — quail profile check <id>');
      console.log(
        dim(
          `  checking ${p.id} against ${shownAddress(p.backend === 'ollama' ? (p.host ?? config.host) : p.url)} (loads the model)…\n`,
        ),
      );
      const checks = await checkProfile(p, config.host, { deep: true });
      console.log(formatChecks(checks));
      const bad = failed(checks).length;
      console.log(
        bad ? hex(theme.err)(`\n  ${bad} mismatch${bad === 1 ? '' : 'es'}\n`) : hex(theme.ok)('\n  matches\n'),
      );
      if (bad) process.exitCode = 1;
      return;
    }
    case 'diff': {
      const p = loadProfile(positionals[1] ?? config.profile);
      if (p?.backend !== 'ollama') fail('diff needs an Ollama profile');
      const api = ollamaClient(p.host ?? config.host);
      const [pinned, upstream] = await Promise.all([api.show({ model: p.model }), api.show({ model: p.base })]);
      if (pinned.template === upstream.template)
        return console.log(`  ${hex(theme.ok)('✔')} ${p.base}'s template is unchanged`);
      for (const part of diffLines(pinned.template ?? '', upstream.template ?? '')) {
        const color = part.added ? theme.ok : part.removed ? theme.err : theme.faint;
        const sign = part.added ? '+' : part.removed ? '-' : ' ';
        process.stdout.write(hex(color)(part.value.replace(/^(?=.)/gm, sign)));
      }
      return console.log(
        dim(`\n  re-pin to adopt it: quail profile pin ${p.base} --ctx ${p.numCtx} --id ${p.id}, then quail bench run`),
      );
    }
    case 'serve': {
      const p = loadProfile(positionals[1] ?? config.profile);
      if (p?.backend !== 'llama-server') fail('serve needs a llama-server profile');
      const port = new URL(p.url).port || '8080';
      const args = [
        ...p.args,
        ...(p.args.includes('--port') ? [] : ['--port', port]),
        ...(p.templateFile && !p.args.includes('--chat-template-file') ? ['--chat-template-file', p.templateFile] : []),
      ];
      console.log(dim(`  llama-server ${args.join(' ')}`));
      const child = spawn('llama-server', args, { stdio: 'inherit' });
      await new Promise((r) => child.on('exit', r));
      return;
    }
    default:
      fail(`unknown subcommand "${sub}"\n\n${PROFILE_HELP}`);
  }
}
