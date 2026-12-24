import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';
import { drawSoon, LIVE_DRAW_MS } from '../src/ui/drawsoon';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

/** How many characters the terminal re-read to draw the answer while it was being written. */
const reread = vi.hoisted(() => ({ chars: 0 }));
vi.mock('../src/ui/markdown', async (original) => {
  const real = await original<typeof import('../src/ui/markdown')>();
  return {
    ...real,
    splitStable: (...args: Parameters<typeof real.splitStable>) => {
      reread.chars += args[0].length;
      return real.splitStable(...args);
    },
  };
});

const { createSession } = await import('../src/modes');
const { App } = await import('../src/ui/app');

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

  it('asks how long to wait each time', () => {
    const draw = vi.fn();
    let pause = 10;
    const live = drawSoon(draw, () => pause);
    live.soon();
    vi.advanceTimersByTime(10);
    pause = 100;
    live.soon();
    vi.advanceTimersByTime(99);
    expect(draw).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(draw).toHaveBeenCalledTimes(2);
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
  function answering({ columns = 100, fullscreen = false } = {}) {
    const config = { ...structuredClone(DEFAULTS), host: fake.host, grounding: 'off' as const, checkpoints: false };
    config.models = { ...config.models, chat: 'small', fast: 'small', heavy: 'small' };
    config.memory = { ...config.memory, capture: 'off' };
    const session = createSession({ config, mode: 'chat', cwd: tempDir('long-answer-cwd'), model: 'small' });
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    Object.assign(stdout, { columns, rows: 30 });
    const frames: string[] = [];
    stdout.on('data', (chunk) => void frames.push(String(chunk)));
    const props = { session, version: 'test', initialPrompt: { text: 'go', own: {} }, fullscreen };
    const ink = render(createElement(App, props), {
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
      expect(live.split('\n').length).toBeLessThan(100);
      finish();
      await shows('the-end');
      await vi.waitFor(() => expect(frames.at(-1)).toContain('line-0.'));
    } finally {
      finish();
      ink.unmount();
    }
  }, 30_000);

  // Rows that fill the width exactly were measured one column too narrow, as two rows each, and drawn as one: the
  // answer got as many blank rows below it, and the fullscreen view, which stays at the bottom, showed only those.
  it('shows its end in fullscreen when its rows fill the width', async () => {
    const words = Array.from({ length: 450 }, (_, i) => `word${100_000 + i}`);
    fake.script = [{ content: `${words.join(' ')} the-end` }];
    const { ink, frames, shows } = answering({ columns: 80, fullscreen: true });
    try {
      await shows('tok/s');
      await vi.waitFor(() => expect(frames.at(-1)).toContain('the-end'), { timeout: 5000 });
      const rows = (frames.at(-1) ?? '').split('\n').filter((row) => /word\d{6}/.test(row));
      expect(rows.length).toBeGreaterThan(8);
      for (const row of rows.slice(0, -1)) expect(row.match(/word\d{6}/g)?.length, row).toBeGreaterThan(4);
    } finally {
      ink.unmount();
    }
  }, 30_000);

  it('keeps the borders of a table in fullscreen at 44 columns', async () => {
    const note = 'words that go on for longer than the cell is wide';
    fake.script = [{ content: `| Bird | Notes |\n| --- | --- |\n| quail | ${note} |\n\nthe-end` }];
    const { ink, frames, shows } = answering({ columns: 44, fullscreen: true });
    try {
      await shows('tok/s');
      await vi.waitFor(() => expect(frames.at(-1)).toContain('the-end'), { timeout: 5000 });
      const rows = stripVTControlCharacters(frames.at(-1) ?? '').split('\n');
      const from = rows.findIndex((row) => row.includes('Bird'));
      const table = rows.slice(from, rows.findIndex((row) => row.includes('the-end')) - 1);
      expect(table.length).toBeGreaterThan(3);
      for (const row of table) expect(row).toMatch(/[│├╰└].*[│┤╯┘]/);
    } finally {
      ink.unmount();
    }
  }, 30_000);

  // A printed part is drawn with the links defined before it. With its own, each address in it would count as said.
  it('keeps the address of a picture in the part that is printed first', async () => {
    let finish = () => {};
    const until = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const picture = '![the bird][pic]\n\n[pic]: https://example.com/quail.png\n\n';
    const lines = Array.from({ length: 120 }, (_, i) => `line-${i}.\n\n`).join('');
    fake.script = [{ first: `${picture}${lines}so-far `, until, content: 'the-end' }];
    const { ink, frames, shows } = answering();
    try {
      await shows('so-far');
      finish();
      await shows('the-end');
      await vi.waitFor(() => expect(frames.at(-1)).toContain('line-0.'));
      expect(frames.at(-1)).toContain('[pic]: https://example.com/quail.png');
    } finally {
      finish();
      ink.unmount();
    }
  }, 30_000);
});
