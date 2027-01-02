import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { type Config, DEFAULTS } from '../src/config';
import type { FollowupQueue } from '../src/interaction/followups';
import { setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import type { FakeOllama } from './fake-ollama';
import { tempDir, watchWrites } from './helpers';

/*
 * The fullscreen terminal app on a screen of a given size, for tests of what fits on it. The caller stubs the config
 * and data folders (QUAIL_CONFIG_DIR, QUAIL_DATA_DIR, QUAIL_DB) first.
 */

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(done: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** The app on a terminal of this size, with what it wrote and the rows of its last frame. */
export async function fullscreenApp(
  fake: FakeOllama,
  o: {
    columns: number;
    rows: number;
    mode?: 'chat' | 'code';
    followups?: FollowupQueue;
    /** Settings of the display; without them quail neither rings nor notifies. */
    ui?: Partial<Config['ui']>;
    hooks?: Config['hooks'];
    /** Where web_search looks; without it, quail's own choice. */
    web?: Partial<Config['web']>;
    voice?: Partial<Config['voice']>;
    /** The address of a llama-server that has the model, in place of `fake`. */
    llama?: string;
  },
) {
  const { columns, rows, mode = 'chat', followups } = o;
  const model = o.llama ? 'llama/small' : 'small';
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows }) as unknown as NodeJS.WriteStream;
  const writes: string[] = [];
  watchWrites(stdout, (text) => writes.push(text));
  const plain = (text = '') => text.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  /** The last frame: with `debug` Ink writes each one whole. */
  const screen = () =>
    plain(writes.findLast((w) => w.includes('\n')))
      .split('\n')
      .map((l) => l.trimEnd());
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    // /model also lists what llama-server has: a port nothing listens on, never the owner's own server.
    local: { ...DEFAULTS.local, start: false },
    providers: {
      ...DEFAULTS.providers,
      local: { kind: 'llama-server', baseUrl: 'http://127.0.0.1:9/v1' },
      ...(o.llama ? { llama: { kind: 'llama-server', baseUrl: `${o.llama}/v1` } } : {}),
    },
    grounding: 'off',
    memory: { ...DEFAULTS.memory, capture: 'off' },
    checkpoints: false,
    models: { ...DEFAULTS.models, chat: model, code: model, fast: model, heavy: model },
    ui: { ...DEFAULTS.ui, notify: false, ...o.ui },
    hooks: o.hooks ?? [],
    web: { ...DEFAULTS.web, ...o.web },
    voice: { ...DEFAULTS.voice, ...o.voice },
  };
  const cwd = tempDir('small-terminal-cwd');
  if (o.llama) setProviders(config.providers);
  const session = createSession({ config, mode, cwd, model });
  const ink = render(createElement(App, { session, version: 'test', fullscreen: true, followups }), {
    stdin,
    stdout,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const has = (text: string) => screen().some((l) => l.includes(text));
  const press = async (keys: string) => {
    stdin.push(keys);
    await wait(40);
  };
  await until(() => has(mode === 'code' ? 'Ask quail to build' : 'Message quail'), 'the prompt');
  return {
    session,
    cwd,
    screen,
    has,
    writes,
    press,
    run: async (command: string) => {
      await press(command);
      await until(() => has(`› ${command}`), command);
      await press('\r');
    },
    resize: (width: number, height: number) => {
      Object.assign(stdout, { columns: width, rows: height });
      stdout.emit('resize');
    },
    stop: () => ink.unmount(),
    /** Settles once quail was left, with /exit or Ctrl+C. */
    exited: ink.waitUntilExit(),
  };
}

/** Whether the status bar is on screen: its first group is the mode. */
export const hasStatusBar = (screen: string[]) => screen.some((l) => /^ {2}(chat|code) {3,}/.test(l));
