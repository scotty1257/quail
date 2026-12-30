import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { profilesDir } from '../paths';
import { writePrivateFile } from '../privatefs';
import { trustedProgram } from '../sandbox';
import { holdsSignIn, shownAddress, withShownAddresses } from '../util/http';

/**
 * A profile pins everything about one model on one machine that decides whether its KV cache survives: the exact
 * model build and chat template, the context size, KV cache type, parallel slots, keep-alive and speculative
 * decoding. quail refuses to start against a server that doesn't match its active profile, because a silent
 * difference (a different num_ctx forces a reload; an updated template re-renders history) costs more than any
 * tuning gains.
 */

export interface OllamaEnv {
  OLLAMA_FLASH_ATTENTION?: string;
  OLLAMA_KV_CACHE_TYPE?: string;
  OLLAMA_NUM_PARALLEL?: string;
  OLLAMA_KEEP_ALIVE?: string;
  OLLAMA_CONTEXT_LENGTH?: string;
}

export interface OllamaProfile {
  id: string;
  backend: 'ollama';
  host?: string;
  /** The model name quail sends: a tag created by `quail profile pin`. */
  model: string;
  /** The model it was pinned from; requests for this name are routed to `model`. */
  base: string;
  /** `ollama list` digest of `model`. */
  digest: string;
  /** sha256 (12 hex) of the template `/api/show` reports. */
  templateHash: string;
  /** "gguf": the template comes from the GGUF itself, so the digest pins it. "modelfile": copied into the tag. */
  templateSource: 'gguf' | 'modelfile';
  numCtx: number;
  keepAlive: string;
  /** Speculative decoding parameters kept from the registry Modelfile (draft_*), if any. */
  draft?: Record<string, string>;
  /** Server environment this profile expects (checked when readable). */
  env: OllamaEnv;
  ollamaVersion: string;
  reasoning?: 'preserve' | 'drop';
  createdAt: string;
  notes?: string;
}

export interface LlamaServerProfile {
  id: string;
  backend: 'llama-server';
  /** Provider name in [providers] (kind = "llama-server"); requests go to "<provider>/<model>". */
  provider: string;
  /** Config model name routed to this server (e.g. the Ollama name of the same weights). */
  base?: string;
  url: string;
  model: string;
  /** Expected /props build_info. */
  build?: string;
  nCtx: number;
  /** Chat template file passed with --chat-template-file (shipped with quail or the profile). */
  templateFile?: string;
  templateHash?: string;
  /** Full launch flags for `quail profile serve`. */
  args: string[];
  reasoning?: 'preserve' | 'drop';
  keepAlive?: string;
  createdAt: string;
  notes?: string;
}

export type Profile = OllamaProfile | LlamaServerProfile;

export function profilePath(id: string) {
  return join(profilesDir(), `${id}.json`);
}

export function loadProfile(id: string): Profile | undefined {
  try {
    return JSON.parse(readFileSync(profilePath(id), 'utf8')) as Profile;
  } catch {
    return undefined;
  }
}

export function saveProfile(p: Profile): string {
  writePrivateFile(profilePath(p.id), JSON.stringify(p, null, 2) + '\n');
  return profilePath(p.id);
}

export function listProfiles(): Profile[] {
  if (!existsSync(profilesDir())) return [];
  return readdirSync(profilesDir())
    .filter((f) => f.endsWith('.json'))
    .map((f) => loadProfile(f.slice(0, -5)))
    .filter((p): p is Profile => !!p);
}

export const hash12 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);

/** A tag name for a pinned copy of `base`: "ornith-1.5:9b" at 128k → "quail/ornith-1.5-9b:128k". */
export function pinnedTag(base: string, numCtx: number): string {
  const name = base
    .replace(/^.*\//, '')
    .replace(/[:]/g, '-')
    .replace(/[^\w.-]+/g, '-');
  const ctx = numCtx % 1024 === 0 ? `${numCtx / 1024}k` : String(numCtx);
  return `quail/${name}:${ctx}`;
}

/** PARAMETER lines of a Modelfile, as name → values. */
export function modelfileParameters(modelfile: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const line of modelfile.split('\n')) {
    const m = line.match(/^PARAMETER\s+(\S+)\s+(.*)$/);
    if (m) (out[m[1]] ??= []).push(m[2].trim().replace(/^"(.*)"$/, '$1'));
  }
  return out;
}

