import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import type * as Tune from '../src/models/tune';
import { type TuneRow, type TuneView, tuneView } from '../src/models/tune';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { displayWidth } from '../src/ui/graphemes';
import { KEYS_PAUSE_MS, setKeyPace } from '../src/ui/keyinput';
import type { PageKey } from '../src/ui/settingspage';
import { TunePanel } from '../src/ui/tunepanel';
import {
  appliedMessage,
  openTune,
  pastedOnTune,
  type TuneScreen,
  type TuneState,
  tuneKey,
  tuneScreen,
} from '../src/ui/tunescreen';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { FakeOllama, held } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { hasStatusBar, until, wait } from './fullscreen-app';
import { gguf } from './gguf-builder';
import { tempDir, watchWrites } from './helpers';

/*
 * /tune in the terminal: what a key does and what the panel says (tunescreen.ts), then the panel on its own beside a
 * fake router, and in the running app.
 */

/** What reading the values and reloading wait for: nothing, unless a test holds them back as a slow server would. */
const slow = vi.hoisted(() => ({
  view: Promise.resolve() as Promise<void>,
  reload: Promise.resolve() as Promise<void>,
}));
vi.mock('../src/models/tune', async (original) => {
  const real = await original<typeof Tune>();
  return {
    ...real,
    tuneView: async (...args: Parameters<typeof real.tuneView>) => {
      await slow.view;
      return real.tuneView(...args);
    },
    reloadTuned: async (...args: Parameters<typeof real.reloadTuned>) => {
      await slow.reload;
      return real.reloadTuned(...args);
    },
  };
});

const RELOAD_TO_APPLY =
  'Saved. Press l to load the model again with it. That empties its prompt cache, and stops a reply in another quail window.';
const RELOAD_TO_RESET =
  'Reset. Press l to load the model again without it. That empties its prompt cache, and stops a reply in another quail window.';
const BUSY = "quail is working. Reload when it's done.";

const row = (over: Partial<TuneRow> & Pick<TuneRow, 'key' | 'label' | 'now'>): TuneRow => ({
  group: 'Answering',
  help: `What ${over.label} does.`,
  min: 0,
  max: 2,
  integer: false,
  ...over,
});
const LOCKED = 'Set by -ub in [local] args. Take it out there to change it here.';

/** A view with a row of each kind: unset, set, with a maker's value or only its words, and locked. */
const sample = (over: Partial<TuneView> = {}): TuneView => ({
  model: 'local/a',
  name: 'a',
  reload: false,
  rows: [
    row({ key: 'temperature', label: 'Temperature', now: '0.2 in code mode', maker: { text: '1', value: 1 } }),
    row({ key: 'topP', label: 'Top-p', now: '1 thinking, 0.7 direct', maker: { text: '1 thinking, 0.7 direct' } }),
    row({ key: 'topK', label: 'Top-k', now: '0', value: 0, max: 1000, integer: true }),
    row({ key: 'ctxSize', group: 'Loading', label: 'Context window', now: '65536', min: 8192, max: 262_144 }),
    row({ key: 'batchSize', group: 'Loading', label: 'Prompt batch size', now: '512', max: 2048, locked: LOCKED }),
  ],
  ...over,
});
const [TEMPERATURE, TOP_P, TOP_K, WINDOW, BATCH] = [0, 1, 2, 3, 4];

const at = (cursor: number, over: Partial<TuneState> = {}): TuneState => ({ ...openTune(sample()), cursor, ...over });
const key = (input: string, flags: Partial<PageKey> = {}): PageKey => ({ input, ...flags });
const enter = key('\r', { enter: true });
const esc = key('', { escape: true });

