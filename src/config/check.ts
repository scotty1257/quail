import { DEFAULT_KOKORO_VOICE, KOKORO_VOICES } from '../voice/tts';
import { exportAdvice, isPastedKey, isPastedVariable } from './envvars';

/**
 * Config validation: unknown keys (with a "did you mean"), wrong types and bad enum values. Problems are
 * reported, and a value of the wrong type is dropped so the default applies instead of crashing later.
 */

/** Sections whose keys are free-form (model names, providers, languages), with the type each value must have. */
const MAPS: Record<string, 'number' | 'string' | 'object' | 'any'> = {
  context: 'number',
  'thinking.models': 'string',
  keepAlive: 'string',
  'reasoning.replay': 'string',
  lsp: 'string',
  providers: 'object',
  aliases: 'string',
  'mcp.servers': 'object',
};

const ENUMS: Record<string, string[]> = {
  grounding: ['off', 'auto', 'always'],
  escalation: ['consult', 'handover'],
  'memory.capture': ['auto', 'ask', 'off'],
  'thinking.policy': ['router', 'fixed'],
  'web.provider': ['auto', 'tinyfish', 'ollama', 'brave', 'firecrawl', 'searxng', 'duckduckgo', 'none'],
  'checks.auto': ['off', 'build', 'test'],
  'tools.surface': ['core', 'all'],
  'prompts.style': ['auto', 'checklist', 'prose'],
  'ui.notifyStyle': ['bell', 'system', 'both'],
  'ui.links': ['auto', 'on', 'off'],
  'ui.background': ['auto', 'dark', 'light'],
  'voice.recorder': ['auto', 'sox', 'ffmpeg'],
  'voice.engine': ['kokoro', 'say'],
  'reasoning.replay.*': ['preserve', 'drop'],
  'thinking.models.*': ['off', 'low', 'medium', 'high'],
  'hooks.event': ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop'],
};

const RANGES: Record<string, [number, number]> = {
  'compaction.trigger': [0.05, 1],
  'compaction.target': [0.05, 1],
  'compaction.cooldownSteps': [0, 1000],
  'ui.notifyAfter': [0, 86_400],
  'voice.maxSeconds': [1, 600],
  'voice.threads': [1, 16],
  'voice.rate': [0, 500],
  maxSteps: [1, 10_000],
  'local.port': [1, 65_535],
};

/**
 * Map sections where a value outside its enum (or of the wrong type) is dropped, not just reported, with what that
 * means for the person: the entry is ignored and the default applies in its place.
 */
const DROP_BAD_ENUM: Record<string, string> = {
  'thinking.models': 'not a thinking level (off, low, medium or high); ignored, so that model starts from [think]',
};

/** Numbers that count something, so 2.5 steps is as wrong as -2. */
const WHOLE_NUMBERS = new Set(['compaction.cooldownSteps', 'local.port', 'voice.threads']);

/** Lists that become command-line arguments, so every item must be a string. */
const STRING_LISTS = new Set(['local.args']);

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1),
      );
  return d[a.length][b.length];
}

/** The closest of `keys` to a mistyped `key`, if one is near enough to suggest. */
function nearest(key: string, keys: string[]): string | undefined {
  return keys
    .map((k) => [k, distance(key, k)] as const)
    .filter(([, n]) => n <= 2)
    .sort((a, b) => a[1] - b[1])[0]?.[0];
}

/** The keys a `[[hooks]]` table may have (src/config/index.ts Hook). */
const HOOK_KEYS = ['event', 'match', 'command', 'timeout', 'failClosed'];

/** Seconds a hook may run when its table gives no usable `timeout`. */
const HOOK_TIMEOUT_SEC = 60;

/**
 * The seconds a hook may run. Only a number above 0 is taken: 0 reads as "no limit" but stopped the hook at once, and
 * with failClosed that blocked every call it matched. It also decides for a project's hooks, which hookIssues never
 * sees.
 */
export function hookTimeout(timeout: unknown): number {
  return typeof timeout === 'number' && timeout > 0 ? timeout : HOOK_TIMEOUT_SEC;
}

/**
 * Problems with a hook's `match`. It is a regular expression, and an invalid one makes the hook run for every tool
 * (see hookMatches in settings.ts), so that is reported. A glob such as `write_*` is a valid regex that means
 * something else (`write` then underscores), so it is flagged with the regex to write instead.
 */
function matchIssues(match: string, path: string): ConfigIssue[] {
  try {
    new RegExp(match);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return [{ path, message: `is not a valid regular expression (${why}); this hook now runs for every tool` }];
  }
  // A `*` not preceded by `.`, `)`, `]` or `\` is a glob star: the regex `.*` is what was meant.
  const glob = /(?<![.)\]\\])\*/;
  if (!glob.test(match)) return [];
  const suggestion = match.replace(/(?<![.)\]\\])\*/g, '.*');
  return [{ path, message: `looks like a glob; hook matches are regular expressions, so write \`${suggestion}\`` }];
}

