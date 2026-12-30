import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { DEFAULTS } from '../src/config';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { forgetThinkMarks, rememberAlwaysThinks } from '../src/llm/client';
import { openRouterModels } from '../src/llm/openrouter';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { type BarState, barState, statusGroups } from '../src/ui/statusbar';

/** /think takes off, low, medium, high or on, remembers the level per model, and the status bar shows it. */

const LOCAL = 'lvl/ornith:q4';
const HOSTED = 'openrouter/anthropic/claude-sonnet-5.5';
let dir: string;
let configFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qthink-'));
  configFile = join(dir, 'config.toml');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  setProviders({
    ...DEFAULT_PROVIDERS,
    lvl: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:1/v1' },
    mlx: { baseUrl: 'http://127.0.0.1:2/v1' },
  });
  forgetThinkMarks();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  forgetThinkMarks();
  vi.unstubAllEnvs();
});

function setup(model: string, think: Session['think'] = false, codeThink = false) {
  const config = structuredClone(DEFAULTS);
  config.think.code = codeThink;
  const s = { id: 's', cwd: dir, mode: 'code', think, config, model } as unknown as Session;
  const notices: [string, string | undefined][] = [];
  const host = { session: () => s, busy: () => false, notice: (t: string, tone?: string) => notices.push([t, tone]) };
  const run = (line: string) => runCommand(host as unknown as CommandHost, line);
  return { s, notices, run };
}

const saved = () =>
  (parse(readFileSync(configFile, 'utf8')) as { thinking: { models: Record<string, string> } }).thinking.models;

describe('/think with a level', () => {
  it('sets low on a llama-server model and saves it for that model', async () => {
    const { s, notices, run } = setup(LOCAL);
    await run('/think low');
    expect(s.think).toBe('low');
    expect(notices).toEqual([[`Thinking: low (saved for ${LOCAL})`, 'ok']]);
    expect(saved()[LOCAL]).toBe('low');
    expect(s.config.thinking.models[LOCAL]).toBe('low');
  });

  it('saves off too', async () => {
    const { s, run } = setup(LOCAL, 'high');
    await run('/think off');
    expect(s.think).toBe(false);
    expect(saved()[LOCAL]).toBe('off');
  });

  it('says so, and changes nothing, when already at the level', async () => {
    const { notices, run } = setup(LOCAL, 'medium');
    await run('/think medium');
    expect(notices).toEqual([['Thinking is already medium', 'info']]);
    expect(existsSync(configFile)).toBe(false);
  });

  it('refuses off on a model that always thinks', async () => {
    rememberAlwaysThinks(HOSTED);
    const { s, notices, run } = setup(HOSTED, 'low');
    await run('/think off');
    expect(s.think).toBe('low');
    expect(notices).toEqual([[`${HOSTED} always thinks: choose low, medium or high`, 'warn']]);
    expect(existsSync(configFile)).toBe(false);
  });

  it('lists what an off/on model takes, calling high "on"', async () => {
    const { s, notices, run } = setup('mlx/plain');
    await run('/think medium');
    expect(s.think).toBe(false);
    expect(notices).toEqual([['mlx/plain takes off, on', 'warn']]);
  });

  it('shows high as on for an off/on model', async () => {
    const { s, notices, run } = setup('mlx/plain');
    await run('/think high');
    expect(s.think).toBe('high');
    expect(notices[0]).toEqual(['Thinking: on (saved for mlx/plain)', 'ok']);
  });

  it('answers a word that is not a level with the usage line', async () => {
    const { s, notices, run } = setup(LOCAL);
    await run('/think nonsense');
    expect(s.think).toBe(false);
    expect(notices).toEqual([['Usage: /think [off|low|medium|high|on]', 'warn']]);
  });

  it('keeps the level for this conversation and reports an error when the save fails', async () => {
    writeFileSync(configFile, '[thinking]\nmodels = { a = "low" }\n');
    const { s, notices, run } = setup(LOCAL);
    await run('/think low');
    expect(s.think).toBe('low');
    expect(notices).toHaveLength(1);
    expect(notices[0][1]).toBe('error');
    expect(notices[0][0]).toContain(configFile);
  });
});

describe('/think on and bare /think', () => {
  it('on goes to the mode starting level as a level string', async () => {
    const { s, run } = setup(LOCAL, false, true);
    await run('/think on');
    expect(s.think).toBe('high');
    const hosted = setup(HOSTED, false, true);
    await hosted.run('/think on');
    expect(hosted.s.think).toBe('medium');
  });

  it('on is high when the starting level is off', async () => {
    const { s, run } = setup(LOCAL, false, false);
    await run('/think on');
    expect(s.think).toBe('high');
  });

  it('on for a model that always thinks stays within what it offers', async () => {
    rememberAlwaysThinks(HOSTED);
    const { s, run } = setup(HOSTED, 'low', true);
    await run('/think on');
    expect(s.think).toBe('medium');
  });

  it('says a model offered only off has no thinking to turn on, for on and a bare /think', async () => {
    const data = [{ id: 'a/plain', supported_parameters: ['tools'] }];
    await openRouterModels({ fetchImpl: (async () => new Response(JSON.stringify({ data }))) as typeof fetch });
    for (const line of ['/think on', '/think']) {
      const { s, notices, run } = setup('openrouter/a/plain');
      await run(line);
      expect(s.think, line).toBe(false);
      expect(notices, line).toEqual([['openrouter/a/plain has no thinking to turn on', 'warn']]);
    }
    const off = setup('openrouter/a/plain');
    await off.run('/think off');
    expect(off.notices).toEqual([['Thinking is already off', 'info']]);
    expect(existsSync(configFile)).toBe(false);
  });

  it('a bare /think toggles between off and the starting level', async () => {
    const { s, run } = setup(LOCAL, false, true);
    await run('/think');
    expect(s.think).toBe('high');
    await run('/think');
    expect(s.think).toBe(false);
    expect(saved()[LOCAL]).toBe('off');
  });
});

describe('the status bar badge', () => {
  const badge = (think: BarState['think']) => {
    const base: BarState = { model: 'm', think, ctxPct: 0, tokens: 0, jobs: 0, untrusted: false, netAsks: false };
    return statusGroups(base)[0]
      .find((g) => g.key === 'think')
      ?.segs.map((x) => x.text)
      .join('');
  };
  it.each([
    ['low', '✻ think low'],
    ['medium', '✻ think medium'],
    ['high', '✻ think'],
    [true, '✻ think'],
    [false, 'no think'],
  ] as const)('shows %s as "%s"', (think, text) => {
    expect(badge(think)).toBe(text);
  });
  it('keeps the level the session holds', () => {
    const s = {
      mode: 'code',
      model: 'm',
      think: 'low',
      plan: [],
      grounding: 'off',
      perf: { requests: 0, promptTokens: 0, decodeTokens: 0 },
      settings: {},
      egress: {},
      privateTaint: () => undefined,
      config: structuredClone(DEFAULTS),
    } as unknown as Session;
    const state = barState(s, { ctxPct: 0, modelReady: true, frame: 0, header: true });
    expect(state.think).toBe('low');
  });
});