describe('the keys of /tune', () => {
  it('moves the cursor with the arrows, ctrl+p and ctrl+n, wraps at both ends, and drops the message', () => {
    const last = sample().rows.length - 1;
    const said = { message: { text: 'Saved.', tone: 'ok' as const } };
    expect(tuneKey(at(last, said), key('', { down: true })).state).toEqual(at(0));
    expect(tuneKey(at(0), key('', { up: true })).state.cursor).toBe(last);
    expect(tuneKey(at(0), key('n', { ctrl: true })).state.cursor).toBe(1);
    expect(tuneKey(at(1), key('p', { ctrl: true })).state.cursor).toBe(0);
  });

  it("opens a draft on enter with the row's own value, 0 too, or empty when nothing is set", () => {
    expect(tuneKey(at(TOP_K), enter).state.draft).toBe('0');
    expect(tuneKey(at(TEMPERATURE), enter).state.draft).toBe('');
    expect(tuneKey(at(TEMPERATURE), enter).effect).toBeUndefined();
  });

  it('types, takes back and clears in the draft, adds a paste, and saves the number on enter', () => {
    let state = at(TEMPERATURE, { draft: '0.' });
    state = tuneKey(state, key('85')).state;
    expect(state.draft).toBe('0.85');
    state = tuneKey(state, key('', { backspace: true })).state;
    expect(state.draft).toBe('0.8');
    expect(tuneKey(state, key('u', { ctrl: true })).state.draft).toBe('');
    expect(pastedOnTune(at(TEMPERATURE, { draft: '0' }), '.5').draft).toBe('0.5');
    expect(pastedOnTune(at(TEMPERATURE), '0.5')).toEqual(at(TEMPERATURE));
    const saved = tuneKey(state, enter);
    expect(saved.effect).toEqual({ kind: 'set', key: 'temperature', value: 0.8 });
    expect(saved.state.draft).toBeUndefined();
    // The row has it at once: an enter right after opens the draft on it.
    expect(tuneKey(saved.state, enter).state.draft).toBe('0.8');
  });

  it('leaves the draft on esc and changes nothing', () => {
    expect(tuneKey(at(TEMPERATURE, { draft: '1.5' }), esc)).toEqual({ state: at(TEMPERATURE) });
  });

  it('keeps a draft that does not fit open, an empty one too, with what would fit', () => {
    for (const draft of ['hot', '3', '']) {
      const { state, effect } = tuneKey(at(TEMPERATURE, { draft }), enter);
      expect(effect, draft).toBeUndefined();
      expect(state.draft).toBe(draft);
      expect(state.message).toEqual({ text: 'Use a number from 0 to 2.', tone: 'error' });
    }
  });

  it("takes the maker's value on m, resets the row when that is only words, and says when there is none", () => {
    expect(tuneKey(at(TEMPERATURE), key('m')).effect).toEqual({ kind: 'set', key: 'temperature', value: 1 });
    const words = tuneKey(at(TOP_P), key('m')).effect;
    expect(words).toMatchObject({ kind: 'reset', key: 'topP' });
    if (words?.kind !== 'reset') throw new Error('no reset');
    expect(appliedMessage(words, sample())).toBe(
      "With nothing set, quail already uses the maker's values: 1 thinking, 0.7 direct.",
    );
    const none = tuneKey(at(TOP_K), key('m'));
    expect(none.effect).toBeUndefined();
    expect(none.state.message?.text).toBe('The maker suggests nothing for this.');
  });

  it('resets on r', () => {
    const { state, effect } = tuneKey(at(TOP_K), key('r'));
    expect(effect).toEqual({ kind: 'reset', key: 'topK' });
    expect(state.view.rows[TOP_K].value).toBeUndefined();
  });

  it('says why a locked row can not change', () => {
    for (const pressed of [enter, key('m'), key('r')]) {
      const { state, effect } = tuneKey(at(BATCH), pressed);
      expect(effect).toBeUndefined();
      expect(state.draft).toBeUndefined();
      expect(state.message).toEqual({ text: LOCKED, tone: 'error' });
    }
  });

  it('reloads on l only while there is something to reload', () => {
    expect(tuneKey(at(0), key('l'))).toEqual({ state: at(0) });
    expect(tuneKey(at(0, { view: sample({ reload: true }) }), key('l')).effect).toEqual({ kind: 'reload' });
  });

  it('leaves the chords alone, such as ctrl+l, which draws the screen again', () => {
    const state = at(TOP_K, { view: sample({ reload: true }) });
    for (const letter of ['l', 'm', 'r'])
      for (const chord of [{ ctrl: true }, { meta: true }])
        expect(tuneKey(state, key(letter, chord))).toEqual({ state });
  });

  it('takes only esc while the model is reloading', () => {
    const state = at(TOP_K, { view: sample({ reload: true }), reloading: true });
    for (const pressed of [key('l'), key('m'), key('r'), enter, key('', { down: true })])
      expect(tuneKey(state, pressed)).toEqual({ state });
    expect(tuneKey(state, esc).effect).toEqual({ kind: 'close' });
  });

  it('closes on esc', () => {
    expect(tuneKey(at(0), esc).effect).toEqual({ kind: 'close' });
  });
});

describe('what /tune says after a change', () => {
  const set = (key: Tune.TuneKey) => ({ kind: 'set' as const, key, value: 1 });
  const reset = (key: Tune.TuneKey) => ({ kind: 'reset' as const, key });

  it('says when a saved value applies', () => {
    expect(appliedMessage(set('topK'), sample())).toBe('Saved. It applies from the next request.');
    expect(appliedMessage(set('ctxSize'), sample())).toBe('Saved. It applies when the model next loads.');
    expect(appliedMessage(set('ctxSize'), sample({ reload: true }))).toBe(RELOAD_TO_APPLY);
    // Another row's reload is no matter of an answering value.
    expect(appliedMessage(set('topK'), sample({ reload: true }))).toBe('Saved. It applies from the next request.');
  });

  it('says what applies after a reset', () => {
    expect(appliedMessage(reset('temperature'), sample())).toBe('Reset. What applies now: 0.2 in code mode.');
    expect(appliedMessage(reset('ctxSize'), sample())).toBe('Reset. What applies now: 65536.');
    expect(appliedMessage(reset('ctxSize'), sample({ reload: true }))).toBe(RELOAD_TO_RESET);
  });
});

