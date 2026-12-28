import { parseTiming } from '../schedule/when';
import { CARAMEL_TONES, CARAMEL_VOICES, DEFAULT_CARAMEL_VOICE } from '../voice/tts';
import { exportAdvice, isPastedKey, isPastedVariable } from './envvars';
import { fits, limitsOf, RANGES, wantedNumber } from './ranges';

/**
 * Config validation: unknown keys (with a "did you mean"), wrong types and bad enum values. Problems are
 * reported, and a value of the wrong type is dropped so the default applies instead of crashing later.
 */

/** Sections whose keys are free-form (model names, providers, languages), with the type each value must have. */
const MAPS: Record<string, 'number' | 'string' | 'object' | 'any'> = {
  context: 'number',
  'local.ctxSize': 'number',
  'local.batchSize': 'number',
  'tune.temperature': 'number',
  'tune.topP': 'number',
  'tune.topK': 'number',
  'tune.minP': 'number',
  'tune.presencePenalty': 'number',
  'tune.repeatPenalty': 'number',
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
  'voice.engine': ['caramel', 'say'],
  'assistant.travelBy': ['off', 'car', 'bike', 'foot'],
  'reasoning.replay.*': ['preserve', 'drop'],
  'thinking.models.*': ['off', 'low', 'medium', 'high'],
  'hooks.event': ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop'],
};

/**
 * Map sections where a value outside its enum (or of the wrong type) is dropped, not just reported, with what that
 * means for the person: the entry is ignored and the default applies in its place.
 */
const DROP_BAD_ENUM: Record<string, string> = {
  'thinking.models': 'is not a thinking level (off, low, medium or high); ignored, so that model starts from [think]',
};

/**
 * How long something is kept, in days. A bad number becomes the nearest one allowed and not the default: housekeeping
 * would delete, at the next start, everything between the default and what was asked for.
 */
const DAYS_KEPT = new Set(['telemetryDays', 'checkpointDays']);

/**
 * The nearest number of days `path` allows: rounded up, so nothing goes sooner than was asked for. TOML's nan is no
 * number of days, and becomes 0, which keeps everything.
 */
function nearestDays(path: string, days: number): number {
  if (Number.isNaN(days)) return 0;
  const [min, max] = RANGES[path];
  return Math.min(max, Math.max(min, Math.ceil(days)));
}

/** A span of the day, in minutes after midnight. It goes over midnight when `until` is before `from`. */
export interface Hours {
  from: number;
  until: number;
}

/** The minute of the day for a time as a schedule takes it (`7:30`), or undefined when it is none. */
function minuteOf(time: string): number | undefined {
  const at = parseTiming(`daily ${time}`)?.at;
  return at && at.hour * 60 + at.minute;
}

/**
 * What `22:00-7:30` says, or undefined when it can't be read. Empty text is a span without a minute in it. The same time
 * twice is not read, as it could mean the whole day or none of it.
 */
export function readHours(text: string): Hours | undefined {
  if (!text.trim()) return { from: 0, until: 0 };
  // A span is often printed with a dash, and pasted as it was.
  const minutes = text.split(/[-–]/).map(minuteOf);
  const [from, until] = minutes;
  if (minutes.length !== 2 || from === undefined || until === undefined || from === until) return undefined;
  return { from, until };
}

/** The times in `8:00, 18:00`, in the order of the day and each once; undefined when one of them can't be read. */
export function readTimes(text: string): string[] | undefined {
  if (!text.trim()) return [];
  const minutes = text.split(',').map(minuteOf);
  if (!minutes.every((minute) => minute !== undefined)) return undefined;
  const inOrder = [...new Set(minutes)].sort((a, b) => a - b);
  return inOrder.map((minute) => `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, '0')}`);
}

/** The texts that say when something is, each with what reads it and what may stand there. */
const WHEN_TEXTS: Record<string, { read: (text: string) => unknown; wanted: string }> = {
  'assistant.quietHours': {
    read: readHours,
    wanted: 'two different times from 0:00 to 23:59, such as "22:00-7:30", or empty for none',
  },
  'assistant.digests': {
    read: readTimes,
    wanted: 'times from 0:00 to 23:59, such as "8:00, 18:00", or empty for none',
  },
};

/**
 * Whether a setting lets something of the owner's leave this Mac. One that can't be read is off, whatever its default:
 * `calendar = "off"` was meant to keep the calendar here, and so was `Calendar = false`.
 */
const isSharing = (path: string) => path === 'share' || path.startsWith('share.');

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
export function nearest(key: string, keys: string[]): string | undefined {
  return keys
    .filter((k) => Math.abs(k.length - key.length) <= 2)
    .map((k) => [k, distance(key, k)] as const)
    .filter(([, n]) => n <= 2)
    .sort((a, b) => a[1] - b[1])[0]?.[0];
}

