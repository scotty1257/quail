import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS, digestTimes, quietAt, readConfig, sharedKinds } from '../src/config';
import { validateConfig } from '../src/config/check';
import { CONFIG_FIELDS } from '../src/config/fields';
import { RANGES } from '../src/config/ranges';
import { configChecks } from '../src/doctor/setup';
import { configPath } from '../src/paths';
import { loadSettings, projectProblem, trustProject } from '../src/settings';
import { realTempDir } from './helpers';

const check = (raw: Record<string, unknown>) => {
  const copy = structuredClone(raw);
  return { issues: validateConfig(copy, DEFAULTS as unknown as Record<string, unknown>), cleaned: copy };
};

describe('validateConfig', () => {
  it('accepts the defaults and a typical config', () => {
    expect(check(structuredClone(DEFAULTS) as unknown as Record<string, unknown>).issues).toEqual([]);
    expect(
      check({ models: { code: 'ornith-1.5:9b' }, context: { 'ornith-1.5:9b': 32768 }, ui: { fullscreen: false } })
        .issues,
    ).toEqual([]);
  });
  it('flags unknown keys with a suggestion', () => {
    const { issues } = check({ ui: { mosue: true }, groundng: 'auto' });
    expect(issues.map((i) => i.path)).toEqual(['ui.mosue', 'groundng']);
    expect(issues[0].message).toContain('ui.mouse');
    expect(issues[1].message).toContain('grounding');
  });
  it('knows [aliases], and drops an alias that is not a model’s name', () => {
    expect(check({ aliases: { quick: 'openrouter/x', GPT_5: 'openrouter/y' } }).issues).toEqual([]);
    const { issues, cleaned } = check({ aliases: { quick: 5, slow: 'm' }, alias: {} });
    expect(cleaned.aliases).toEqual({ slow: 'm' });
    expect(issues.map((i) => i.path)).toEqual(['aliases.quick', 'alias']);
    expect(issues[1].message).toContain('did you mean `aliases`');
  });
  it('takes out a variable pasted among the settings, and says where it goes without its value', () => {
    const { issues, cleaned } = check({
      OPENROUTER_API_KEY: 'sk-fake',
      models: { code: 'm', OPENROUTER_API_KEY: 'sk-fake', NTFY_TOPIC: 'fake-topic' },
      permissions: { deny: ['read_file(x)'], DEBUG: 1 },
    });
    expect(cleaned).toEqual({ models: { code: 'm' }, permissions: { deny: ['read_file(x)'] } });
    expect(issues.map((i) => i.path)).toEqual([
      'OPENROUTER_API_KEY',
      'models.OPENROUTER_API_KEY',
      'models.NTFY_TOPIC',
      'permissions.DEBUG',
    ]);
    expect(issues[1].message).toContain('Put `export OPENROUTER_API_KEY=…` in your shell profile');
    expect(issues[1].message).toContain('the openrouter provider reads it from there');
    expect(JSON.stringify(issues)).not.toMatch(/sk-fake|fake-topic/);
  });
  it('takes a key out of the tables with free names too, and keeps the names that are not one', () => {
    const kept = {
      keepAlive: { GPT_5: '10m' },
      mcp: { servers: { KEY_VAULT: { command: 'x' } } },
      providers: { MY_KEY: { baseUrl: 'http://x' } },
    };
    const { issues, cleaned } = check({
      ...structuredClone(kept),
      context: { m: 8192, FAKE_API_KEY: 'sk-fake' },
      lsp: { FAKE_TOKEN: 'sk-fake' },
      thinking: { models: { FAKE_SECRET: 'sk-fake' } },
    });
    expect(cleaned).toEqual({ ...kept, context: { m: 8192 }, lsp: {}, thinking: { models: {} } });
    expect(issues.map((i) => i.path)).toEqual([
      'context.FAKE_API_KEY',
      'lsp.FAKE_TOKEN',
      'thinking.models.FAKE_SECRET',
    ]);
    expect(JSON.stringify(issues)).not.toContain('sk-fake');
  });
  it.each([
    ['context', { DATABASE_URL: 'postgres://u:fake-pass@h/x' }],
    ['context', { NTFY_TOPICS: ['fake-pass'] }],
    ['providers', { OPENROUTER: 'fake-pass' }],
    ['lsp', { PORT: 40001 }],
  ])('takes out a variable of any name whose value does not fit [%s]', (table, pasted) => {
    const { issues, cleaned } = check({ [table]: { ...pasted } });
    const [name] = Object.keys(pasted);
    expect(cleaned).toEqual({ [table]: {} });
    expect(issues).toEqual([{ path: `${table}.${name}`, message: expect.stringContaining(`export ${name}=…`) }]);
    expect(issues[0].message).not.toMatch(/fake-pass|40001/);
  });
  it('does so in the nested tables too', () => {
    const { issues, cleaned } = check({
      mcp: { servers: { NTFY_TOPIC: 'fake-pass' } },
      thinking: { models: { DB_PASS: 'fake-pass' } },
      reasoning: { replay: { DB_PASS: 'fake-pass' } },
    });
    expect(cleaned).toEqual({ mcp: { servers: {} }, thinking: { models: {} }, reasoning: { replay: {} } });
    expect(issues).toHaveLength(3);
    expect(JSON.stringify(issues)).not.toContain('fake-pass');
  });
  it.each([
    [{ context: { apiKey: 'fake-pass' } }, 'context.apiKey', 'should be a number, not text; using the default'],
    [{ providers: { 'my-key': 'fake-pass' } }, 'providers.my-key', 'should be a table, not text; using the default'],
    [
      { mcp: { servers: { token: 'fake-pass' } } },
      'mcp.servers.token',
      'should be a table, not text; using the default',
    ],
    [{ thinking: { models: { apiKey: 'fake-pass' } } }, 'thinking.models.apiKey', 'is not a thinking level'],
    [{ maxSteps: 'fake-pass' }, 'maxSteps', 'should be a number, not text; using the default'],
  ])('names the setting and the type it needs, never the value: %j', (raw, path, message) => {
    const { issues } = check(raw);
    expect(issues).toEqual([{ path, message: expect.stringContaining(message) }]);
    expect(issues[0].message).not.toContain('fake-pass');
  });
  it('keeps a model in capitals with a value that fits, whatever words are in its name', () => {
    const kept = { context: { MONKEY_7B: 8192 }, thinking: { models: { MONKEY_7B: 'low' } } };
    expect(check(kept)).toEqual({ issues: [], cleaned: kept });
  });
  it('takes a setting in capitals for the setting, not for a variable to export', () => {
    const rules = ['run_command(git push*)'];
    const { issues } = check({
      HOST: 'http://h:1',
      models: { CODE: 'fake-model' },
      permissions: { DENY: rules, ASK: rules, ALLOW: rules },
      ui: { NOTIFYAFTER: 5 },
    });
    expect(issues.map((i) => [i.path, i.message])).toEqual(
      ['host', 'models.code', 'permissions.deny', 'permissions.ask', 'permissions.allow', 'ui.notifyAfter'].map(
        (is) => [is.replace(/[^.]+$/, (key) => key.toUpperCase()), `unknown setting — did you mean \`${is}\`?`],
      ),
    );
  });
  it('knows the finish gate, continue and stuck switches', () => {
    expect(check({ checks: { finishGate: true } }).issues).toEqual([]);
    expect(check({ checks: { finishGate: 'yes' } }).issues.map((i) => i.path)).toEqual(['checks.finishGate']);
    expect(check({ checks: { continueOnAnnounce: true } }).issues).toEqual([]);
    expect(check({ checks: { stuckNudge: true } }).issues).toEqual([]);
    expect(check({ checks: { stuckNudge: 1 } }).issues.map((i) => i.path)).toEqual(['checks.stuckNudge']);
    expect(check({ checks: { tryIt: true } }).issues).toEqual([]);
    expect(check({ checks: { tryIt: 'on' } }).issues.map((i) => i.path)).toEqual(['checks.tryIt']);
  });
  it('drops values of the wrong type so the default applies', () => {
    const { issues, cleaned } = check({ maxSteps: '30', ui: { fullscreen: 'yes' }, context: { m: '8k' } });
    expect(issues.map((i) => i.path)).toEqual(['maxSteps', 'ui.fullscreen', 'context.m']);
    expect(cleaned).toEqual({ ui: {}, context: {} });
  });
  it('drops an out-of-range number so the default applies, and says so', () => {
    const { issues, cleaned } = check({ maxSteps: 0, compaction: { trigger: 5, target: 0.4 } });
    expect(issues.map((i) => i.path)).toEqual(['maxSteps', 'compaction.trigger']);
    expect(issues[0].message).toBe('should be a number from 1 to 10000; using the default (30)');
    expect(cleaned).toEqual({ compaction: { target: 0.4 } });
  });
  it('holds the agent and housekeeping numbers to the limits the settings panel has', () => {
    expect(check({ escalateAfter: 20, telemetryDays: 3650, checkpointDays: 0 }).issues).toEqual([]);
    for (const bad of [-1, 21, 2.5]) {
      const { issues, cleaned } = check({ escalateAfter: bad });
      expect(issues.map((i) => i.path)).toEqual(['escalateAfter']);
      expect(cleaned, String(bad)).toEqual({});
    }
    for (const key of ['escalateAfter', 'telemetryDays', 'checkpointDays']) {
      const field = CONFIG_FIELDS.find((f) => f.key === key);
      expect([field?.min, field?.max], key).toEqual(RANGES[key]);
    }
  });
  it('never shortens how long something is kept: a bad number of days becomes the nearest one allowed', () => {
    // The default (90 or 30 days) would have housekeeping delete, at the next start, what the setting was keeping.
    const { issues, cleaned } = check({ telemetryDays: 5000, checkpointDays: 45.5 });
    expect(issues.map((i) => i.message)).toEqual([
      'should be a whole number from 0 to 3650; using 3650',
      'should be a whole number from 0 to 3650; using 46',
    ]);
    expect(cleaned).toEqual({ telemetryDays: 3650, checkpointDays: 46 });
    // Below 0 has always kept everything, as 0 does.
    expect(check({ telemetryDays: -1 }).cleaned).toEqual({ telemetryDays: 0 });
    expect(check({ checkpointDays: Number.POSITIVE_INFINITY }).cleaned).toEqual({ checkpointDays: 3650 });
    // So has a value that is no number: housekeeping deletes only what is older than it.
    const nan = check({ telemetryDays: Number.NaN, checkpointDays: Number.NaN });
    expect(nan.cleaned).toEqual({ telemetryDays: 0, checkpointDays: 0 });
    expect(nan.issues.map((i) => i.message)).toEqual(
      Array(2).fill('should be a whole number from 0 to 3650; using 0, which keeps everything'),
    );
  });
  it('checks enums, ranges and hooks', () => {
    const { issues, cleaned } = check({
      grounding: 'sometimes',
      compaction: { trigger: 5 },
      hooks: [{ event: 'Before', command: 'x' }, { event: 'Stop' }],
      reasoning: { replay: { m: 'keep' } },
    });
    expect(issues.map((i) => i.path)).toEqual([
      'grounding',
      'compaction.trigger',
      'hooks[0].event',
      'hooks[1]',
      'reasoning.replay.m',
    ]);
    expect(cleaned.grounding).toBeUndefined();
  });
  it('checks failClosed on hooks, and keeps a mistyped value on so the hook still fails closed', () => {
    const { issues, cleaned } = check({
      hooks: [
        { event: 'PreToolUse', command: 'a', failClosed: true },
        { event: 'PreToolUse', command: 'b', failClosed: 'yes' },
        { event: 'Stop', command: 'c', failClosed: true },
        { event: 'PreToolUse', command: 'd', failclosed: true },
      ],
    });
    expect(issues.map((i) => i.path)).toEqual(['hooks[1].failClosed', 'hooks[2].failClosed', 'hooks[3].failclosed']);
    expect(issues[0].message).toMatch(/true or false.*on/);
    expect(issues[1].message).toMatch(/only.*PreToolUse/);
    expect(issues[2].message).toContain('failClosed');
    expect((cleaned.hooks as Record<string, unknown>[])[1].failClosed).toBe('yes');
  });
  it('names a hook timeout that is not a number of seconds above 0', () => {
    const hook = (timeout: unknown) => ({ event: 'Stop', command: 'a', timeout });
    const { issues } = check({ hooks: [hook(30), hook(0.5), hook(0), hook(-1), hook('30'), hook(Number.NaN)] });
    expect(issues.map((i) => i.path)).toEqual([2, 3, 4, 5].map((n) => `hooks[${n}].timeout`));
    for (const { message } of issues)
      expect(message).toBe('should be a number of seconds above 0, such as 30; using the default (60)');
  });
  it.each([
    [{ grounding: 'fake' }, 'must be one of "off", "auto", "always"; using "auto"'],
    [{ maxSteps: 98765 }, 'should be a number from 1 to 10000; using the default (30)'],
    [{ maxSteps: Number.NaN }, 'should be a number from 1 to 10000; using the default (30)'],
    [{ local: { port: 98765 } }, 'should be a whole number from 1 to 65535; using the default (8080)'],
    [{ local: { port: 98.765 } }, 'should be a whole number from 1 to 65535; using the default (8080)'],
    [
      { compaction: { trigger: 0.98, target: 0.98765 } },
      'must be below compaction.trigger (0.78 by default); using the defaults',
    ],
    [{ voice: { engine: 'caramel', name: 'fake' } }, 'is not a Caramel-2 voice: use one of '],
    [{ voice: { engine: 'caramel', tone: 'fake' } }, 'is not a Caramel-2 tone: use one of '],
    [{ voice: { bestOf: 98 } }, 'should be a whole number from 1 to 4; using the default (1)'],
    [{ voice: { engine: 'say', rate: 9.8765 } }, 'is too slow: with engine = "say", rate is words per minute'],
  ])('says what may stand there, and not what does: %j', (raw, message) => {
    const { issues } = check(raw);
    expect(issues.map((i) => i.message)).toEqual([expect.stringContaining(message)]);
    expect(issues[0].message).toMatch(new RegExp(`^${message.slice(0, 12)}`));
    expect(issues[0].message).not.toMatch(/fake|9\D*8|NaN/);
  });
  it('shows no value of any setting, whatever it is given', () => {
    const wrong: unknown[] = ['fake-value', 987654.5, -987654.5, ['fake-value'], { fake: 'fake-value' }, true];
    const everywhere = (value: unknown, given: unknown): unknown => {
      const table = typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length;
      if (!table) return given;
      return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, everywhere(v, given)]));
    };
    const hook = { event: 'Stop', command: 'x' };
    for (const given of wrong) {
      const hooks = ['event', 'match', 'command', 'timeout', 'failClosed'].map((key) => ({ ...hook, [key]: given }));
      const { issues } = check({ ...(everywhere(DEFAULTS, given) as object), hooks });
      expect(issues.length).toBeGreaterThan(20);
      expect(issues.filter((i) => /fake-value|987/.test(i.message))).toEqual([]);
    }
  });
});