/** The columns the panel's bar and padding take, and the rows of its padding and of the blank ones inside it. */
const EDGE = 3;
const BLANKS = 4;

/** Every line of a screen as it is drawn, from its title to its keys. */
const linesOf = (s: TuneScreen): string[] => [
  ...(s.title === undefined ? [] : [`Tune  ${s.title}`]),
  ...(s.columns ? [`  ${s.columns.label}${s.columns.now}${s.columns.maker}`] : []),
  ...s.lines.map((l) => {
    if ('heading' in l) return `  ${l.heading}`;
    const value = l.draft === undefined ? `${l.now}${l.isSet ? ' ●' : ''}` : `${l.draft}█`;
    return `${l.selected ? '❯ ' : '  '}${l.label}${value}${l.gap}${l.maker}`;
  }),
  ...s.help,
  ...s.message,
  ...s.keys,
];

describe('the panel fitted to a window', () => {
  it('shows what applies beside what the maker suggests, in two groups', () => {
    const lines = linesOf(tuneScreen(at(TEMPERATURE), { width: 77, maxRows: 40 })).map((l) => l.trimEnd());
    expect(lines.slice(0, 9)).toEqual([
      'Tune  a',
      '  ● set by you       now                     maker suggests',
      '  Answering',
      '❯ Temperature        0.2 in code mode        1',
      '  Top-p              1 thinking, 0.7 direct  1 thinking, 0.7 direct',
      '  Top-k              0 ●                     –',
      '  Loading',
      '  Context window     65536                   –',
      '  Prompt batch size  512                     –',
    ]);
    expect(lines).toContain('What Temperature does.');
    expect(lines.at(-1)).toBe("enter change · m use maker's · r reset · esc close");
  });

  it('explains the mark of a set row only when there is one', () => {
    const view = sample();
    delete view.rows[TOP_K].value;
    expect(linesOf(tuneScreen(openTune(view), { width: 77, maxRows: 40 })).join('\n')).not.toContain('●');
  });

  it('names l while there is something to reload, and the keys of an open draft', () => {
    const keys = (state: TuneState) => tuneScreen(state, { width: 77, maxRows: 40 }).keys.join(' ');
    expect(keys(at(0))).not.toContain('l reload');
    expect(keys(at(0, { view: sample({ reload: true }) }))).toContain('l reload');
    expect(keys(at(0, { draft: '1' }))).toBe('enter save · ctrl+u clear · esc cancel');
  });

  it('breaks the line of the keys between two of them, never inside one', () => {
    const keys = tuneScreen(at(0, { view: sample({ reload: true }) }), { width: 47, maxRows: 40 }).keys;
    expect(keys).toEqual(["enter change · m use maker's · r reset ·", 'l reload · esc close']);
  });

  it('says why the row under the cursor is locked, once', () => {
    const words = (state: TuneState) => {
      const { help, message } = tuneScreen(state, { width: 77, maxRows: 40 });
      return [...help, ...message].join(' ');
    };
    expect(words(at(BATCH))).toBe(`What Prompt batch size does. ${LOCKED}`);
    expect(words(at(BATCH, { message: { text: LOCKED, tone: 'error' } }))).toBe(words(at(BATCH)));
  });

  it("gives up the maker's column in a narrow window, and then the end of the labels", () => {
    const view = sample();
    view.rows[TOP_P] = row({ key: 'topP', label: 'Top-p', now: '0.95', maker: { text: '0.95', value: 0.95 } });
    const shown = (width: number) =>
      linesOf(tuneScreen(openTune(view), { width, maxRows: 40 })).map((l) => l.trimEnd());
    // Its heading is cut to a word first, as long as the values fit under it.
    expect(shown(47)[1]).toBe('  ● set by you       now               maker');
    expect(shown(47)[3]).toBe('❯ Temperature        0.2 in code mode  1');
    expect(shown(42)[1]).toBe('  ● set by you       now');
    expect(shown(42)[3]).toBe('❯ Temperature        0.2 in code mode');
    expect(shown(33)[8]).toBe('  Prompt bat… 512');
    expect(shown(33)[3]).toBe('❯ Temperature 0.2 in code mode');
  });

  it("keeps the maker's column where it is when the temperature is set", () => {
    const view = sample();
    view.rows.splice(TOP_P, 1);
    const makers = (state: TuneState) => linesOf(tuneScreen(state, { width: 47, maxRows: 40 }))[1].indexOf('maker');
    expect(makers(openTune(view))).toBe(39);
    expect(makers(tuneKey(openTune(view), key('m')).state)).toBe(39);
  });

  it('keeps the end of a long draft in sight', () => {
    const drafted = (draft: string) =>
      tuneScreen(at(TEMPERATURE, { draft }), { width: 47, maxRows: 40 }).lines.find((l) => 'draft' in l && l.draft);
    expect(drafted('0.5')).toMatchObject({ draft: '0.5', selected: true });
    const long = drafted(`${'1234567890'.repeat(6)}end`);
    expect(long).toMatchObject({ draft: expect.stringMatching(/^….*end$/) });
    if (!long || 'heading' in long) throw new Error('no draft');
    expect(displayWidth(`❯ ${long.label}${long.draft}█`)).toBeLessThanOrEqual(47 - EDGE);
  });

  it('passes neither its columns nor its rows, whatever it says, and always shows the row under the cursor', () => {
    const waiting = sample({ reload: true, name: 'a-model-with-a-rather-long-na…' });
    waiting.rows[WINDOW] = { ...waiting.rows[WINDOW], value: 65_536, now: '65536 after a reload' };
    const messages = [
      undefined,
      { text: 'Saved.', tone: 'ok' as const },
      { text: RELOAD_TO_APPLY, tone: 'ok' as const },
    ];
    const wrong: string[] = [];
    for (const width of [117, 77, 57, 47, 37, 27])
      for (let maxRows = 1; maxRows <= 30; maxRows++)
        for (const message of messages)
          for (const cursor of [TEMPERATURE, TOP_K, WINDOW, BATCH])
            for (const draft of [undefined, '1.5']) {
              const s = tuneScreen({ ...openTune(waiting), cursor, message, draft }, { width, maxRows });
              const lines = linesOf(s);
              const fits =
                lines.length + (s.spaced ? BLANKS : 0) <= maxRows &&
                lines.every((line) => displayWidth(line.trimEnd()) <= width - EDGE) &&
                s.lines.filter((l) => 'selected' in l && l.selected).length === 1 &&
                (maxRows < 12 || s.message.join(' ') === (message?.text ?? ''));
              if (!fits)
                wrong.push(`${width}×${maxRows}, row ${cursor}, draft ${draft}, ${message?.text}\n${lines.join('\n')}`);
            }
    expect(wrong).toEqual([]);
  });

  it('gives up the help before the list loses a row to a message', () => {
    const shown = (message?: string) =>
      tuneScreen(at(WINDOW, message ? { message: { text: message, tone: 'ok' } } : {}), { width: 77, maxRows: 12 });
    expect(shown().help).toHaveLength(1);
    expect(shown().lines).toHaveLength(7);
    const said = shown(RELOAD_TO_APPLY);
    expect(said.help).toEqual([]);
    expect(said.lines).toHaveLength(7);
    expect(said.message.join(' ')).toBe(RELOAD_TO_APPLY);
  });
});

