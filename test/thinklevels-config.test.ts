import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session } from '../src/agent/session';
import { type Config, DEFAULTS, loadConfig } from '../src/config';
import { saveThinkLevel, setTomlValue } from '../src/config/edit';
import type { CommandContext } from '../src/interaction/slash/host';
import { cmdModel } from '../src/interaction/slash/model';
import { forgetThinkMarks, rememberAlwaysThinks } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { clampLevel, startingLevel, type ThinkLevel, thinkOf } from '../src/llm/thinklevels';

/** The level a model starts at, how a saved level is written to config.toml, and how it follows a model switch. */

const LOCAL = 'lvl/ornith:q4';
const HOSTED = 'openrouter/anthropic/claude-sonnet-5.5';
let dir: string;

function config(over: Partial<Config> = {}): Config {
  return { ...structuredClone(DEFAULTS), ...over };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qtl-'));
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  setProviders({ ...DEFAULT_PROVIDERS, lvl: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:1/v1' } });
  forgetThinkMarks();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  forgetThinkMarks();
  vi.unstubAllEnvs();
});

describe('saveThinkLevel', () => {
  it.each([HOSTED, 'local/ornith:q4', 'plain-model_1'])('writes %s as a key that reads back', (model) => {
    const path = join(dir, 'config.toml');
    saveThinkLevel(path, model, 'low');
    const parsed = parse(readFileSync(path, 'utf8')) as { thinking: { models: Record<string, string> } };
    expect(parsed.thinking.models[model]).toBe('low');
  });

  it('quotes a key with slashes, colons or dots, and leaves a bare key bare', () => {
    const path = join(dir, 'config.toml');
    saveThinkLevel(path, HOSTED, 'high');
    saveThinkLevel(path, 'plain-model_1', 'off');
    const text = readFileSync(path, 'utf8');
    expect(text).toContain(`"${HOSTED}" = "high"`);
    expect(text).toContain('plain-model_1 = "off"');
  });

  it('replaces the line on a second save of the same model', () => {
    const path = join(dir, 'config.toml');
    saveThinkLevel(path, HOSTED, 'low');
    saveThinkLevel(path, HOSTED, 'medium');
    const text = readFileSync(path, 'utf8');
    expect(text.match(/claude-sonnet-5\.5/g)).toHaveLength(1);
    expect(parse(text)).toEqual({ thinking: { models: { [HOSTED]: 'medium' } } });
  });

  it('keeps an existing [thinking] policy and other models', () => {
    const path = join(dir, 'config.toml');
    writeFileSync(path, '[thinking]\npolicy = "fixed"   # always\n');
    saveThinkLevel(path, LOCAL, 'low');
    saveThinkLevel(path, HOSTED, 'high');
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('policy = "fixed"   # always');
    expect(parse(text)).toEqual({ thinking: { policy: 'fixed', models: { [LOCAL]: 'low', [HOSTED]: 'high' } } });
  });

  it('refuses a file that already holds thinking.models as an inline table, and writes nothing', () => {
    const path = join(dir, 'config.toml');
    const text = '[thinking]\nmodels = { a = "low" }\n';
    writeFileSync(path, text);
    expect(() => saveThinkLevel(path, LOCAL, 'low')).toThrow(/by hand/);
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('still edits plain tables as before', () => {
    expect(setTomlValue('[ui]\nmouse = true\n', 'ui', 'mouse', false)).toBe('[ui]\nmouse = false\n');
  });
});

describe('loading [thinking.models]', () => {
  it('keeps valid levels and drops a hand-edited one, with a note', () => {
    writeFileSync(
      join(dir, 'config.toml'),
      `[thinking.models]\n"${LOCAL}" = "low"\n"other/model" = "max"\n"third/model" = true\n`,
    );
    const c = loadConfig();
    expect(c.thinking.models).toEqual({ [LOCAL]: 'low' });
    const why = 'not a thinking level (off, low, medium or high); ignored, so that model starts from [think]';
    expect(c.configIssues).toEqual(
      expect.arrayContaining([
        { path: 'thinking.models.other/model', message: `is "max" — ${why}` },
        { path: 'thinking.models.third/model', message: `is true — ${why}` },
      ]),
    );
  });
});

describe('clampLevel', () => {
  it('takes the nearest offered level, ties going lower', () => {
    expect(clampLevel('off', ['low', 'medium', 'high'])).toBe('low');
    expect(clampLevel('medium', ['off', 'high'])).toBe('high');
    expect(clampLevel('high', ['off', 'low'])).toBe('low');
    expect(clampLevel('medium', ['off', 'low', 'medium', 'high'])).toBe('medium');
    expect(clampLevel('low', ['off', 'high'])).toBe('off');
  });
  it('leaves the level alone when nothing is offered', () => {
    expect(clampLevel('low', [])).toBe('low');
  });
});

describe('startingLevel', () => {
  const withThink = (code: boolean, chat = false, models: Record<string, ThinkLevel> = {}) => {
    const c = config();
    c.think = { ask: false, chat, code, work: code };
    c.thinking = { policy: 'router', models };
    return c;
  };

  it('uses the saved level', () => {
    expect(startingLevel(withThink(true, false, { [LOCAL]: 'low' }), LOCAL, 'code')).toBe('low');
  });
  it('falls back to the mode: on is high for a local model and medium for a hosted one', () => {
    expect(startingLevel(withThink(true), LOCAL, 'code')).toBe('high');
    expect(startingLevel(withThink(true), HOSTED, 'code')).toBe('medium');
  });
  it('starts off when the mode has thinking off', () => {
    expect(startingLevel(withThink(true, false), LOCAL, 'chat')).toBe('off');
  });
  it('ignores a saved value that is not a level', () => {
    const c = withThink(true, false, { [LOCAL]: 'max' as ThinkLevel });
    expect(startingLevel(c, LOCAL, 'code')).toBe('high');
  });
  it('moves a saved off up to the lowest level when the model always thinks', () => {
    rememberAlwaysThinks(HOSTED);
    expect(startingLevel(withThink(true, false, { [HOSTED]: 'off' }), HOSTED, 'code')).toBe('low');
  });
});

describe('a session', () => {
  const make = (c: Config, model: string, mode: 'code' | 'chat' = 'code') =>
    new Session({ config: c, mode, cwd: dir, model, tools: [], systemPrompt: () => 'x' });

  it('starts at the model’s starting level', () => {
    const c = config();
    c.thinking.models[LOCAL] = 'medium';
    expect(make(c, LOCAL).think).toBe(thinkOf('medium'));
    expect(make(config(), LOCAL).think).toBe('high');
    expect(make(config(), LOCAL, 'chat').think).toBe(false);
  });

  it('switching model takes that model’s saved level', async () => {
    const c = config();
    c.thinking.models['lvl/other'] = 'low';
    const s = make(c, LOCAL);
    // The host offers the model, so /model's check that a name exists lets the switch through.
    const host = {
      session: () => s,
      busy: () => false,
      refresh: () => {},
      notice: () => {},
      offeredModels: async () => ({ ids: ['lvl/other'], incomplete: false }),
    } as unknown as CommandContext['host'];
    await cmdModel({ host, arg: 'lvl/other' } as CommandContext);
    expect(s.model).toBe('lvl/other');
    expect(s.think).toBe('low');
  });
});
