import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type DataContext, serveData } from '../src/engine/data';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import type { TuneView } from '../src/engine/protocol/results';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { untunable } from '../src/models/tune';
import { configPath } from '../src/paths';
import * as store from '../src/store/db';
import { FakeOllama, held } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { gguf } from './gguf-builder';

/*
 * The /tune dialog's methods (protocol 1.27): what each client may read and change. The values themselves are
 * tune.test.ts's.
 */

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const IN_THE_APP = 'Change this in the Quail app or the terminal.';
const LOADING_REFUSED = { code: 'untrusted', message: IN_THE_APP };

const llama = new FakeOpenAI('llama');
const ollama = new FakeOllama();
let root: string;
let config: Config;
let requests = 0;

beforeAll(async () => {
  await llama.start();
  await ollama.start();
});
afterAll(async () => {
  llama.close();
  await ollama.close();
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-tune-hub-')));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('QUAIL_DATA_DIR', join(root, 'data'));
  vi.stubEnv('QUAIL_DB', join(root, 'data', 't.db'));
  vi.stubEnv('OLLAMA_HOST', '');
  store.closeDb();
  mkdirSync(join(root, 'config'));
  mkdirSync(join(root, 'models', 'a'), { recursive: true });
  writeFileSync(
    join(root, 'models', 'a', 'model.gguf'),
    gguf([
      ['general.architecture', { str: 'gemma4' }],
      ['general.sampling.temp', { f32: 1 }],
      ['gemma4.context_length', { u32: 262_144 }],
    ]),
  );
  const port = Number(new URL(llama.base).port);
  llama.routerModels = [{ id: 'a', status: 'loaded', flags: ['--flash-attn', 'on', '--ctx-size', '131072'] }];
  llama.presetFile = join(root, 'data', 'llama-models.ini');
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    models,
    grounding: 'off',
    checkpoints: false,
    memory: { capture: 'off', remote: '' },
  };
  config.local = { ...config.local, port, models: join(root, 'models'), start: false };
  config.providers = { ...config.providers, local: localProvider(port) };
  setProviders(config.providers);
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  llama.reset();
  llama.routerModels = undefined;
  llama.presetFile = undefined;
  ollama.reset();
  vi.unstubAllEnvs();
});

/** What the engine answers one client, through the protocol's own decoder. `working` is what the hub says of itself. */
async function ask(
  method: string,
  params: Record<string, unknown>,
  { operator, working = () => false }: { operator?: boolean; working?: DataContext['working'] | 'unsaid' } = {},
) {
  const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: `r${++requests}`, method, params }));
  if (!decoded.ok) return { ok: false as const, error: { code: decoded.code, message: decoded.message } };
  const ctx: DataContext = {
    config,
    cwdOf: () => undefined,
    isLive: () => false,
    operator,
    surface: () => (operator ? 'desktop' : 'web'),
    ...(working === 'unsaid' ? {} : { working }),
  };
  return serveData(ctx, decoded.frame as Parameters<typeof serveData>[1]);
}

const A = { model: 'local/a', mode: 'code' };
const APP = { operator: true };

/** The view a request answered with. */
async function viewOf(asked: ReturnType<typeof ask>): Promise<TuneView> {
  const served = await asked;
  if (!served.ok) throw new Error(`${served.error.code}: ${served.error.message}`);
  return (served.result as { view: TuneView }).view;
}
const errorOf = async (asked: ReturnType<typeof ask>) => {
  const served = await asked;
  return served.ok ? undefined : served.error;
};
const rowOf = (view: TuneView, key: string) => view.rows.find((r) => r.key === key);
const written = () => (existsSync(configPath()) ? readFileSync(configPath(), 'utf8') : '');