import { parse } from 'smol-toml';
import { explainTomlError } from '../src/config';

const tomlError = (src: string) => {
  try {
    parse(src);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('parsed');
};

describe('explainTomlError', () => {
  it('hides keys and explains shell syntax', () => {
    const key = 'sk-or-v1-' + 'a1b2c3d4'.repeat(8);
    const msg = explainTomlError(tomlError(`host = "x"\nOPENROUTER_API_KEY=${key}\n`));
    expect(msg).not.toContain(key);
    expect(msg).toContain('(line 2, `OPENROUTER_API_KEY = …`)');
    expect(msg).toContain('export OPENROUTER_API_KEY=…');
    expect(msg).toContain('apiKeyEnv = "OPENROUTER_API_KEY"');
  });
  it('explains unquoted strings', () => {
    expect(explainTomlError(tomlError('[models]\ncode = qwen3.5:4b\n'))).toContain('need quotes');
  });
  it('names the line at fault and what it sets, and no value of it or of the lines around it', () => {
    const msg = explainTomlError(tomlError('[a]\nGITHUB_TOKEN="fake-one"\nmode = quick\nDB_PASSWORD="fake-two"\n'));
    expect(msg).toBe(
      'Invalid TOML document: invalid value (line 3, `mode = …`)\n\nText values need quotes, e.g. model = "qwen3.5:4b".',
    );
  });
  it('reads line 9 too, whose number the parser pads', () => {
    const nine = (line: string) => explainTomlError(tomlError(`${'\n'.repeat(8)}${line}\n`));
    expect(nine('code = qwen3.5:4b')).toMatch(/\(line 9, `code = …`\)\n\nText values need quotes/);
    expect(nine('KEYS = ["fake-one",')).toBe('Invalid TOML document: invalid value (near line 9)');
  });
  it('says where to look when the line at fault is empty, so there is nothing to quote', () => {
    expect(explainTomlError(tomlError('KEYS = ["fake-one",\n'))).toBe(
      'Invalid TOML document: invalid value (near line 1)',
    );
  });
  it.each([
    ['DB_PASSWORD = fake-pass', 'line 1, `DB_PASSWORD = …`'],
    ['web.searxngUrl = https://u:fake-pass@h', 'line 1, `web.searxngUrl = …`'],
    ['env = { MODE = "x", GITHUB_TOKEN = "fake-pass" y }', 'line 1, `env = …`'],
    ['"Authorization" = "Bearer" fake-pass', 'line 1'],
    ['GITHUB_TOKEN: fake-pass', 'line 1'],
    ['mode == "fake-pass"', 'line 1'],
    // Something left open on the line before: the parser stops on the next one, which is fine in itself.
    ['args = ["a"\n"fake-pass",\n]', 'line 2'],
    ['mode = [1\nDATABASE_URL = "postgres://u:fake-pass@h/x"', 'line 2, `DATABASE_URL = …`'],
    // The last line of a private key: what is before the = is the key, not a name.
    ['pem = [\n"a"\nfakepass=\n]', 'line 3'],
  ])('shows no value from it: %s', (text, where) => {
    const msg = explainTomlError(tomlError(`${text}\n`));
    expect(msg.split('\n')[0]).toMatch(new RegExp(`\\(${where.replace(/[.$]/g, '\\$&')}\\)$`));
    expect(msg).not.toMatch(/fake-?pass/);
  });
});

import { type Config, parseConfigText } from '../src/config';

describe('parseConfigText', () => {
  it('skips shell-style lines with a warning that never shows the value', () => {
    const key = 'sk-or-v1-' + 'a1b2c3d4'.repeat(8);
    const { raw, skipped } = parseConfigText(
      `host = "http://x"\nOPENROUTER_API_KEY=${key}\nexport OTHER_KEY="y"\n[models]\ncode = "m"\n`,
    );
    expect(raw).toEqual({ host: 'http://x', models: { code: 'm' } });
    expect(skipped.map((s) => s.path)).toEqual(['line 2', 'line 3']);
    expect(JSON.stringify(skipped)).not.toContain(key);
    expect(skipped[0].message).toContain('export OPENROUTER_API_KEY=…');
    expect(skipped[0].message).toContain('the openrouter provider reads it from there');
    expect(skipped[1].message).not.toContain('provider reads');
  });
  it('keeps a line that is TOML, with or without spaces around the =', () => {
    const { raw, skipped } = parseConfigText(
      '[mcp.servers.gh]\ncommand = "gh-mcp"\n[mcp.servers.gh.env]\nGITHUB_TOKEN="abc"\nDEBUG=1\nOTHER = "x"\n',
    );
    expect(raw).toEqual({
      mcp: { servers: { gh: { command: 'gh-mcp', env: { GITHUB_TOKEN: 'abc', DEBUG: '1', OTHER: 'x' } } } },
    });
    expect(skipped).toEqual([]);
  });
  it('keeps the lines of a long string and of a list, also when another line is skipped', () => {
    const { raw, skipped } = parseConfigText('userName = """\nA=1\nB=two\n"""\nC=[\n"x",\n]\nexport D=4\n');
    expect(raw).toEqual({ userName: 'A=1\nB=two\n', C: ['x'] });
    expect(skipped.map((s) => s.path)).toEqual(['line 8']);
  });
  it("says to quote a variable of a server's env table, which an export would not reach", () => {
    const { raw, skipped } = parseConfigText(
      '[mcp.servers.gh]\ncommand = "gh-mcp"\n[mcp.servers.gh.env] # its token\nGITHUB_TOKEN=abc\nexport MODE="fast"\n',
    );
    expect(raw).toEqual({ mcp: { servers: { gh: { command: 'gh-mcp', env: {} } } } });
    expect(skipped).toEqual([
      { path: 'line 4', message: expect.stringContaining('Write GITHUB_TOKEN = "…" under [mcp.servers.gh.env]') },
      { path: 'line 5', message: expect.stringContaining('Write MODE = "…" under [mcp.servers.gh.env]') },
    ]);
  });
  it('gives a server text, flags and whole numbers as they are written', () => {
    const { raw, skipped } = parseConfigText(
      '[mcp.servers.a.env]\nT="1.10"\nOFF=false\nN = -40 # note\nZ=0\n[mcp.servers.b]\nheaders = { "X-Api-Version" = 2, W = "w" }\n',
    );
    expect(raw).toEqual({
      mcp: {
        servers: {
          a: { env: { T: '1.10', OFF: 'false', N: '-40', Z: '0' } },
          b: { headers: { 'X-Api-Version': '2', W: 'w' } },
        },
      },
    });
    expect(skipped).toEqual([]);
  });
  it.each([
    ['DATE', '2024-06-01'],
    ['AT', '2024-06-01T10:00:00Z'],
    ['VERSION', '1.10'],
    ['WHOLE', '3.0'],
    ['HEX', '0x1F'],
    ['LONG', '1_000'],
    ['EXP', '1e3'],
    ['PLUS', '+5'],
    ['INF', 'inf'],
    ['LIST', '["a", "b"]'],
    ['TABLE', '{ a = "b" }'],
  ])('asks for quotes around %s = %s, which the server would get written otherwise', (name, value) => {
    const { raw, skipped } = parseConfigText(`[mcp.servers.a.env]\nMODE = "x"\n${name} = ${value}\n`);
    expect(raw).toEqual({ mcp: { servers: { a: { env: { MODE: 'x' } } } } });
    expect(skipped).toEqual([
      { path: `mcp.servers.a.env.${name}`, message: expect.stringContaining(`in quotes: ${name} = "…"`) },
    ]);
    expect(skipped[0].message).not.toContain(value);
  });
  it('asks for quotes around a header’s date too', () => {
    const { raw, skipped } = parseConfigText('[mcp.servers.a]\nurl = "http://x"\nheaders."Api-Version" = 2024-06-01\n');
    expect(raw).toEqual({ mcp: { servers: { a: { url: 'http://x', headers: {} } } } });
    expect(skipped.map((s) => s.path)).toEqual(['mcp.servers.a.headers.Api-Version']);
  });
  it('says where a variable written beside a server’s settings belongs, without its value', () => {
    const { raw, skipped } = parseConfigText(
      '[mcp.servers.gh]\ncommand = "gh-mcp"\nGITHUB_TOKEN = "fake-one"\nDEBUG = 1\n[mcp.servers.gh.env]\nMODE = "x"\n',
    );
    expect(raw).toEqual({ mcp: { servers: { gh: { command: 'gh-mcp', env: { MODE: 'x' } } } } });
    expect(skipped).toEqual([
      {
        path: 'mcp.servers.gh.GITHUB_TOKEN',
        message:
          'is a variable, not a setting of the server — skipped. Write GITHUB_TOKEN = "…" under [mcp.servers.gh.env] to give it to the server.',
      },
      { path: 'mcp.servers.gh.DEBUG', message: expect.stringContaining('under [mcp.servers.gh.env]') },
    ]);
  });
  it.each([['command = "gh-mcp"'], ['url = "http://x"']])(
    'says both ways for one without quotes, which is read before the rest of the table: %s',
    (line) => {
      const { raw, skipped } = parseConfigText(`[mcp.servers.gh]\n${line}\nGITHUB_TOKEN=fake-one\n`);
      expect(Object.keys((raw as unknown as Config).mcp.servers.gh)).toHaveLength(1);
      expect(skipped).toEqual([
        {
          path: 'line 3',
          message:
            '`GITHUB_TOKEN=…` is shell syntax, not TOML — skipped. Write GITHUB_TOKEN = "…" under [mcp.servers.gh.env] to give it to the server. A server reached by url gets no variables: export GITHUB_TOKEN in your shell profile (e.g. ~/.zshrc) and use it under [mcp.servers.gh.headers], such as Authorization = "Bearer $GITHUB_TOKEN".',
        },
      ]);
    },
  );
  it('takes a server’s setting in capitals for the setting, not for a variable', () => {
    const { skipped } = parseConfigText(
      '[mcp.servers.gh]\nCOMMAND = "gh-mcp"\nENABLED = false\nTRUST = true\nPERMISSIONS = "quail"\nSANDBOX = false\n',
    );
    expect(skipped).toEqual(
      ['command', 'enabled', 'trust', 'permissions', 'sandbox'].map((key) => ({
        path: `mcp.servers.gh.${key.toUpperCase()}`,
        message: `unknown setting — did you mean \`mcp.servers.gh.${key}\`?`,
      })),
    );
  });
  it('names a header for a server reached by url, which gets no variables', () => {
    const { raw, skipped } = parseConfigText('[mcp.servers.gh]\nurl = "http://x"\nGITHUB_TOKEN = "fake-one"\n');
    expect(raw).toEqual({ mcp: { servers: { gh: { url: 'http://x' } } } });
    expect(skipped).toEqual([
      { path: 'mcp.servers.gh.GITHUB_TOKEN', message: expect.stringContaining('under [mcp.servers.gh.headers]') },
    ]);
    expect(skipped[0].message).toContain('$GITHUB_TOKEN');
    expect(skipped[0].message).not.toContain('fake-one');
  });
  it('says that a name is set twice when that is what is wrong', () => {
    const { raw, skipped } = parseConfigText('[mcp.servers.a.env]\nMODE="x"\nMODE="y"\n');
    expect(raw).toEqual({ mcp: { servers: { a: { env: { MODE: 'x' } } } } });
    expect(skipped).toEqual([{ path: 'line 3', message: '`MODE` is already set above — skipped. Keep one of them.' }]);
  });
  it('still rejects other syntax errors', () => {
    expect(() => parseConfigText('[models]\ncode = qwen3.5:4b\n')).toThrow();
  });
});

describe('validateConfig compaction thresholds', () => {
  it('reports a target at or above the trigger and falls back to the defaults for both', () => {
    const { issues, cleaned } = check({ compaction: { trigger: 0.3, target: 0.35 } });
    expect(issues.map((i) => i.path)).toEqual(['compaction.target']);
    expect(issues[0].message).toBe('must be below compaction.trigger (0.78 by default); using the defaults');
    expect(cleaned).toEqual({ compaction: {} });
  });
  it('reports a trigger that is not above the default target', () => {
    const { issues, cleaned } = check({ compaction: { trigger: 0.3 } });
    expect(issues.map((i) => i.path)).toEqual(['compaction.trigger']);
    expect(issues[0].message).toBe('must be above compaction.target (0.35); using the default (0.78)');
    expect(cleaned).toEqual({ compaction: {} });
  });
  it('accepts a target below its trigger', () => {
    expect(check({ compaction: { trigger: 0.9, target: 0.5 } }).issues).toEqual([]);
  });
  it('reports a negative or fractional cooldownSteps and drops it so the default applies', () => {
    const negative = check({ compaction: { cooldownSteps: -2 } });
    expect(negative.issues.map((i) => i.path)).toEqual(['compaction.cooldownSteps']);
    expect(negative.cleaned).toEqual({ compaction: {} });
    const fractional = check({ compaction: { cooldownSteps: 2.5 } });
    expect(fractional.issues.map((i) => i.path)).toEqual(['compaction.cooldownSteps']);
    expect(fractional.cleaned).toEqual({ compaction: {} });
  });
  it('accepts cooldownSteps of 0 and of 10', () => {
    expect(check({ compaction: { cooldownSteps: 0 } }).issues).toEqual([]);
    expect(check({ compaction: { cooldownSteps: 10 } }).issues).toEqual([]);
  });
});

describe('validateConfig hook match', () => {
  const matchIssues = (match: unknown) =>
    check({ hooks: [{ event: 'PreToolUse', match, command: 'x' }] }).issues.filter((i) => i.path.endsWith('.match'));

  it('flags a match that is not a valid regular expression', () => {
    const issues = matchIssues('run_(');
    expect(issues.map((i) => i.path)).toEqual(['hooks[0].match']);
    expect(issues[0].message).toBe(
      'is not a valid regular expression (Unterminated group), so the hook applies to every tool',
    );
  });
  it('flags a glob and says how the regex is written', () => {
    const issues = matchIssues('fake_*');
    expect(issues.map((i) => i.path)).toEqual(['hooks[0].match']);
    expect(issues[0].message).toBe(
      'looks like a glob; hook matches are regular expressions, so write `.*` for each `*`',
    );
  });
  it('flags a match that is no text, which can leave the hook without a tool', () => {
    for (const match of [['fake_file', 'write_file'], 5, true])
      expect(matchIssues(match).map((i) => i.message)).toEqual([
        'should be text, such as "edit_file|write_file"; as it is, the hook can miss the tools you mean',
      ]);
  });
  it('accepts normal regexes', () => {
    expect(matchIssues('write_file|edit_file')).toEqual([]);
    expect(matchIssues('mcp_.*')).toEqual([]);
  });
});

describe("the assistant's settings", () => {
  const HOURS = 'should be two different times from 0:00 to 23:59, such as "22:00-7:30", or empty for none';
  const TIMES = 'should be times from 0:00 to 23:59, such as "8:00, 18:00", or empty for none';

  it.each(['22:00-7:30', ' 8:05 - 9:00 ', '22:00–7:30', '0:00-23:59', ''])('takes quiet hours of %j', (quietHours) => {
    expect(check({ assistant: { quietHours } })).toEqual({ issues: [], cleaned: { assistant: { quietHours } } });
  });
  it.each(['22:00', '22:00-24:00', '22-7', '10pm-7am', '7:30-7:30', '22:00-7:30-8:00', 'daily 22:00-7:30', '-'])(
    'reports quiet hours of %j, and the default holds',
    (quietHours) => {
      const { issues, cleaned } = check({ assistant: { on: true, quietHours } });
      expect(issues).toEqual([{ path: 'assistant.quietHours', message: `${HOURS}; using the default ("22:00-7:30")` }]);
      expect(cleaned).toEqual({ assistant: { on: true } });
    },
  );
  it.each(['8:00, 18:00', '08:00,18:00', '12:00', ''])('takes summaries at %j', (digests) => {
    expect(check({ assistant: { digests } }).issues).toEqual([]);
  });
  it.each(['8:00 18:00', '8:00,', '25:00', 'noon', 'hourly', '8:00, weekdays 18:00'])(
    'reports summaries at %j, and the default holds',
    (digests) => {
      const { issues, cleaned } = check({ assistant: { digests } });
      expect(issues).toEqual([{ path: 'assistant.digests', message: `${TIMES}; using the default ("8:00, 18:00")` }]);
      expect(cleaned).toEqual({ assistant: {} });
    },
  );
  it('reports a way to travel it does not know, and money outside the limits', () => {
    const { issues, cleaned } = check({ assistant: { travelBy: 'train', spendPerDay: -1 } });
    expect(issues.map((i) => i.path)).toEqual(['assistant.travelBy', 'assistant.spendPerDay']);
    expect(issues[0].message).toBe('must be one of "off", "car", "bike", "foot"; using "off"');
    expect(cleaned).toEqual({ assistant: {} });
  });

  it('are in `quail doctor` when they cannot be read', () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), '[assistant]\nquietHours = "at night"\ndigests = "noon"\n');
    const config = readConfig(configPath());
    expect(config.assistant).toEqual(DEFAULTS.assistant);
    const [shown] = configChecks(config, 'terminal');
    expect(shown.status).toBe('warn');
    expect(shown.detail).toContain(`assistant.quietHours ${HOURS}`);
    expect(shown.detail).toContain(`assistant.digests ${TIMES}`);
  });

  it('share nothing where a switch cannot be read, though the calendar is shared by default', () => {
    for (const calendar of ['off', 0, []]) {
      const { issues, cleaned } = check({ share: { calendar } });
      expect(issues).toEqual([{ path: 'share.calendar', message: 'should be true or false; using false' }]);
      expect(cleaned).toEqual({ share: { calendar: false } });
    }
    const { issues, cleaned } = check({ share: false });
    expect(issues).toEqual([{ path: 'share', message: 'should be a table, [share]; nothing is shared' }]);
    expect(cleaned).toEqual({ share: { calendar: false, mail: false, toolPictures: false } });
  });

  /** What a hosted model may be sent when this is config.toml, and what quail says of the file. */
  const sharedBy = (text: string) => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), text);
    const config = readConfig(configPath());
    return { kinds: sharedKinds(config), said: (config.configIssues ?? []).map((i) => `${i.path} ${i.message}`) };
  };

  it.each(['Calendar = false', 'calender = false', 'CALENDAR = "off"', 'CALENDER = "off"', 'Calendar = true'])(
    'share no calendar where the name of its switch is mistyped: %s',
    (line) => {
      const { kinds, said } = sharedBy(`[share]\n${line}\n`);
      expect(kinds).toEqual(['memory']);
      expect(said).toEqual([
        `share.${line.split(' ')[0]} unknown setting — did you mean \`share.calendar\`? Off until that is fixed: share.calendar`,
      ]);
    },
  );
  it.each(['[Share]\ncalendar = false', '[shares]\ncalendar = false', 'SHARE = "off"'])(
    'share nothing where the name of the table is mistyped: %j',
    (text) => {
      const { kinds, said } = sharedBy(`${text}\n`);
      expect(kinds).toEqual(['memory']);
      expect(said).toEqual([
        `${/\w+/.exec(text)} unknown setting — did you mean \`share\`? Off until that is fixed: share.calendar, share.mail, share.toolPictures`,
      ]);
    },
  );
  it('share what a switch with its right name says, whatever stands beside it', () => {
    const both = sharedBy('[share]\nCalendar = false\ncalendar = true\n');
    expect(both.kinds).toEqual(['calendar', 'memory']);
    expect(both.said).toEqual(['share.Calendar unknown setting — did you mean `share.calendar`?']);
    for (const text of ['[share]\nmail = true\n[Share]\ncalendar = false\n', '[Share]\n[share]\nmail = true\n']) {
      const { kinds, said } = sharedBy(text);
      expect(kinds, text).toEqual(['mail', 'memory']);
      expect(said).toEqual([
        'Share unknown setting — did you mean `share`? Off until that is fixed: share.calendar, share.toolPictures',
      ]);
    }
    // Whichever comes first, a `share` that can't be read shares nothing.
    for (const text of ['share = "off"\n[Share]\ncalendar = true\n', 'Share = true\nshare = "off"\n'])
      expect(sharedBy(text).kinds, text).toEqual(['memory']);
  });
  it('leave sharing as it is for a name that is near none of its switches, or in another table', () => {
    for (const text of ['[share]\nmessages = true\n', '[sources]\nCalendar = false\n'])
      expect(sharedBy(text).kinds, text).toEqual(['calendar', 'memory']);
  });

  it("are the owner's alone: a project's file sets none of them, and is told so", () => {
    const cwd = realTempDir('assistant-project');
    mkdirSync(join(cwd, '.quail'));
    const text =
      '[assistant]\non = true\n[sources]\nmail = true\n[share]\nmail = true\n[mail]\nsmtp = "smtp.example.com:465"\n[models]\nassistant = "openrouter/x/y"\n';
    writeFileSync(join(cwd, '.quail', 'settings.toml'), text);
    trustProject(cwd);
    const config = structuredClone(DEFAULTS);
    const settings = loadSettings(config, cwd);
    expect(settings.projectFile).toBeDefined();
    expect(config).toEqual(DEFAULTS);
    expect(projectProblem(settings)).toMatch(/assistant \(line 1\).*only in your own config\.toml/);
  });
});

