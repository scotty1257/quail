import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { CONFIG_FIELDS } from '../src/config/fields';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { CARAMEL_VOICES } from '../src/voice/tts';
import { FakeOllama } from './fake-ollama';
import { watchWrites } from './helpers';

/*
 * /settings in the running terminal app, on small screens. Fullscreen draws nothing past the terminal's last row, so
 * what doesn't fit is lost from the bottom: first the keys, then the reason a value was refused.
 */
const fake = new FakeOllama();
let configFile = '';

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'quail-app-settings-'));
  configFile = join(dir, 'config.toml');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', join(dir, 't.db'));
});
afterEach(() => vi.unstubAllEnvs());

const [UP, DOWN, ENTER, ESC, CTRL_U] = ['\x1b[A', '\x1b[B', '\r', '\x1b', '\x15'];
const KEYS = '↑↓ move · enter/space change · ←→ cycle · esc close';
/** The row under the cursor with its editor open and nothing in it. */
const EMPTIED = /❯ .* {2}█/;
const EDIT_KEYS = 'enter save · ctrl+u clear · esc cancel';

/** /settings open in the app on a terminal of this size, with `toml` as config.toml. */
async function opened(columns: number, rows: number, o: { toml?: string; fullscreen?: boolean } = {}) {
  writeFileSync(configFile, o.toml ?? '');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-settings-cwd-'));
  const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(stdout, { columns, rows });
  const frames: string[] = [];
  watchWrites(stdout, (chunk) => void frames.push(chunk));
  const props = { session, version: 'test', showBanner: false, fullscreen: o.fullscreen ?? true };
  const app = render(createElement(App, props), {
    stdin,
    stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  const last = () => plain(frames.at(-1) ?? '');
  const press = async (key: string, shown: string | RegExp) => {
    stdin.write(key);
    await vi.waitFor(() => expect(last()).toMatch(shown), { timeout: 5000, interval: 5 });
  };
  await press('/settings', '/settings');
  await press(ENTER, 'Settings   ');
  return {
    app,
    press,
    last,
    rows: () => last().split('\n').length,
    /** The screen's words as they read on, without the panel's bar and line breaks. */
    words: () =>
      last()
        .split('\n')
        .map((l) => l.replace('┃', '').trim())
        .join(' '),
    /** Moves the cursor to the setting `key`, by the shorter way. */
    goTo: async (key: string) => {
      const at = CONFIG_FIELDS.findIndex((f) => f.key === key);
      const isBelow = at <= CONFIG_FIELDS.length / 2;
      const way = isBelow ? CONFIG_FIELDS.slice(1, at + 1) : CONFIG_FIELDS.slice(at).reverse();
      for (const field of way) await press(isBelow ? DOWN : UP, `❯ ${field.label}`);
    },
  };
}

const SIZES = [
  [80, 24, true],
  [100, 30, true],
  [80, 24, false],
] as const;

describe('/settings on a small terminal', { timeout: 60_000 }, () => {
  it.each(SIZES)(
    'keeps a refused voice open with its text, the whole reason and the keys: %i×%i',
    async (columns, rows, fullscreen) => {
      const s = await opened(columns, rows, { fullscreen });
      await s.goTo('voice.name');
      await s.press(ENTER, EDIT_KEYS);
      await s.press(CTRL_U, EMPTIED);
      await s.press('Samantha', 'Samantha█');
      await s.press(ENTER, 'is not a Caramel-2 voice');
      expect(s.last()).toContain('Samantha█');
      expect(s.last()).toContain(EDIT_KEYS);
      expect(s.words()).toContain(
        `"Samantha" is not a Caramel-2 voice: use one of ${CARAMEL_VOICES.join(', ')}, or engine = "say" for a macOS voice.`,
      );
      if (fullscreen) expect(s.rows()).toBeLessThanOrEqual(rows);
      expect(readFileSync(configFile, 'utf8')).toBe('');
      // The text can be corrected where it is.
      await s.press(CTRL_U, EMPTIED);
      await s.press('caramel-2-male', 'caramel-2-male█');
      await s.press(ENTER, 'Voice name → caramel-2-male.');
      expect(readFileSync(configFile, 'utf8')).toContain('name = "caramel-2-male"');
      s.app.unmount();
    },
  );

  it('shows the whole help and the keys for every setting at 80×24', async () => {
    const s = await opened(80, 24);
    for (const field of [...CONFIG_FIELDS.slice(1), CONFIG_FIELDS[0]]) {
      await s.press(DOWN, `❯ ${field.label}`);
      expect(s.words(), field.key).toContain(field.help);
      expect(s.last(), field.key).toContain(KEYS);
      expect(s.rows(), field.key).toBeLessThanOrEqual(24);
    }
    s.app.unmount();
  });

  it('keeps the end of a long value in sight while it is typed, and the keys', async () => {
    const s = await opened(80, 24);
    await new Promise((r) => setTimeout(r, LET_GO_MS)); // or it would be the Enter that ran /settings, still held down
    await s.press(ENTER, EDIT_KEYS);
    await s.press(CTRL_U, EMPTIED);
    await s.press(`openrouter/${'a-very-long-lab-name-'.repeat(4)}/the-model`, '/the-model█');
    expect(s.last()).toContain(EDIT_KEYS);
    expect(s.last()).toContain(`❯ ${CONFIG_FIELDS[0].label}`);
    await s.press(ESC, KEYS);
    s.app.unmount();
  });

  it('says which saved voice a newly picked engine cannot use, and what it uses', async () => {
    const s = await opened(80, 24, { toml: '[voice]\nengine = "say"\nname = "Samantha"\nrate = 180\n' });
    await s.goTo('voice.engine');
    await s.press(ENTER, 'Speech engine → caramel.');
    expect(s.words()).toContain(
      'The saved voice name, "Samantha", can\'t be used with caramel: quail will use "caramel-2-female".',
    );
    // Only say has a speaking rate, so one saved for it is not in the way.
    expect(s.words()).not.toContain('The saved speaking rate');
    expect(s.last()).toContain(KEYS);
    s.app.unmount();
  });
});
