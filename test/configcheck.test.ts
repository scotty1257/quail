import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { validateConfig } from '../src/config/check';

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
    expect(issues[0].message).toBe('0 is outside 1–10000; using the default (30)');
    expect(cleaned).toEqual({ compaction: { target: 0.4 } });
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
    expect(issues[0].message).toBe('is 0; write how many seconds the hook may run, such as 30. Using the default (60)');
    expect(issues[2].message).toContain('is "30"');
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
    expect(msg).toContain('(hidden)');
    expect(msg).toContain('export OPENROUTER_API_KEY=…');
    expect(msg).toContain('apiKeyEnv = "OPENROUTER_API_KEY"');
  });
  it('explains unquoted strings', () => {
    expect(explainTomlError(tomlError('[models]\ncode = qwen3.5:4b\n'))).toContain('need quotes');
  });
  it('quotes only the line at fault, not the ones around it', () => {
    const msg = explainTomlError(tomlError('[a]\nGITHUB_TOKEN="fake-one"\nmode = quick\nDB_PASSWORD="fake-two"\n'));
    expect(msg).toMatch(/^Invalid TOML document: invalid value\n\n3: {2}mode = quick\n +\^\n\nText values need quotes/);
    expect(msg).not.toContain('fake-');
  });
  it('reads line 9 too, whose number the parser pads', () => {
    const nine = (line: string) => explainTomlError(tomlError(`${'\n'.repeat(8)}${line}\n`));
    expect(nine('code = qwen3.5:4b')).toContain('need quotes');
    expect(nine('KEYS = ["fake-one",')).toBe('Invalid TOML document: invalid value (near line 9)');
  });
  it('says where to look when the line at fault is empty, so there is nothing to quote', () => {
    expect(explainTomlError(tomlError('KEYS = ["fake-one",\n'))).toBe(
      'Invalid TOML document: invalid value (near line 1)',
    );
  });
  it.each([
    ['DB_PASSWORD = fake-pass'],
    ['apiKey = fake-pass'],
    ['"Authorization" = "Bearer" fake-pass'],
    ['env = { MODE = "x", GITHUB_TOKEN = "fake-pass" y }'],
    ['GITHUB_TOKEN: fake-pass'],
    ['args = ["--token", "fake-pass" "x"]'],
  ])('hides the value of a secret on it: %s', (line) => {
    const msg = explainTomlError(tomlError(`${line}\n`));
    expect(msg).not.toContain('fake-pass');
    expect(msg).toMatch(/^1: .*…\(hidden\)$/m);
  });
});

import { parseConfigText } from '../src/config';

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
      { path: 'line 4', message: expect.stringContaining('Write GITHUB_TOKEN = "…"') },
      { path: 'line 5', message: expect.stringContaining('Write MODE = "…"') },
    ]);
    expect(JSON.stringify(skipped)).not.toContain('shell profile');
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
  it('says so for one without quotes too, which is not TOML', () => {
    const { raw, skipped } = parseConfigText('[mcp.servers.gh]\ncommand = "gh-mcp"\nGITHUB_TOKEN=fake-one\n');
    expect(raw).toEqual({ mcp: { servers: { gh: { command: 'gh-mcp' } } } });
    expect(skipped.map((s) => s.path)).toEqual(['line 3']);
    expect(skipped[0].message).toContain(
      'Write GITHUB_TOKEN = "…" under [mcp.servers.gh.env] to give it to the server.',
    );
    expect(skipped[0].message).not.toContain('shell profile');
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
    expect(issues[0].message).toBe('must be below compaction.trigger (0.3); using the defaults');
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
  const matchIssues = (match: string) =>
    check({ hooks: [{ event: 'PreToolUse', match, command: 'x' }] }).issues.filter((i) => i.path.endsWith('.match'));

  it('flags a match that is not a valid regular expression', () => {
    const issues = matchIssues('run_(');
    expect(issues.map((i) => i.path)).toEqual(['hooks[0].match']);
    expect(issues[0].message).toContain('regular expression');
    expect(issues[0].message).toContain('every tool');
  });
  it('flags a glob and suggests the regex', () => {
    const issues = matchIssues('write_*');
    expect(issues.map((i) => i.path)).toEqual(['hooks[0].match']);
    expect(issues[0].message).toContain('write_.*');
  });
  it('accepts normal regexes', () => {
    expect(matchIssues('write_file|edit_file')).toEqual([]);
    expect(matchIssues('mcp_.*')).toEqual([]);
  });
});
