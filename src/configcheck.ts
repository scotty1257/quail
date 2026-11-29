/**
 * Config validation: unknown keys (with a "did you mean"), wrong types and bad enum values. Problems are
 * reported, and a value of the wrong type is dropped so the default applies instead of crashing later.
 */

/** Sections whose keys are free-form (model names, providers, languages), with the type each value must have. */
const MAPS: Record<string, 'number' | 'string' | 'object' | 'any'> = {
  context: 'number',
  keepAlive: 'string',
  'reasoning.replay': 'string',
  lsp: 'string',
  providers: 'object',
  aliases: 'string',
  'mcp.servers': 'object',
};

const ENUMS: Record<string, string[]> = {
  grounding: ['off', 'auto', 'always'],
  'thinking.policy': ['router', 'fixed'],
  'web.provider': ['auto', 'ollama', 'brave', 'firecrawl', 'searxng', 'duckduckgo', 'none'],
  'checks.auto': ['off', 'build', 'test'],
  'tools.surface': ['core', 'all'],
  'ui.notifyStyle': ['bell', 'system', 'both'],
  'ui.links': ['auto', 'on', 'off'],
  'ui.background': ['auto', 'dark', 'light'],
  'voice.recorder': ['auto', 'sox', 'ffmpeg'],
  'reasoning.replay.*': ['preserve', 'drop'],
  'hooks.event': ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop'],
};

const RANGES: Record<string, [number, number]> = {
  'compaction.trigger': [0.05, 1],
  'compaction.target': [0.05, 1],
  'ui.notifyAfter': [0, 86_400],
  'voice.maxSeconds': [1, 600],
  maxSteps: [1, 10_000],
};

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

/** The keys a `[[hooks]]` table may have (src/config.ts Hook). */
const HOOK_KEYS = ['event', 'match', 'command', 'timeout', 'failClosed'];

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
      for (const [k, x] of Object.entries(v)) {
        const p = `${path}.${k}`;
        if (mapType !== 'any' && kind(x) !== mapType) {
          drop(v, k, p, mapType === 'object' ? 'a table' : `a ${mapType}`, x);
          continue;
        }
        const allowed = ENUMS[`${path}.*`];
        if (allowed && !allowed.includes(x as string))
          issues.push({ path: p, message: `must be one of ${allowed.map((a) => `"${a}"`).join(', ')}` });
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
    const allowed = ENUMS[path];
    if (allowed && !allowed.includes(v as string)) {
      issues.push({
        path,
        message: `is "${v}" — must be one of ${allowed.map((a) => `"${a}"`).join(', ')}; using "${d}"`,
      });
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
  walk(raw, defaults, '');
  return issues;
}
