import { renderToString } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { displayWidth } from '../src/ui/graphemes';
import { TurnStatus, type TurnStatusState } from '../src/ui/turn';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { fullscreenApp, until } from './fullscreen-app';
import { tempDir } from './helpers';

/* The terminal's busy line while the model reads a long prompt: the bar in place of the bird word, always on one row. */

afterEach(() => vi.unstubAllEnvs());

const status = (over: Partial<TurnStatusState> = {}): TurnStatusState => ({
  phase: 'waiting',
  verbSeed: 0,
  turnStart: Date.now() - 12_500,
  turnOut: { tokens: 0, tools: 0 },
  reading: { processed: 11_300, total: 18_400 },
  ...over,
});
const shown = (width: number, over: Partial<TurnStatusState> = {}) =>
  renderToString(
    createElement(TurnStatus, {
      busy: true,
      waiting: false,
      plan: [],
      planRows: 0,
      frame: 0,
      width,
      status: status(over),
    }),
    { columns: width },
  )
    .replace(/\x1b\[[0-9;]*m/g, '')
    .trim();
const bar = (line: string) => /━*─*(?= )/.exec(line.slice(line.indexOf('conversation') + 13))?.[0] ?? '';

describe('the busy line while the model reads', () => {
  it('says what is read, draws how far, and counts it, with the rest of the line as it was', () => {
    const line = shown(120, { turnOut: { tokens: 1234, tools: 2 } });
    expect(line).toMatch(
      /^\S Reading the conversation ━+─+ 11\.3k of 18\.4k tokens \(12s · ↓ 1\.2k tokens · 2 tools · esc to interrupt\)$/,
    );
    const filled = bar(line).replaceAll('─', '').length;
    expect(filled / bar(line).length).toBeCloseTo(11.3 / 18.4, 1);
  });

  it('starts empty and ends full, and never says more', () => {
    expect(bar(shown(120, { reading: { processed: 0, total: 6000 } }))).toMatch(/^─+$/);
    expect(bar(shown(120, { reading: { processed: 5990, total: 6000 } }))).toMatch(/^━+─$/);
    expect(bar(shown(120, { reading: { processed: 6000, total: 6000 } }))).toMatch(/^━+$/);
  });

  it('has its bar and its way out in a terminal of 80 columns, also after a minute', () => {
    for (const turnStart of [Date.now() - 12_500, Date.now() - 70_500]) {
      const line = shown(77, { turnStart, turnOut: { tokens: 1234, tools: 2 } });
      expect(bar(line).length).toBeGreaterThanOrEqual(8);
      expect(line).toContain('11.3k of 18.4k');
      expect(line).toContain('esc to interrupt)');
    }
  });

  it('gives up its bar and then its count in a narrower one, never the key that stops it', () => {
    expect(shown(66)).toMatch(/^\S Reading the conversation 11\.3k of 18\.4k \(12s · esc to interrupt\)$/);
    expect(shown(50)).toMatch(/^\S Reading the conversation 61% \(esc to interrupt\)$/);
  });

  it('is one row at any width', () => {
    for (let width = 20; width <= 140; width++) {
      const line = shown(width, { turnOut: { tokens: 1234, tools: 12 } });
      expect(line.split('\n')).toHaveLength(1);
      expect(displayWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  it('is words alone for a screen reader', () => {
    vi.stubEnv('INK_SCREEN_READER', 'true');
    const line = shown(120);
    expect(line).not.toMatch(/[━─⠀-⣿]/);
    expect(line).toContain('Reading the conversation, 11.3k of 18.4k tokens (12s · esc to interrupt)');
  });

  it('is the bird word again once the read is over', () => {
    expect(shown(120, { reading: undefined })).not.toMatch(/Reading|━/);
  });
});

describe('the terminal app while its model reads', () => {
  const llama = new FakeOpenAI('llama');
  const ollama = new FakeOllama();
  beforeAll(() => Promise.all([llama.start(), ollama.start()]));
  afterAll(async () => {
    setProviders(DEFAULT_PROVIDERS);
    llama.close();
    await ollama.close();
  });
  const reports = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => ({ total: 7000, cache: 0, processed: k * 1000, time_ms: 1 }));
  async function app() {
    const dir = tempDir('reading-app');
    vi.stubEnv('QUAIL_CONFIG_DIR', dir);
    vi.stubEnv('QUAIL_DATA_DIR', dir);
    vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
    llama.reset();
    return fullscreenApp(ollama, { columns: 110, rows: 30, llama: llama.base });
  }
  const line = (a: Awaited<ReturnType<typeof app>>) => a.screen().find((l) => l.includes('Reading the conversation'));

  it('shows it after two seconds, moves it on, and takes it away with the first word', async () => {
    const a = await app();
    llama.script = [{ reading: { reports, everyMs: 500 }, content: 'A covey is a small flock.' }];
    await a.run('go');
    await until(() => line(a) !== undefined, 'the bar');
    expect(line(a)).toMatch(/ [━─]+ [34]k of 7k tokens \(2s · esc to interrupt\)/);
    await until(() => line(a)?.includes('6k of 7k tokens') === true, 'the next step');
    await until(() => a.has('A covey is a small flock.'), 'the answer');
    expect(line(a)).toBeUndefined();
    a.stop();
  }, 15_000);

  it('takes it away with a Stop', async () => {
    const a = await app();
    llama.script = [{ reading: { reports: reports.slice(0, 4), everyMs: 500, ends: 'hang' } }];
    await a.run('go');
    await until(() => line(a) !== undefined, 'the bar');
    await a.press('\x1b');
    await until(() => a.has('Interrupted'), 'the end of the turn');
    expect(line(a)).toBeUndefined();
    a.stop();
  });
});