// ── the mounted panel ────────────────────────────────────────────────────────

const llama = new FakeOpenAI('llama');
const ollama = new FakeOllama();
let port = 0;
let dir = '';
let models = '';
let configFile = '';

beforeAll(async () => {
  await llama.start();
  await ollama.start();
  port = Number(new URL(llama.base).port);
  // A key pressed again a tenth of a second later is a new press, so the tests needn't wait for a slow keyboard's pace.
  setKeyPace({ first: 1, every: 1 });
});
afterAll(async () => {
  setKeyPace(undefined);
  llama.close();
  await ollama.close();
});
beforeEach(async () => {
  dir = tempDir('tune-panel');
  models = join(dir, 'models');
  mkdirSync(join(models, 'a'), { recursive: true });
  writeFileSync(
    join(models, 'a', 'model.gguf'),
    gguf([
      ['general.architecture', { str: 'gemma4' }],
      ['general.sampling.temp', { f32: 1 }],
      ['general.sampling.top_p', { f32: 0.95 }],
      ['general.sampling.top_k', { i32: 64 }],
      ['gemma4.context_length', { u32: 262_144 }],
    ]),
  );
  configFile = join(dir, 'config.toml');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('QUAIL_DB', join(dir, 't.db'));
  vi.stubEnv('OLLAMA_HOST', '');
  await ollama.idle();
  ollama.reset();
  llama.presetFile = undefined;
  llama.routerModels = [{ id: 'a', status: 'loaded', flags: ['--flash-attn', 'on', '--ctx-size', '131072'] }];
});
afterEach(() => {
  slow.view = Promise.resolve();
  slow.reload = Promise.resolve();
  setProviders(DEFAULT_PROVIDERS);
  llama.reset();
  llama.routerModels = undefined;
  vi.unstubAllEnvs();
});

/** The defaults with every server a fake one, and the models folder of this test. No server is ever started. */
function config(): Config {
  const c: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', code: 'small', fast: 'small', heavy: 'small' },
    ui: { ...DEFAULTS.ui, notify: false },
  };
  c.local = { ...c.local, port, models, start: false };
  c.providers = { ...c.providers, local: localProvider(port) };
  setProviders(c.providers);
  return c;
}