describe('tune.get', () => {
  it("answers with the model's rows, in both groups", async () => {
    const view = await viewOf(ask('tune.get', A, APP));
    expect(view).toMatchObject({ model: 'local/a', name: 'a', reload: false });
    expect(view.rows).toHaveLength(8);
    expect(rowOf(view, 'temperature')).toMatchObject({
      group: 'Answering',
      now: '0.2 in code mode',
      maker: { text: '1', value: 1 },
    });
    expect(rowOf(view, 'ctxSize')).toMatchObject({ group: 'Loading', now: '131072', min: 8192, max: 262_144 });
    expect(view.rows.every((r) => r.locked === undefined)).toBe(true);
  });

  it('locks the loading rows for a browser, and says where to change them', async () => {
    // Anything but the transport's own `true` is a browser.
    for (const who of [{}, { operator: false }]) {
      const { rows } = await viewOf(ask('tune.get', A, who));
      expect(rows.map((r) => [r.group, r.locked])).toEqual([
        ...Array(6).fill(['Answering', undefined]),
        ...Array(2).fill(['Loading', IN_THE_APP]),
      ]);
    }
  });

  it('keeps the reason of a row that nobody can change', async () => {
    config.local.args = [...config.local.args, '--ubatch-size', '1024'];
    const why = 'Set by --ubatch-size in [local] args. Take it out there to change it here.';
    for (const who of [{}, APP]) expect(rowOf(await viewOf(ask('tune.get', A, who)), 'batchSize')?.locked).toBe(why);
  });

  it('says why a hosted model and one that is not in the folder have nothing to tune', async () => {
    for (const model of ['openrouter/x/y', 'local/gone']) {
      const refused = { code: 'invalid', message: untunable(config, model) };
      expect(refused.message).toBeTruthy();
      for (const [method, more] of [
        ['tune.get', {}],
        ['tune.set', { key: 'temperature', value: 1 }],
        ['tune.set', { key: 'temperature', value: null }],
        ['tune.reload', {}],
      ] as const)
        expect(await errorOf(ask(method, { model, mode: 'chat', ...more }, APP)), `${method} ${model}`).toEqual(
          refused,
        );
    }
    expect(written()).toBe('');
  });
});

