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
      mcp: { servers: { gh: { command: 'gh-mcp', env: { GITHUB_TOKEN: 'abc', DEBUG: 1, OTHER: 'x' } } } },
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