const saved = () => (existsSync(configFile) ? readFileSync(configFile, 'utf8') : '');
const presetFile = () => join(dir, 'data', 'llama-models.ini');

const [UP, DOWN, ENTER, ESC, CTRL_C] = ['\x1b[A', '\x1b[B', '\r', '\x1b', '\x03'];

/** A terminal of this size for Ink: what is on it, and keys pressed one after the other. */
function terminal(columns: number, rows: number) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows }) as unknown as NodeJS.WriteStream;
  let frame = '';
  watchWrites(stdout, (text) => {
    if (text.includes('\n')) frame = text;
  });
  const screen = () =>
    frame
      .replace(/\x1b\][^\x07]*\x07/g, '')
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .split('\n')
      .map((l) => l.trimEnd());
  const shows = (text: string | RegExp) => vi.waitFor(() => expect(screen().join('\n')).toMatch(text), 5000);
  return {
    options: { stdin, stdout, debug: true, exitOnCtrlC: false, patchConsole: false },
    screen,
    /** The words on the screen as they read on, without the panel's bar and its line breaks. */
    words: () =>
      screen()
        .map((l) => l.replace('┃', '').trim())
        .join(' '),
    shows,
    /** Presses `keys` as a new press, and waits for what they show. */
    press: async (keys: string, shown?: string | RegExp) => {
      await wait(120);
      stdin.push(keys);
      if (shown === undefined) await wait(60);
      else await shows(shown);
    },
  };
}

/** The panel on the model `a`, as it is once it takes an answer. */
async function mounted(o: { c?: Config; isWorking?: () => boolean; width?: number; maxRows?: number } = {}) {
  const c = o.c ?? config();
  const { width = 77, maxRows = 40 } = o;
  const t = terminal(width, maxRows);
  const onClose = vi.fn();
  const say = vi.fn();
  const props = { config: c, path: configFile, mode: 'code' as const, view: await tuneView(c, 'local/a', 'code') };
  const ink = render(
    createElement(TunePanel, { ...props, width, maxRows, isWorking: o.isWorking ?? (() => false), say, onClose }),
    t.options,
  );
  await t.shows('Tune  a');
  await wait(KEYS_PAUSE_MS + 50);
  return { ...t, c, onClose, say, stop: () => ink.unmount() };
}

const to = (row: number) => DOWN.repeat(row);
const FOOTER = "enter change · m use maker's";