describe('tune.set', () => {
  it('saves an answering value from any client, and answers with the rows as they are now', async () => {
    const view = await viewOf(ask('tune.set', { ...A, key: 'temperature', value: 0.8 }));
    expect(rowOf(view, 'temperature')).toMatchObject({ value: 0.8, now: '0.8' });
    expect(rowOf(view, 'ctxSize')?.locked).toBe(IN_THE_APP);
    expect(config.tune.temperature).toEqual({ 'local/a': 0.8 });
    expect(written()).toContain('[tune.temperature]\n"local/a" = 0.8');
  });

  it('takes 0 as a value, and null as a reset', async () => {
    expect(rowOf(await viewOf(ask('tune.set', { ...A, key: 'topK', value: 0 })), 'topK')).toMatchObject({ value: 0 });
    const view = await viewOf(ask('tune.set', { ...A, key: 'topK', value: null }));
    expect(rowOf(view, 'topK')).not.toHaveProperty('value');
    expect(rowOf(view, 'topK')?.now).toBe('40');
    expect(config.tune.topK).toEqual({});
    expect(written()).not.toContain('local/a');
  });

  it('saves a loading value from the app, which then asks for a reload', async () => {
    const view = await viewOf(ask('tune.set', { ...A, key: 'ctxSize', value: 65_536 }, APP));
    expect(view.reload).toBe(true);
    expect(rowOf(view, 'ctxSize')).toMatchObject({ value: 65_536, now: '65536 after a reload' });
    expect(config.local.ctxSize).toEqual({ a: 65_536 });
  });

  it('refuses a loading value from a browser, a reset too, and changes nothing', async () => {
    await tuned();
    const before = written();
    for (const key of ['ctxSize', 'batchSize'])
      for (const value of [1024, 65_536, null])
        for (const who of [{}, { operator: false }])
          expect(await errorOf(ask('tune.set', { ...A, key, value }, who)), `${key} ${value}`).toEqual(LOADING_REFUSED);
    expect(config.local.ctxSize).toEqual({ a: 65_536 });
    expect(config.local.batchSize).toEqual({});
    expect(written()).toBe(before);
  });

  it('refuses a value outside the limits with the sentence that says what fits', async () => {
    expect(await errorOf(ask('tune.set', { ...A, key: 'temperature', value: 2.5 }))).toEqual({
      code: 'invalid',
      message: 'Use a number from 0 to 2.',
    });
    expect(await errorOf(ask('tune.set', { ...A, key: 'ctxSize', value: 9000.5 }, APP))).toEqual({
      code: 'invalid',
      message: 'Use a whole number from 8192 to 262144.',
    });
    expect(written()).toBe('');
  });

  it('refuses a key it does not know, those every object has included', async () => {
    for (const key of ['heat', 'port', 'models', '__proto__', 'constructor', 'toString'])
      for (const value of [1, null])
        expect(await errorOf(ask('tune.set', { ...A, key, value }, APP)), key).toEqual({
          code: 'invalid',
          message: `There is no value called ${key} to tune.`,
        });
    expect(written()).toBe('');
  });

  it('refuses a number that is not finite, whether the frame or the engine sees it first', async () => {
    const frame = (value: string) =>
      decodeFrame(
        `{"kind":"request","requestId":"r","method":"tune.set","params":{"model":"local/a","mode":"code","key":"temperature","value":${value}}}`,
      );
    expect(frame('0.5').ok).toBe(true);
    expect(frame('1e999')).toMatchObject({ ok: false, code: 'invalid' });
    const ctx: DataContext = { config, cwdOf: () => undefined, isLive: () => false, surface: () => 'web' };
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1', undefined]) {
      const request = { kind: 'request', requestId: 'r', method: 'tune.set', params: { ...A, key: 'topP', value } };
      expect(await serveData(ctx, request as never), String(value)).toEqual({
        ok: false,
        error: { code: 'invalid', message: 'Use a number from 0 to 1.' },
      });
    }
    expect(written()).toBe('');
  });
});

/** The model with a window of its own, set from the app, that its server does not run with yet. */
const tuned = () => viewOf(ask('tune.set', { ...A, key: 'ctxSize', value: 65_536 }, APP));