/** The keys a `[[hooks]]` table may have (src/config/index.ts Hook). */
export const HOOK_KEYS = ['event', 'match', 'command', 'timeout', 'failClosed'];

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
 * something else (`write` then underscores), so it is flagged with how to write it instead.
 */
function matchIssues(match: unknown, path: string): ConfigIssue[] {
  if (typeof match !== 'string') {
    const example = 'such as "edit_file|write_file"';
    return [{ path, message: `should be text, ${example}; as it is, the hook can miss the tools you mean` }];
  }
  try {
    new RegExp(match);
  } catch (e) {
    // `Invalid regular expression: /<match>/: <why>`
    const why = (e as Error).message.split(': ').at(-1);
    return [{ path, message: `is not a valid regular expression (${why}), so the hook applies to every tool` }];
  }
  // A `*` not preceded by `.`, `)`, `]` or `\` is a glob star: the regex `.*` is what was meant.
  if (!/(?<![.)\]\\])\*/.test(match)) return [];
  return [{ path, message: 'looks like a glob; hook matches are regular expressions, so write `.*` for each `*`' }];
}

/**
 * Problems with one `[[hooks]]` table. A failClosed that isn't a boolean is reported but kept: runHooks treats any
 * value other than `false` as on, so a typo never leaves a security hook failing open.
 */