describe('the /tune panel', { timeout: 30_000 }, () => {
  it('saves what is typed, takes the maker’s value, and resets, each from the next message on', async () => {
    const p = await mounted();
    await p.press(ENTER, /❯ Temperature +█/);
    await p.press('0.8', '0.8█');
    await p.press(ENTER, 'Saved. It applies from the next request.');
    expect(p.screen().join('\n')).toMatch(/❯ Temperature +0\.8 ● +1\n/);
    expect(saved()).toContain('"local/a" = 0.8');
    expect(p.c.tune.temperature['local/a']).toBe(0.8);
    await p.press('m', /❯ Temperature +1 ● +1\n/);
    await vi.waitFor(() => expect(saved()).toContain('"local/a" = 1'));
    await p.press('r', 'Reset. What applies now: 0.2 in code mode.');
    expect(saved()).not.toContain('local/a');
    expect(p.c.tune.temperature).toEqual({});
    p.stop();
  });

  it('acts on the row the arrows moved to, and saves a value typed with its enter, when they come in one read', async () => {
    const p = await mounted();
    await p.press(`${to(2)}m${ENTER}\x15`, /❯ Top-k +█/);
    expect(saved()).toContain('[tune.topK]\n"local/a" = 64');
    await p.press(`50${ENTER}${DOWN}`, /❯ Min-p/);
    await vi.waitFor(() => expect(saved()).toContain('"local/a" = 50'));
    p.stop();
  });

  it('keeps a draft open that does not fit, or that can not be saved, with the reason', async () => {
    const p = await mounted();
    await p.press(ENTER, 'enter save');
    await p.press(`9${ENTER}`, 'Use a number from 0 to 2.');
    expect(p.screen().join('\n')).toMatch(/❯ Temperature +9█/);
    expect(saved()).toBe('');
    // A file quail can't edit safely is left as it is.
    writeFileSync(configFile, 'tune = "mine"\n');
    await p.press(`\x151${ENTER}`, /❯ Temperature +1█/);
    await vi.waitFor(() => expect(p.words()).toMatch(/config\.toml/));
    expect(saved()).toBe('tune = "mine"\n');
    expect(p.c.tune.temperature).toEqual({});
    await p.press(ESC, "m use maker's");
    expect(p.onClose).not.toHaveBeenCalled();
    p.stop();
  });

  it('changes nothing for a paste but the draft of a row being typed in', async () => {
    const p = await mounted();
    const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
    await p.press(paste('m\r'));
    expect(saved()).toBe('');
    await p.press(ENTER, 'enter save');
    await p.press(paste('0.7\n'), '0.7█');
    expect(saved()).toBe('');
    p.stop();
  });

  it('asks for a reload after a loading value, and l loads the model again with it', async () => {
    llama.presetFile = presetFile();
    const p = await mounted();
    await p.press('l');
    expect(llama.reloads).toBe(0);
    await p.press(`${to(6)}${ENTER}`, /❯ Context window +█/);
    await p.press(`65536${ENTER}`, 'l reload');
    expect(p.words()).toContain(RELOAD_TO_APPLY);
    expect(p.screen().join('\n')).toMatch(/❯ Context window +65536 after a reload ●/);
    const server = held();
    slow.reload = server.until;
    // What is typed while it reloads asks for no second one, and moves nothing.
    await p.press(`l${DOWN}l`, 'Reloading a…');
    await p.press('l');
    expect(p.screen().join('\n')).toContain('❯ Context window');
    server.release();
    await p.shows('a is loading with the new values.');
    expect(llama.reloads).toBe(1);
    expect(llama.loads).toEqual(['a']);
    expect(p.screen().join('\n')).not.toContain('l reload');
    expect(p.screen().join('\n')).toMatch(/❯ Context window +65536 ●/);
    p.stop();
  });

  it('says why the values did not get there, and still offers the reload', async () => {
    const c = config();
    c.local.ctxSize = { a: 65_536 };
    const p = await mounted({ c });
    await p.press('l', "isn't the one quail started");
    expect(p.screen().join('\n')).toContain('l reload');
    p.stop();
  });

  it('reloads nothing while quail works, going by what it does as l is pressed', async () => {
    const c = config();
    c.local.ctxSize = { a: 65_536 };
    let working = false;
    const p = await mounted({ c, isWorking: () => working });
    working = true;
    await p.press('l', BUSY);
    expect(llama.reloads).toBe(0);
    working = false;
    llama.presetFile = presetFile();
    await p.press('l', 'a is loading with the new values.');
    expect(llama.reloads).toBe(1);
    p.stop();
  });

  it('says in the transcript what came of a reload it was closed over', async () => {
    llama.presetFile = presetFile();
    const c = config();
    c.local.ctxSize = { a: 65_536 };
    const p = await mounted({ c });
    const server = held();
    slow.reload = server.until;
    await p.press('l', 'Reloading a…');
    await p.press(ESC);
    expect(p.onClose).toHaveBeenCalledTimes(1);
    p.stop();
    expect(p.say).not.toHaveBeenCalled();
    server.release();
    await vi.waitFor(() => expect(p.say).toHaveBeenCalledWith('a is loading with the new values.', 'ok'));
  });

  it('says it too when it was closed while the values were read after the reload', async () => {
    llama.presetFile = presetFile();
    const c = config();
    c.local.ctxSize = { a: 65_536 };
    const p = await mounted({ c });
    const server = held();
    slow.view = server.until;
    await p.press('l', 'Reloading a…');
    await vi.waitFor(() => expect(llama.loads).toEqual(['a']));
    await p.press(ESC);
    p.stop();
    server.release();
    await vi.waitFor(() => expect(p.say).toHaveBeenCalledWith('a is loading with the new values.', 'ok'));
    expect(p.say).toHaveBeenCalledTimes(1);
  });

  it('keeps an error that came after a save, whose own word comes later', async () => {
    const c = config();
    c.local.ctxSize = { a: 65_536 };
    const p = await mounted({ c, isWorking: () => true });
    const first = held();
    slow.view = first.until;
    await p.press('m', /❯ Temperature +1 ●/);
    await p.press(`${DOWN}${ENTER}9${ENTER}`, 'Use a number from 0 to 1.');
    first.release();
    await wait(100);
    expect(p.words()).toContain('Use a number from 0 to 1.');
    expect(p.words()).not.toContain('Saved.');
    expect(p.screen().join('\n')).toMatch(/❯ Top-p +9█/);
    const second = held();
    slow.view = second.until;
    await p.press(ESC);
    await p.press('m', /❯ Top-p +0\.95 ●/);
    writeFileSync(configFile, 'tune = "mine"\n');
    await p.press(`${DOWN}m`, /config\.toml/);
    second.release();
    await wait(100);
    expect(p.words()).toMatch(/config\.toml/);
    expect(p.words()).not.toContain('Saved.');
    p.stop();
  });

  it('keeps the refusal of a reload that was asked for right after a save', async () => {
    const c = config();
    c.local.ctxSize = { a: 65_536 };
    const p = await mounted({ c, isWorking: () => true });
    const server = held();
    slow.view = server.until;
    await p.press('m', /❯ Temperature +1 ●/);
    await p.press('l', BUSY);
    server.release();
    await wait(100);
    expect(p.words()).toContain(BUSY);
    p.stop();
  });

  // The kitty keyboard protocol tells of them: 9 is a key with Cmd (super), 17 one with Hyper.
  it('leaves the chords with cmd and hyper alone', async () => {
    const c = config();
    c.local.ctxSize = { a: 65_536 };
    c.tune.temperature = { 'local/a': 0.5 };
    const p = await mounted({ c });
    for (const chord of [9, 17])
      for (const key of ['m', 'r', 'l', '\r']) await p.press(`\x1b[${key.charCodeAt(0)};${chord}u`);
    expect(p.screen().join('\n')).toMatch(/❯ Temperature +0\.5 ●/);
    expect(p.screen().join('\n')).toContain(FOOTER);
    expect(saved()).toBe('');
    expect(llama.reloads).toBe(0);
    p.stop();
  });

  it('can close while the values are read again after a save', async () => {
    const p = await mounted();
    const server = held();
    slow.view = server.until;
    await p.press('m', /❯ Temperature +1 ●/);
    await p.press(ESC);
    expect(p.onClose).toHaveBeenCalledTimes(1);
    p.stop();
    server.release();
    await wait(50);
    expect(saved()).toContain('"local/a" = 1');
  });
});

