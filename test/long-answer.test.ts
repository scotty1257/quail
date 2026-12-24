import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { drawSoon, LIVE_DRAW_MS, LIVE_ROWS, lastRows } from '../src/ui/drawsoon';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

/** How many characters the terminal re-read to draw the answer while it was being written. */
const reread = vi.hoisted(() => ({ chars: 0 }));
vi.mock('../src/ui/markdown', async (original) => {
  const real = await original<typeof import('../src/ui/markdown')>();
  return {
    ...real,
    splitStable: (text: string) => {
      reread.chars += text.length;
      return real.splitStable(text);
    },
  };
});

const { createSession } = await import('../src/modes');
const { App } = await import('../src/ui/app');

describe('lastRows', () => {
  it('keeps the end of a long text, and a shorter one as it is', () => {
    expect(lastRows('a\nb\nc', 2)).toBe('b\nc');
    expect(lastRows('a\nb\nc', 3)).toBe('a\nb\nc');
    expect(lastRows('a\nb\nc', 9)).toBe('a\nb\nc');
    expect(lastRows('\n\nc', 2)).toBe('\nc');
    expect(lastRows('\nb', 2)).toBe('\nb');
    expect(lastRows('', 2)).toBe('');
  });
});

describe('drawSoon', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('draws once for everything that came since the last drawing', () => {
    const draw = vi.fn();
    const live = drawSoon(draw);
    for (let i = 0; i < 1000; i++) live.soon();
    expect(draw).not.toHaveBeenCalled();
    vi.advanceTimersByTime(LIVE_DRAW_MS);
    expect(draw).toHaveBeenCalledTimes(1);
    live.soon();
    vi.advanceTimersByTime(LIVE_DRAW_MS);
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('draws at once when asked, and then has nothing left to draw', () => {
    const draw = vi.fn();
    const live = drawSoon(draw);
    live.soon();
    live.now();
    expect(draw).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LIVE_DRAW_MS);
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('draws nothing after a stop, and holds no timer', () => {
    const draw = vi.fn();
    const live = drawSoon(draw);
    live.soon();
    live.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(draw).not.toHaveBeenCalled();
  });
});

describe('a long answer in the terminal', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    const data = tempDir('long-answer');
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    await fake.start();
  });
  afterAll(() => {
    fake.close();
    vi.unstubAllEnvs();
  });

  /** The app, sent one message; `frames` are the screens Ink drew, newest last. */
  function answering() {
    const config = { ...structuredClone(DEFAULTS), host: fake.host, grounding: 'off' as const, checkpoints: false };
    config.models = { ...config.models, chat: 'small', fast: 'small', heavy: 'small' };
    config.memory = { ...config.memory, capture: 'off' };
    const session = createSession({ config, mode: 'chat', cwd: tempDir('long-answer-cwd'), model: 'small' });
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    Object.assign(stdout, { columns: 100, rows: 30 });
    const frames: string[] = [];
    stdout.on('data', (chunk) => void frames.push(String(chunk)));
    const ink = render(createElement(App, { session, version: 'test', initialPrompt: { text: 'go', own: {} } }), {
      stdin,
      stdout,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    const shows = (text: string) =>
      vi.waitFor(() => expect(frames.findLast((f) => f.includes(text))).toBeDefined(), { timeout: 20_000 });
    return { ink, frames, shows };
  }

  // Each word redrew the whole answer so far: 480 KB that came faster than the screen draws ran out of memory.
  it('is not read again from its start for every word that arrives', async () => {
    const answer = `${Array.from({ length: 4000 }, (_, i) => `word${i}`).join(' ')} the-end`;
    fake.script = [{ content: answer }];
    reread.chars = 0;
    const { ink, shows } = answering();
    try {
      await shows('the-end');
      expect(reread.chars).toBeLessThan(20 * answer.length);
    } finally {
      ink.unmount();
    }
  }, 30_000);

  // Ink keeps a copy of each text it has laid out, so a growing block is only handed over whole once it is finished.
  it('shows its last rows while it is written, and all of it at the end', async () => {
    let finish = () => {};
    const until = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const lines = Array.from({ length: 1500 }, (_, i) => `line-${i}.`).join('\n');
    fake.script = [{ first: `${lines}\nso-far `, until, content: 'the-end' }];
    const { ink, frames, shows } = answering();
    try {
      await shows('so-far');
      const live = frames.findLast((f) => f.includes('so-far')) ?? '';
      expect(live).toContain('line-1499.');
      expect(live).not.toContain('line-0.');
      expect(live.split('\n').length).toBeLessThan(LIVE_ROWS + 60);
      finish();
      await shows('the-end');
      await vi.waitFor(() => expect(frames.at(-1)).toContain('line-0.'));
    } finally {
      finish();
      ink.unmount();
    }
  }, 30_000);
});