describe('tune.reload', () => {
  it('gives the server the saved values, and says so beside the rows', async () => {
    await tuned();
    const served = await ask('tune.reload', A, APP);
    expect(served).toMatchObject({ ok: true, result: { note: 'a is loading with the new values.' } });
    expect((await viewOf(Promise.resolve(served))).reload).toBe(false);
    expect(llama.loads).toEqual(['a']);
  });

  it('is only for the app', async () => {
    await tuned();
    for (const who of [{}, { operator: false }])
      expect(await errorOf(ask('tune.reload', A, who))).toEqual({
        code: 'untrusted',
        message: 'Reload it in the Quail app or the terminal.',
      });
    expect(llama.reloads).toBe(0);
  });

  it('is refused while quail works, and where the engine can not tell', async () => {
    await tuned();
    for (const working of [() => true, 'unsaid'] as const)
      expect(await errorOf(ask('tune.reload', A, { ...APP, working }))).toEqual({
        code: 'busy',
        message: "Quail is working. Reload when it's done.",
      });
    expect(llama.reloads).toBe(0);
  });

  it('passes on why the server could not take them', async () => {
    await tuned();
    llama.presetFile = undefined;
    const refused = await errorOf(ask('tune.reload', A, APP));
    expect(refused?.code).toBe('unavailable');
    expect(refused?.message).toMatch(/^llama-server on port \d+ isn't the one quail started/);
  });
});

describe('through the hub', () => {
  let hub: SessionHub;
  beforeEach(() => {
    hub = new SessionHub({ config, roots: [root] });
  });
  afterEach(() => hub.closeAll());

  function client(operator?: boolean) {
    const frames: Frame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) }, { operator });
    const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
    const controllers = (kind: string) =>
      events().flatMap((f) => (f.controller?.kind === kind ? [f.controller as Record<string, unknown>] : []));
    async function call(method: string, params: Record<string, unknown>) {
      const requestId = `h${++requests}`;
      await conn.handle({ kind: 'request', requestId, method, params } as RequestFrame);
      const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
      if (reply?.kind !== 'reply') throw new Error(`no reply for ${method}`);
      return reply;
    }
    async function open(mode = 'chat') {
      const cwd = join(root, `p${++requests}`);
      mkdirSync(cwd);
      const reply = await call('session.open', { cwd, mode });
      if (!reply.ok) throw new Error(reply.error.message);
      return { cwd, sessionId: (reply.result as { sessionId: string }).sessionId };
    }
    return { events, controllers, call, open };
  }

  const busy = { ok: false, error: { code: 'busy', message: "Quail is working. Reload when it's done." } };

  it('takes the loading values from the app’s own windows alone', async () => {
    const set = { ...A, key: 'ctxSize', value: 65_536 };
    expect(await client().call('tune.set', set)).toMatchObject({ ok: false, error: LOADING_REFUSED });
    expect(await client(false).call('tune.reload', A)).toMatchObject({ ok: false, error: { code: 'untrusted' } });
    expect(await client(true).call('tune.set', set)).toMatchObject({ ok: true, result: { view: { reload: true } } });
    expect(await client(true).call('tune.reload', A)).toMatchObject({ ok: true, result: { view: { reload: false } } });
  });

  it('reloads nothing while any conversation answers, whoever has it open', async () => {
    await tuned();
    const { until, release } = held();
    ollama.script = [{ first: 'one ', content: 'two', until }];
    const phone = client();
    const { sessionId } = await phone.open();
    await phone.call('turn.submit', { sessionId, text: 'count' });
    const app = client(true);
    expect(await app.call('tune.reload', A)).toMatchObject(busy);
    expect(llama.reloads).toBe(0);
    // The rest still works meanwhile.
    expect(await app.call('tune.set', { ...A, key: 'topK', value: 20 })).toMatchObject({ ok: true });
    release();
    await vi.waitFor(() => expect(phone.controllers('turn.ended')).toHaveLength(1));
    await vi.waitFor(async () => expect(await app.call('tune.reload', A)).toMatchObject({ ok: true }));
  });

  it('reloads nothing while an approval waits', async () => {
    await tuned();
    const phone = client();
    const { cwd, sessionId } = await phone.open('code');
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    const edit = { path: 'a.txt', old_string: 'v1', new_string: 'v2' };
    ollama.script = [{ tool_calls: [{ function: { name: 'edit_file', arguments: edit } }] }, { content: 'done' }];
    await phone.call('turn.submit', { sessionId, text: 'edit it' });
    await vi.waitFor(() => expect(phone.controllers('approval.requested')).toHaveLength(1), 5000);
    expect(await client(true).call('tune.reload', A)).toMatchObject(busy);
    expect(llama.reloads).toBe(0);
  });

  it('/tune opens the dialog on the device that typed it, and prints nothing', async () => {
    const laptop = client();
    const { sessionId } = await laptop.open();
    const phone = client();
    await phone.call('session.attach', { sessionId, afterSeq: 0 });
    expect(await phone.call('command.invoke', { sessionId, line: '/tune' })).toMatchObject({ ok: true });
    expect(phone.controllers('client.effect')).toMatchObject([{ effect: 'open', surface: 'tune' }]);
    expect(laptop.controllers('client.effect')).toEqual([]);
    expect(phone.controllers('command.output')).toEqual([]);
    expect(laptop.controllers('command.output')).toEqual([]);
  });
});