/**
 * Problems with one `[[hooks]]` table. A failClosed that isn't a boolean is reported but kept: runHooks treats any
 * value other than `false` as on, so a typo never leaves a security hook failing open.
 */
function hookIssues(h: unknown, i: number): ConfigIssue[] {
  const at = `hooks[${i}]`;
  if (!isObj(h) || typeof h.command !== 'string') return [{ path: at, message: 'needs a `command` string' }];
  if (!ENUMS['hooks.event'].includes(h.event as string))
    return [{ path: `${at}.event`, message: `must be one of ${ENUMS['hooks.event'].join(', ')}` }];
  const issues: ConfigIssue[] = [];
  for (const key of Object.keys(h).filter((k) => !HOOK_KEYS.includes(k))) {
    const near = nearest(key, HOOK_KEYS);
    issues.push({ path: `${at}.${key}`, message: `unknown hook setting${near ? ` — did you mean \`${near}\`?` : ''}` });
  }
  if (typeof h.match === 'string') issues.push(...matchIssues(h.match, `${at}.match`));
  if (h.timeout !== undefined && h.timeout !== hookTimeout(h.timeout))
    issues.push({
      path: `${at}.timeout`,
      message: `is ${shown(h.timeout)}; write how many seconds the hook may run, such as 30. Using the default (${HOOK_TIMEOUT_SEC})`,
    });
  if (h.failClosed === undefined) return issues;
  if (typeof h.failClosed !== 'boolean')
    issues.push({ path: `${at}.failClosed`, message: 'must be true or false; treating it as on (true)' });
  else if (h.failClosed && h.event !== 'PreToolUse')
    issues.push({
      path: `${at}.failClosed`,
      message: `only applies to PreToolUse hooks; a ${h.event} hook that fails is only reported`,
    });
  return issues;
}

const kind = (v: unknown) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
const isObj = (v: unknown): v is Record<string, unknown> => kind(v) === 'object';
/** A value as a notice quotes it: a string in quotes, a number or boolean as written, anything else by its kind. */
const shown = (v: unknown) =>
  typeof v === 'string' ? `"${v}"` : typeof v === 'number' || typeof v === 'boolean' ? String(v) : kind(v);

export interface ConfigIssue {
  path: string;
  message: string;
}

/** Check `raw` (parsed TOML) against `defaults`. Removes values of the wrong type from `raw` in place. */
export function validateConfig(raw: Record<string, unknown>, defaults: Record<string, unknown>): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const walk = (obj: Record<string, unknown>, def: Record<string, unknown>, prefix: string) => {
    for (const key of Object.keys(obj)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const v = obj[key];
      if (!(key in def)) {
        const near = nearest(key, Object.keys(def));
        // `DENY` under [permissions] is that setting in capitals: exporting it would lose the rule.
        if (isPastedVariable(key, v) && near?.toLowerCase() !== key.toLowerCase()) {
          dropVariable(obj, key, path);
          continue;
        }
        issues.push({
          path,
          message: `unknown setting${near ? ` — did you mean \`${prefix ? `${prefix}.` : ''}${near}\`?` : ''}`,
        });
        continue;
      }
      checkValue(obj, key, v, def[key], path);
    }
  };
  const checkValue = (obj: Record<string, unknown>, key: string, v: unknown, d: unknown, path: string) => {
    const mapType = MAPS[path];
    if (mapType) {
      if (!isObj(v)) return drop(obj, key, path, 'a table', v);
      const dropped = Object.hasOwn(DROP_BAD_ENUM, path) ? DROP_BAD_ENUM[path] : undefined;
      for (const [k, x] of Object.entries(v)) {
        const p = `${path}.${k}`;
        const allowed = ENUMS[`${path}.*`];
        const wrongType = mapType !== 'any' && kind(x) !== mapType;
        // Where any text fits, only the name can tell a pasted key from an entry.
        const fits = !wrongType && (!allowed || allowed.includes(x as string));
        if (fits ? !allowed && isPastedKey(k, x) : isPastedVariable(k, x)) {
          dropVariable(v, k, p);
          continue;
        }
        if (dropped && (wrongType || (allowed && !allowed.includes(x as string)))) {
          issues.push({ path: p, message: `is ${shown(x)} — ${dropped}` });
          delete v[k];
          continue;
        }
        if (wrongType) {
          drop(v, k, p, mapType === 'object' ? 'a table' : `a ${mapType}`, x);
          continue;
        }
        if (allowed && !allowed.includes(x as string)) {
          issues.push({ path: p, message: `must be one of ${allowed.map((a) => `"${a}"`).join(', ')}` });
        }
      }
      return;
    }
    if (path === 'hooks') {
      if (!Array.isArray(v)) return drop(obj, key, path, 'an array of hook tables', v);
      v.forEach((h, i) => {
        issues.push(...hookIssues(h, i));
      });
      return;
    }
    const want = kind(d);
    if (want !== kind(v))
      return drop(obj, key, path, want === 'object' ? 'a table' : want === 'array' ? 'a list' : `a ${want}`, v);
    if (want === 'object') return walk(v as Record<string, unknown>, d as Record<string, unknown>, path);
    if (want === 'array' && (d as unknown[]).length === 0 && path.startsWith('permissions.')) {
      if ((v as unknown[]).some((x) => typeof x !== 'string'))
        issues.push({ path, message: 'must be a list of strings' });
      return;
    }
    if (STRING_LISTS.has(path) && (v as unknown[]).some((x) => typeof x !== 'string'))
      return drop(obj, key, path, 'a list of strings', v);
    const allowed = ENUMS[path];
    if (allowed && !allowed.includes(v as string)) {
      issues.push({
        path,
        message: `is "${v}" — must be one of ${allowed.map((a) => `"${a}"`).join(', ')}; using "${d}"`,
      });
      delete obj[key];
      return;
    }
    if (WHOLE_NUMBERS.has(path) && !Number.isInteger(v)) {
      issues.push({ path, message: `${v} is not a whole number; using the default (${d})` });
      delete obj[key];
      return;
    }
    const range = RANGES[path];
    if (range && ((v as number) < range[0] || (v as number) > range[1])) {
      issues.push({ path, message: `${v} is outside ${range[0]}–${range[1]}; using the default (${d})` });
      delete obj[key];
    }
  };
  const drop = (obj: Record<string, unknown>, key: string, path: string, want: string, got: unknown) => {
    issues.push({
      path,
      message: `should be ${want}, not ${kind(got) === 'string' ? `"${got}"` : kind(got)}; using the default`,
    });
    delete obj[key];
  };
  /** Takes out an API key or another variable pasted among the settings, where it would be read (and shown) as one. */
  const dropVariable = (obj: Record<string, unknown>, name: string, path: string) => {
    issues.push({ path, message: `is an environment variable, not a setting — skipped. ${exportAdvice(name)}` });
    delete obj[name];
  };
  walk(raw, defaults, '');
  checkCompactionThresholds(raw, defaults, issues);
  checkVoiceOutput(raw, defaults, issues);
  return issues;
}

/**
 * The compaction target must be below the trigger. This runs after the walk, on the effective values (the user's or
 * the default), because a value the user left out still takes part. A target at or above the trigger makes every
 * compaction summarize again without freeing anything, so both values go and the defaults apply together. A user
 * trigger that clashes with the default target is dropped on its own.
 */
function checkCompactionThresholds(
  raw: Record<string, unknown>,
  defaults: Record<string, unknown>,
  issues: ConfigIssue[],
): void {
  const user = raw.compaction;
  if (!isObj(user)) return;
  const def = defaults.compaction as { trigger: number; target: number };
  const trigger = (user.trigger ?? def.trigger) as number;
  const target = (user.target ?? def.target) as number;
  if (target < trigger) return;
  if ('target' in user) {
    issues.push({
      path: 'compaction.target',
      message: `must be below compaction.trigger (${trigger}); using the defaults`,
    });
    delete user.target;
    if (def.target >= trigger) delete user.trigger;
    return;
  }
  issues.push({
    path: 'compaction.trigger',
    message: `must be above compaction.target (${target}); using the default (${def.trigger})`,
  });
  delete user.trigger;
}

/**
 * `[voice] name` and `rate` mean different things for each engine, so they are checked after the walk, against the
 * effective engine. With kokoro, rate is a speed (0.5–2, or 0 for normal) and name must be a Kokoro voice; with say,
 * name is any say voice and rate is words per minute, where a value below 50 is taken as "the system rate" (so the
 * Kokoro default of 1 works too), but one that looks meant as words per minute and is far too slow is reported.
 */
function checkVoiceOutput(raw: Record<string, unknown>, defaults: Record<string, unknown>, issues: ConfigIssue[]) {
  const user = raw.voice;
  if (!isObj(user)) return;
  const def = defaults.voice as { engine: string; rate: number; name: string };
  const engine = (user.engine ?? def.engine) as string;
  const rate = user.rate as number | undefined;
  if (engine === 'kokoro') {
    if (rate !== undefined && rate !== 0 && (rate < 0.5 || rate > 2)) {
      issues.push({
        path: 'voice.rate',
        message: `${rate} is not a speaking speed: with engine = "kokoro", rate is a speed from 0.5 to 2 (1 is normal); using ${def.rate}`,
      });
      delete user.rate;
    }
    const name = user.name as string | undefined;
    if (name && !KOKORO_VOICES.includes(name)) {
      issues.push({
        path: 'voice.name',
        message: `"${name}" is not a Kokoro voice: use one of ${KOKORO_VOICES.join(', ')}, or engine = "say" for a macOS voice; using "${DEFAULT_KOKORO_VOICE}"`,
      });
      delete user.name;
    }
    return;
  }
  if (rate !== undefined && rate > 2 && rate < 50) {
    issues.push({
      path: 'voice.rate',
      message: `${rate} is too slow: with engine = "say", rate is words per minute (try 180), or below 2 for the system rate; using the system rate`,
    });
    delete user.rate;
  }
}