export interface Check {
  name: string;
  ok: boolean | 'warn' | 'skip';
  expected?: string;
  actual?: string;
  fix?: string;
}

/** Environment of the running `ollama serve` (and its runner's flags), when the OS lets us read them. */
export function ollamaServerProcess(): { env: Record<string, string>; runnerArgs?: string[] } | undefined {
  try {
    const pids = execFileSync('/usr/bin/pgrep', ['-f', 'ollama serve'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
    const env: Record<string, string> = {};
    for (const pid of pids) {
      const cmd = execFileSync('/bin/ps', ['eww', '-o', 'command=', '-p', pid], { encoding: 'utf8' });
      for (const tok of cmd.split(/\s+/)) {
        const m = tok.match(/^(OLLAMA_[A-Z_]+)=(.*)$/);
        if (m) env[m[1]] = m[2];
      }
    }
    let runnerArgs: string[] | undefined;
    try {
      const runner = execFileSync('/usr/bin/pgrep', ['-fl', 'ollama.*(llama-server|runner)'], { encoding: 'utf8' })
        .trim()
        .split('\n')[0];
      if (runner) runnerArgs = runner.split(/\s+/).slice(1);
    } catch {}
    return pids.length ? { env, runnerArgs } : undefined;
  } catch {
    return undefined;
  }
}

/** The value after a flag in an argv list (`-c 4096` → "4096"). */
export function flagValue(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length - 1; i++) if (names.includes(args[i])) return args[i + 1];
  return undefined;
}

interface ShowResponse {
  template?: string;
  template_source?: string;
  modelfile?: string;
  parameters?: string;
}

/**
 * How long a profile check waits for the server, in milliseconds. The checks run at startup, and a half-open server
 * (accepts the connection, never answers) would otherwise freeze quail before the UI appears. Loading a model with
 * /api/generate can take a while, so it gets longer. Mutable so tests can shorten them.
 */
export const PROFILE_TIMEOUTS = { request: 5000, load: 30_000 };

/** A JSON response, or why there isn't one ("timed out after 5s", "HTTP 500", the network error). */
async function requestJson<T>(
  url: string,
  body?: unknown,
  ms = PROFILE_TIMEOUTS.request,
): Promise<{ value?: T; error?: string }> {
  try {
    const signal = AbortSignal.timeout(ms);
    const res = await fetch(
      url,
      body === undefined ? { signal } : { method: 'POST', body: JSON.stringify(body), signal },
    );
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { value: (await res.json()) as T };
  } catch (e) {
    const { name, message } = e as Error;
    if (name === 'TimeoutError' || name === 'AbortError') return { error: timedOut(ms) };
    if (holdsSignIn(url)) return { error: "quail can't use an address with a user name or password in it" };
    return { error: withShownAddresses(message) };
  }
}

/** What to do about a server that quail never asks, because of the sign-in in its address at `place`. */
const withoutSignIn = (place: string) => `take the user name and password out of ${place}`;

const timedOut = (ms: number) => `timed out after ${ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`}`;

async function getJson<T>(url: string, body?: unknown, ms?: number): Promise<T | undefined> {
  return (await requestJson<T>(url, body, ms)).value;
}

export async function ollamaVersion(host: string): Promise<string | undefined> {
  return (await getJson<{ version: string }>(`${host}/api/version`))?.version;
}

/**
 * Check a running server against a profile. `deep` also loads the model to read its effective context and
 * GPU/CPU split from `ollama ps`.
 */
export async function checkProfile(p: Profile, host: string, o: { deep?: boolean } = {}): Promise<Check[]> {
  return p.backend === 'ollama' ? checkOllama(p, p.host ?? host, o) : checkLlamaServer(p);
}

async function checkOllama(p: OllamaProfile, host: string, o: { deep?: boolean }): Promise<Check[]> {
  const checks: Check[] = [];
  const reply = await requestJson<{ version: string }>(`${host}/api/version`);
  const version = reply.value?.version;
  if (!version)
    return [
      {
        name: 'Ollama reachable',
        ok: false,
        expected: shownAddress(host),
        actual: reply.error,
        fix: holdsSignIn(host)
          ? withoutSignIn(p.host ? '`host` in the profile' : '`host` in config.toml')
          : 'start Ollama (`ollama serve` or the app)',
      },
    ];
  checks.push({
    name: 'Ollama version',
    ok: version === p.ollamaVersion ? true : 'warn',
    expected: p.ollamaVersion,
    actual: version,
    fix:
      version === p.ollamaVersion
        ? undefined
        : 'runtime changed: re-run `quail bench run` and `quail profile pin` to re-baseline',
  });

  const tags = await getJson<{ models: { name: string; digest: string }[] }>(`${host}/api/tags`);
  const tag = tags?.models.find((m) => m.name === p.model || m.name === `${p.model}:latest`);
  checks.push({
    name: 'pinned model present',
    ok: !!tag,
    expected: p.model,
    actual: tag ? tag.name : 'missing',
    fix: tag ? undefined : `quail profile pin ${p.base} --ctx ${p.numCtx} --id ${p.id}`,
  });
  if (tag)
    checks.push({
      name: 'model digest',
      ok: tag.digest === p.digest,
      expected: p.digest.slice(0, 12),
      actual: tag.digest.slice(0, 12),
      fix:
        tag.digest === p.digest
          ? undefined
          : `the tag was re-created; re-pin with quail profile pin ${p.base} --id ${p.id}`,
    });

  const show = tag ? await getJson<ShowResponse>(`${host}/api/show`, { model: p.model }) : undefined;
  if (show) {
    const th = show.template ? hash12(show.template) : '';
    checks.push({
      name: 'chat template',
      ok: th === p.templateHash,
      expected: p.templateHash,
      actual: th || 'none',
      fix: th === p.templateHash ? undefined : 'the template changed: diff it (quail profile diff) and re-pin',
    });
    const params = modelfileParameters(show.modelfile ?? '');
    const ctx = params.num_ctx?.[0];
    checks.push({
      name: 'num_ctx in Modelfile',
      ok: ctx === String(p.numCtx),
      expected: String(p.numCtx),
      actual: ctx ?? 'unset',
      fix: ctx === String(p.numCtx) ? undefined : `quail profile pin ${p.base} --ctx ${p.numCtx} --id ${p.id}`,
    });
    for (const [k, v] of Object.entries(p.draft ?? {})) {
      const actual = params[k]?.[0];
      checks.push({ name: `speculative ${k}`, ok: actual === v, expected: v, actual: actual ?? 'unset' });
    }
  }

  const proc = ollamaServerProcess();
  for (const [k, want] of Object.entries(p.env) as [keyof OllamaEnv, string | undefined][]) {
    if (want === undefined) continue;
    const have = proc?.env[k];
    checks.push(
      proc
        ? {
            name: k,
            ok: have === want,
            expected: want,
            actual: have ?? 'unset',
            fix: have === want ? undefined : envFix(k, want),
          }
        : { name: k, ok: 'skip', expected: want, actual: "can't read the server's environment" },
    );
  }

  if (o.deep || tag) {
    if (o.deep)
      await getJson(
        `${host}/api/generate`,
        { model: p.model, prompt: '', stream: false, keep_alive: keepAliveValue(p.keepAlive) },
        PROFILE_TIMEOUTS.load,
      );
    const ps = await getJson<{ models: { name: string; size: number; size_vram: number; context_length?: number }[] }>(
      `${host}/api/ps`,
    );
    // The pinned tag shares its weights with the base model, so Ollama may list the runner under either name.
    const loaded =
      ps?.models.find((m) => m.name === p.model || m.name === `${p.model}:latest`) ??
      ps?.models.find((m) => m.name === p.base);
    if (loaded) {
      if (loaded.context_length !== undefined)
        checks.push({
          name: 'loaded context',
          ok: loaded.context_length === p.numCtx,
          expected: String(p.numCtx),
          actual: String(loaded.context_length),
          fix: 'another client loaded it with a different num_ctx; unload it (ollama stop) and retry',
        });
      const gpu = loaded.size ? loaded.size_vram / loaded.size : 1;
      checks.push({
        name: 'on GPU',
        ok: gpu >= 0.999 ? true : 'warn',
        expected: '100%',
        actual: `${Math.round(gpu * 100)}%`,
        fix:
          gpu >= 0.999 ? undefined : 'part of the model runs on the CPU: lower num_ctx or use a smaller KV cache type',
      });
      const args = proc?.runnerArgs;
      if (args) {
        const kv = flagValue(args, '-ctk', '--cache-type-k') ?? 'f16';
        const want = p.env.OLLAMA_KV_CACHE_TYPE;
        if (want)
          checks.push({
            name: 'runner KV cache type',
            ok: kv === want,
            expected: want,
            actual: kv,
            fix: kv === want ? undefined : envFix('OLLAMA_KV_CACHE_TYPE', want),
          });
        const np = flagValue(args, '-np', '--parallel');
        if (p.env.OLLAMA_NUM_PARALLEL && np)
          checks.push({
            name: 'runner slots',
            ok: np === p.env.OLLAMA_NUM_PARALLEL,
            expected: p.env.OLLAMA_NUM_PARALLEL,
            actual: np,
          });
      }
    } else if (o.deep)
      checks.push({ name: 'model loads', ok: false, expected: p.model, fix: 'check `ollama ps` and the server log' });
  }
  return checks;
}

function envFix(k: string, v: string) {
  return process.platform === 'darwin'
    ? `launchctl setenv ${k} ${v}, then restart the Ollama app`
    : `set ${k}=${v} for the Ollama service and restart it`;
}

async function checkLlamaServer(p: LlamaServerProfile): Promise<Check[]> {
  const root = p.url.replace(/\/v1\/?$/, '');
  const reply = await requestJson<{
    default_generation_settings?: { n_ctx?: number };
    n_ctx?: number;
    chat_template?: string;
    build_info?: string;
  }>(`${root}/props`);
  const props = reply.value;
  if (!props)
    return [
      {
        name: 'llama-server reachable',
        ok: false,
        expected: shownAddress(root),
        actual: reply.error,
        fix: holdsSignIn(root) ? withoutSignIn('`url` in the profile') : `quail profile serve ${p.id}`,
      },
    ];
  const checks: Check[] = [];
  const nCtx = props.default_generation_settings?.n_ctx ?? props.n_ctx;
  checks.push({
    name: 'n_ctx',
    ok: nCtx === p.nCtx,
    expected: String(p.nCtx),
    actual: String(nCtx),
    fix: nCtx === p.nCtx ? undefined : `restart with -c ${p.nCtx}`,
  });
  if (p.templateHash) {
    const th = props.chat_template ? hash12(props.chat_template) : '';
    checks.push({
      name: 'chat template',
      ok: th === p.templateHash,
      expected: p.templateHash,
      actual: th || 'none',
      fix: th === p.templateHash ? undefined : `restart with --chat-template-file ${p.templateFile ?? '<file>'}`,
    });
  }
  if (p.build)
    checks.push({
      name: 'build',
      ok: props.build_info === p.build ? true : 'warn',
      expected: p.build,
      actual: props.build_info,
      fix: props.build_info === p.build ? undefined : 'runtime changed: re-run quail bench',
    });
  const help = llamaServerHelp();
  if (help) {
    const unknown = p.args.filter((a) => a.startsWith('-') && !help.includes(a.replace(/=.*$/, '')));
    checks.push({
      name: 'launch flags',
      ok: unknown.length === 0,
      expected: 'all known to this build',
      actual: unknown.length ? `unknown: ${unknown.join(' ')}` : 'ok',
      fix: unknown.length ? 'flags were renamed in this llama.cpp build; update the profile' : undefined,
    });
  }
  return checks;
}

function llamaServerHelp(): string | undefined {
  try {
    return execFileSync(trustedProgram('llama-server', process.cwd()), ['--help'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
  } catch (e) {
    const out = (e as { stdout?: string }).stdout;
    return out || undefined;
  }
}

/** Ollama takes a bare number of seconds (-1 = forever) or a duration string ("30m"). */
export const keepAliveValue = (k: string): string | number => (/^-?\d+$/.test(k.trim()) ? Number(k) : k);

export const failed = (checks: Check[]) => checks.filter((c) => c.ok === false);