// ── the app ──────────────────────────────────────────────────────────────────

/** The app in fullscreen on `model`, with its prompt up. */
async function app(o: { model?: string; columns?: number; rows?: number } = {}) {
  const { model = 'local/a', columns = 80, rows = 24 } = o;
  const session = createSession({ config: config(), mode: 'code', cwd: tempDir('tune-panel-cwd'), model });
  const t = terminal(columns, rows);
  const ink = render(createElement(App, { session, version: 'test', showBanner: false, fullscreen: true }), t.options);
  await t.shows('Ask quail to build');
  const has = (text: string) => t.screen().join('\n').includes(text);
  return {
    ...t,
    session,
    has,
    run: async (line: string) => {
      await t.press(line, `› ${line}`);
      await t.press(ENTER);
    },
    /** What was behind the panel can take keys again. */
    closed: () => until(() => !has(FOOTER) && !has('Tune  '), 'the panel to close'),
    stop: () => ink.unmount(),
  };
}

describe('/tune in the terminal app', { timeout: 60_000 }, () => {
  it.each([
    [80, 24],
    [50, 24],
  ])('opens at %i×%i with every row inside the window, and gives the keys back on esc', async (columns, rows) => {
    const a = await app({ columns, rows });
    try {
      await a.run('/tune');
      await a.shows('Tune  a');
      for (const shown of [
        'Answering',
        '❯ Temperature',
        'Presence penalty',
        'Loading',
        'Prompt batch size',
        'esc close',
      ])
        expect(a.has(shown), shown).toBe(true);
      expect(a.screen().length).toBeLessThanOrEqual(rows);
      for (const line of a.screen()) expect(displayWidth(line)).toBeLessThanOrEqual(columns);
      expect(hasStatusBar(a.screen())).toBe(true);
      await a.press(ESC);
      await a.closed();
      await a.press('hello', '› hello');
      expect(a.session.conversation.view.messages).toEqual([]);
    } finally {
      a.stop();
    }
  });

  it('changes nothing for the Enter that opened it, held down', async () => {
    setKeyPace(undefined);
    const a = await app();
    try {
      await a.run('/tune');
      await a.shows('Tune  a');
      for (let i = 0; i < 4; i++) await a.press(ENTER);
      expect(a.has(FOOTER)).toBe(true);
      expect(a.has('enter save')).toBe(false);
    } finally {
      setKeyPace({ first: 1, every: 1 });
      a.stop();
    }
  });

  it('closes on ctrl+c without arming the exit', async () => {
    const a = await app();
    try {
      await a.run('/tune');
      await a.shows('Tune  a');
      await a.press(CTRL_C);
      await a.closed();
      expect(a.screen().join('\n')).not.toMatch(/again to (quit|exit)/i);
    } finally {
      a.stop();
    }
  });

  it('gives the running conversation the window that was set', async () => {
    const a = await app();
    try {
      expect(a.session.numCtx).toBe(131_072);
      await a.run('/tune');
      await a.shows('Tune  a');
      await wait(KEYS_PAUSE_MS + 50);
      await a.press(`${UP}${UP}${ENTER}`, /❯ Context window +█/);
      await a.press(`65536${ENTER}`, 'l reload');
      expect(a.words()).toContain(RELOAD_TO_APPLY);
      expect(a.session.numCtx).toBe(65_536);
      expect(a.session.contextBudget).toBeLessThan(65_536);
    } finally {
      a.stop();
    }
  });

  it('refuses a reload while a reply is on its way', async () => {
    llama.responder = () => ({ hang: true });
    const a = await app();
    a.session.config.local.ctxSize = { a: 65_536 };
    try {
      await a.run('hello');
      await a.shows('Type to queue');
      await a.run('/tune');
      await a.shows('l reload');
      await wait(KEYS_PAUSE_MS + 50);
      await a.press('l', BUSY);
      expect(llama.reloads).toBe(0);
      expect(llama.aborted).toBe(0);
    } finally {
      a.stop();
    }
  });

  it('stands aside for an approval, so one key can not answer both, and comes back as it was', async () => {
    const { until: panelOpen, release: callNow } = held();
    ollama.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      if (req.messages.some((m) => m.role === 'tool')) return { content: 'All done.' };
      return {
        content: 'Making it now.',
        tool_calls: [{ function: { name: 'run_command', arguments: { command: 'touch made.txt' } } }],
        until: panelOpen,
      };
    };
    const a = await app({ model: 'small', rows: 40 });
    try {
      await a.run('make it');
      await a.shows('Type to queue');
      await a.run('/tune');
      await a.shows('Tune  small');
      await wait(KEYS_PAUSE_MS + 50);
      await a.press(`${DOWN}${ENTER}`, /❯ Top-p +█/);
      await a.press('0.4', '0.4█');
      callNow();
      await until(() => a.has('touch made.txt') && !a.has('Tune  small'), 'the approval');
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press('y', 'All done.');
      await a.shows(/❯ Top-p +0\.4█/);
      expect(saved()).toBe('');
      await wait(KEYS_PAUSE_MS + 50);
      await a.press(ENTER, 'Saved. It applies from the next request.');
      expect(saved()).toContain('[tune.topP]\nsmall = 0.4');
    } finally {
      a.stop();
    }
  });

  it('belongs to the model it was opened for, though the conversation goes on with another', async () => {
    const server = held();
    slow.view = server.until;
    const a = await app();
    try {
      await a.run('/tune');
      a.session.model = 'small';
      expect(a.has('Tune  ')).toBe(false);
      server.release();
      await a.shows('Tune  a');
      await wait(KEYS_PAUSE_MS + 50);
      await a.press('m', 'Saved.');
      expect(saved()).toContain('"local/a" = 1');
      expect(saved()).not.toContain('small');
    } finally {
      a.stop();
    }
  });

  it('waits behind what was opened while its values were read', async () => {
    const server = held();
    slow.view = server.until;
    const a = await app();
    try {
      await a.run('/tune');
      await a.run('/settings');
      await a.shows('Settings   ');
      server.release();
      await wait(100);
      expect(a.has('Tune  a')).toBe(false);
      await a.press(ESC, 'Tune  a');
      expect(a.has('Settings   ')).toBe(false);
      // The esc that closed the box over it, held, doesn't close it too.
      a.options.stdin.push(ESC);
      await wait(60);
      expect(a.has('Tune  a')).toBe(true);
    } finally {
      a.stop();
    }
  });

  /** Types on, a key every 110 ms: the values come after the fifth, and m, r, l and Enter once the panel shows. */
  async function typeThrough(a: Awaited<ReturnType<typeof app>>, comes: () => void) {
    const letter = async (key: string) => {
      a.options.stdin.push(key);
      await wait(110);
    };
    for (const key of 'now w') await letter(key);
    comes();
    for (let i = 0; i < 50 && !a.has('Tune  a'); i++) await letter('a');
    for (const key of ' small r\r') await letter(key);
  }

  it.each([
    ['the prompt', async () => {}],
    ['the search of ctrl+p', (a: Awaited<ReturnType<typeof app>>) => a.press('\x10', 'Find an action')],
  ])('changes nothing for what is typed on in %s as it opens, until the keys have paused', async (_where, goOn) => {
    const own = '[tune.temperature]\n"local/a" = 0.55\n';
    writeFileSync(configFile, own);
    const server = held();
    const a = await app();
    slow.view = server.until;
    try {
      await a.run('/tune');
      await goOn(a);
      await typeThrough(a, server.release);
      expect(a.has('❯ Temperature        0.55 ●')).toBe(true);
      expect(a.has(FOOTER)).toBe(true);
      expect(saved()).toBe(own);
      await wait(KEYS_PAUSE_MS + 50);
      await a.press('m', 'Saved.');
      expect(saved()).toContain('"local/a" = 1');
    } finally {
      a.stop();
    }
  });

  it('takes the arrows and esc the moment it shows', async () => {
    const a = await app();
    try {
      await a.run('/tune');
      await until(() => a.has('Tune  a'), 'the panel');
      a.options.stdin.push(DOWN);
      await until(() => a.has('❯ Top-p'), 'the second row');
      a.options.stdin.push(ESC);
      await a.closed();
    } finally {
      a.stop();
    }
  });
});