export function hookIssues(h: unknown, i: number): ConfigIssue[] {
  const at = `hooks[${i}]`;
  if (!isObj(h) || typeof h.command !== 'string') return [{ path: at, message: 'needs a `command` string' }];
  if (!ENUMS['hooks.event'].includes(h.event as string))
    return [{ path: `${at}.event`, message: `must be one of ${ENUMS['hooks.event'].join(', ')}` }];
  const issues: ConfigIssue[] = [];
  for (const key of Object.keys(h).filter((k) => !HOOK_KEYS.includes(k))) {
    const near = nearest(key, HOOK_KEYS);
    issues.push({ path: `${at}.${key}`, message: `unknown hook setting${near ? ` — did you mean \`${near}\`?` : ''}` });
  }
  if (h.match !== undefined) issues.push(...matchIssues(h.match, `${at}.match`));
  if (h.timeout !== undefined && h.timeout !== hookTimeout(h.timeout))
    issues.push({
      path: `${at}.timeout`,
      message: `should be a number of seconds above 0, such as 30; using the default (${HOOK_TIMEOUT_SEC})`,
    });
  if (h.failClosed === undefined) return issues;
  if (typeof h.failClosed !== 'boolean')
    issues.push({ path: `${at}.failClosed`, message: 'must be true or false; treating it as on (true)' });
  else if (h.failClosed && h.event !== 'PreToolUse')
    issues.push({
      path: `${at}.failClosed`,
      message: 'only applies to PreToolUse hooks; any other hook that fails is only reported',
    });
  return issues;
}

/**
 * Turns off a sharing switch, or all of `[share]`, and gives the paths of what it turned off. What the file sets under
 * its right name stays as it is.
 */
function turnOff(obj: Record<string, unknown>, key: string, d: unknown, path: string): string[] {
  if (!isObj(d)) {
    if (Object.hasOwn(obj, key)) return [];
    obj[key] = false;
    return [path];
  }
  obj[key] ??= {};
  const table = obj[key];
  // Something else than a table is keepHere's to replace.
  if (!isObj(table)) return [];
  return Object.entries(d).flatMap(([name, value]) => turnOff(table, name, value, `${path}.${name}`));
}

const kind = (v: unknown) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
const isObj = (v: unknown): v is Record<string, unknown> => kind(v) === 'object';

export interface ConfigIssue {
  path: string;
  message: string;
  /** A permission rule doesn't apply because of it, so every surface says it unasked (see checkRules). */
  rule?: true;
}

/**
 * Check `raw` (parsed TOML) against `defaults`. Removes values of the wrong type from `raw` in place. A message says
 * what may stand there and never what does: a key can be pasted anywhere.
 */
export function validateConfig(raw: Record<string, unknown>, defaults: Record<string, unknown>): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const walk = (obj: Record<string, unknown>, def: Record<string, unknown>, prefix: string) => {
    for (const key of Object.keys(obj)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const v = obj[key];
      if (!(key in def)) {
        const near = nearest(key, Object.keys(def));
        const meant = near && (prefix ? `${prefix}.${near}` : near);
        const off = meant && isSharing(meant) ? turnOff(obj, near, def[near], meant) : undefined;
        // `DENY` under [permissions] is that setting in capitals: exporting it would lose the rule.
        if (isPastedVariable(key, v) && near?.toLowerCase() !== key.toLowerCase() && !off) {
          dropVariable(obj, key, path);
          continue;
        }
        const turnedOff = off?.length ? ` Off until that is fixed: ${off.join(', ')}` : '';
        issues.push({ path, message: `unknown setting${meant ? ` — did you mean \`${meant}\`?` : ''}${turnedOff}` });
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
        const usable = !wrongType && (!allowed || allowed.includes(x as string));
        if (usable ? !allowed && isPastedKey(k, x) : isPastedVariable(k, x)) {
          dropVariable(v, k, p);
          continue;
        }
        if (Object.hasOwn(RANGES, path)) {
          if (fits(x, limitsOf(path))) continue;
          const wanted = wantedNumber(limitsOf(path));
          issues.push({ path: p, message: `should be ${wanted}; ignored, so that model keeps its usual value` });
          delete v[k];
          continue;
        }
        if (dropped && (wrongType || (allowed && !allowed.includes(x as string)))) {
          issues.push({ path: p, message: dropped });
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
    if (want !== kind(v) && isSharing(path)) return keepHere(obj, key, path, d);
    if (want !== kind(v))
      return drop(obj, key, path, want === 'object' ? 'a table' : want === 'array' ? 'a list' : `a ${want}`, v);
    if (want === 'object') return walk(v as Record<string, unknown>, d as Record<string, unknown>, path);
    if (STRING_LISTS.has(path) && (v as unknown[]).some((x) => typeof x !== 'string'))
      return drop(obj, key, path, 'a list of strings', v);
    const allowed = ENUMS[path];
    if (allowed && !allowed.includes(v as string)) {
      issues.push({
        path,
        message: `must be one of ${allowed.map((a) => `"${a}"`).join(', ')}; using "${d}"`,
      });
      delete obj[key];
      return;
    }
    const when = Object.hasOwn(WHEN_TEXTS, path) ? WHEN_TEXTS[path] : undefined;
    if (when && !when.read(v as string)) {
      issues.push({ path, message: `should be ${when.wanted}; using the default ("${d}")` });
      delete obj[key];
      return;
    }
    if (!Object.hasOwn(RANGES, path) || fits(v, limitsOf(path))) return;
    const wanted = wantedNumber(limitsOf(path));
    if (DAYS_KEPT.has(path)) {
      const days = nearestDays(path, v as number);
      issues.push({ path, message: `should be ${wanted}; using ${days || '0, which keeps everything'}` });
      obj[key] = days;
      return;
    }
    issues.push({ path, message: `should be ${wanted}; using the default (${d})` });
    delete obj[key];
  };
  const drop = (obj: Record<string, unknown>, key: string, path: string, want: string, got: unknown) => {
    const was = kind(got) === 'string' ? 'text' : kind(got);
    issues.push({ path, message: `should be ${want}, not ${was}; using the default` });
    delete obj[key];
  };
  /** Turns off what `[share]`, or one switch in it, would let out (isSharing). */
  const keepHere = (obj: Record<string, unknown>, key: string, path: string, d: unknown) => {
    issues.push({
      path,
      message: isObj(d) ? 'should be a table, [share]; nothing is shared' : 'should be true or false; using false',
    });
    delete obj[key];
    turnOff(obj, key, d, path);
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
      message: `must be below compaction.trigger (${def.trigger} by default); using the defaults`,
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
 * `[voice] name`, `tone` and `bestOf` mean different things for each engine, so they are checked after the walk,
 * against the effective engine. With caramel, name must be a Caramel-2 voice, tone a Caramel-2 tone and bestOf a
 * whole number 1–4; with say, name is any say voice and rate is words per minute, where a value below 50 is taken as
 * "the system rate" (so the Caramel-2 default of 1 works too), but one that looks meant as words per minute and is
 * far too slow is reported.
 */
function checkVoiceOutput(raw: Record<string, unknown>, defaults: Record<string, unknown>, issues: ConfigIssue[]) {
  const user = raw.voice;
  if (!isObj(user)) return;
  const def = defaults.voice as { engine: string; rate: number; name: string };
  const engine = (user.engine ?? def.engine) as string;
  const rate = user.rate as number | undefined;
  if (engine === 'caramel') {
    const name = user.name as string | undefined;
    if (name && !CARAMEL_VOICES.includes(name)) {
      issues.push({
        path: 'voice.name',
        message: `is not a Caramel-2 voice: use one of ${CARAMEL_VOICES.join(', ')}, or engine = "say" for a macOS voice; using "${DEFAULT_CARAMEL_VOICE}"`,
      });
      delete user.name;
    }
    const tone = user.tone as string | undefined;
    if (tone && !CARAMEL_TONES.includes(tone)) {
      issues.push({
        path: 'voice.tone',
        message: `is not a Caramel-2 tone: use one of ${CARAMEL_TONES.join(', ')}; using "normal"`,
      });
      delete user.tone;
    }
    return;
  }
  if (rate !== undefined && rate > 2 && rate < 50) {
    issues.push({
      path: 'voice.rate',
      message: `is too slow: with engine = "say", rate is words per minute (try 180), or below 2 for the system rate; using the system rate`,
    });
    delete user.rate;
  }
}