describe('sharedKinds', () => {
  const shared = (share: Record<string, unknown>) =>
    sharedKinds({ ...DEFAULTS, share: { ...DEFAULTS.share, ...share } });

  it('has the switches that are on, and always memory', () => {
    expect(sharedKinds(DEFAULTS)).toEqual(['calendar', 'memory']);
    expect(shared({ calendar: false })).toEqual(['memory']);
    expect(shared({ mail: true })).toEqual(['calendar', 'mail', 'memory']);
  });
  it('leaves out a kind that has no switch yet, whatever config.toml says, and one that is not exactly on', () => {
    expect(shared({ messages: true, other: true, files: true })).toEqual(['calendar', 'memory']);
    expect(shared({ mail: 'yes', memory: false })).toEqual(['calendar', 'memory']);
  });
});

describe('quietAt', () => {
  const quiet = (quietHours: string, at: Date) =>
    quietAt({ ...DEFAULTS, assistant: { ...DEFAULTS.assistant, quietHours } }, at.getTime());
  const on = (hour: number, minute = 0) => new Date(2026, 11, 28, hour, minute);

  it('is true from the first minute to the one before the last, over midnight', () => {
    const times = [on(21, 59), on(22), on(23, 59), on(0), on(7, 29), on(7, 30), on(12)];
    expect(times.map((at) => quiet('22:00-7:30', at))).toEqual([false, true, true, true, true, false, false]);
  });
  it('is true between two times of one day', () => {
    const times = [on(12, 59), on(13), on(14, 29), on(14, 30), on(0)];
    expect(times.map((at) => quiet('13:00-14:30', at))).toEqual([false, true, true, false, false]);
  });
  it('is never true when they are empty, and goes by the default when they cannot be read', () => {
    for (let hour = 0; hour < 24; hour++) expect(quiet('', on(hour)), `${hour}`).toBe(false);
    expect([on(21), on(23)].map((at) => quiet('at night', at))).toEqual([false, true]);
  });

  describe('on a day the clocks change', () => {
    beforeEach(() => vi.stubEnv('TZ', 'Europe/Stockholm'));
    afterEach(() => vi.unstubAllEnvs());
    const utc = (text: string) => new Date(`${text}:00Z`);

    it('ends when the clock says so, not after so many hours', () => {
      // 2026-03-29: 2:00 becomes 3:00. 2026-10-25: 3:00 becomes 2:00.
      expect(quiet('22:00-7:30', utc('2026-03-28T21:00'))).toBe(true);
      expect(quiet('22:00-7:30', utc('2026-03-29T05:29'))).toBe(true);
      expect(quiet('22:00-7:30', utc('2026-03-29T05:30'))).toBe(false);
      expect(quiet('22:00-7:30', utc('2026-10-24T20:00'))).toBe(true);
      expect(quiet('22:00-7:30', utc('2026-10-25T06:29'))).toBe(true);
      expect(quiet('22:00-7:30', utc('2026-10-25T06:30'))).toBe(false);
    });
    it('is over when their end is in the hour that is left out', () => {
      expect(quiet('23:00-2:30', utc('2026-03-29T00:59'))).toBe(true);
      expect(quiet('23:00-2:30', utc('2026-03-29T01:00'))).toBe(false);
    });
  });
});

describe('digestTimes', () => {
  const times = (digests: string) => digestTimes({ ...DEFAULTS, assistant: { ...DEFAULTS.assistant, digests } });

  it('has each time once, in the order of the day, written one way', () => {
    expect(digestTimes(DEFAULTS)).toEqual(['8:00', '18:00']);
    expect(times(' 18:05 ,08:00,8:00, 0:00')).toEqual(['0:00', '8:00', '18:05']);
  });
  it('is empty for none, and the default when it cannot be read', () => {
    expect(times('')).toEqual([]);
    expect(times('  ')).toEqual([]);
    expect(times('noon')).toEqual(['8:00', '18:00']);
  });
});
