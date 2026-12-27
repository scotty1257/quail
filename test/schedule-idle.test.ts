import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { localProvider, setProviders } from '../src/llm/providers';
import { forgetUses } from '../src/models/inuse';
import { createSession } from '../src/modes';
import { dataDir } from '../src/paths';
import { closeDb } from '../src/store/db';
import { addSchedule, scheduleById } from '../src/store/schedules';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { fullscreenApp, until } from './fullscreen-app';
import { realTempDir, stubHome } from './helpers';

/**
 * A scheduled run takes the place of a model whose conversation has been idle for 15 minutes. That holds only while the
 * conversation gets its model back by itself, so here one is open while a run goes on in a process of its own, as
 * launchd starts it, and then has its next message.
 */
const repo = resolve(import.meta.dirname, '..');
// In dist/ (ignored by git) so the bundle's imports resolve against node_modules, as headless.test.ts does.
const bundle = join(repo, 'dist', `schedule-idle-${process.pid}.mjs`);

const router = new FakeOpenAI('llama');
const ollama = new FakeOllama();
let home: string;
let ports: { quokka: number; bilby: number };
let run: ChildProcess | undefined;

beforeAll(async () => {
  await Promise.all([router.start(), ollama.start()]);
  await build({
    ...{ entryPoints: [join(repo, 'src', 'cli.tsx')], outfile: bundle, bundle: true, platform: 'node' },
    ...{ format: 'esm', target: 'node22', packages: 'external', jsx: 'automatic', logLevel: 'error' },
  });
}, 60_000);
afterAll(() => {
  router.close();
  ollama.close();
  rmSync(bundle, { force: true });
});

/** llama-server started with `-m`, as a provider's `start` runs it. It writes down the messages it is sent. */
const SERVER = `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const [port, log] = process.argv.slice(2);
setTimeout(() => process.exit(), 90_000); // whatever became of the test
createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end('{}');
    appendFileSync(log, JSON.stringify(JSON.parse(raw).messages) + '\\n');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (raw.includes('take your time')) return;
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\\n\\n');
    send({ choices: [{ delta: { content: 'from port ' + port } }] });
    send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    res.end('data: [DONE]\\n\\n');
  });
}).listen(Number(port), '127.0.0.1');
`;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

beforeEach(async () => {
  router.reset();
  ollama.reset();
  forgetUses();
  home = realTempDir('schedule-idle');
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data', 'quail'));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(home, 'config'));
  mkdirSync(dataDir(), { recursive: true });
  mkdirSync(join(home, 'config'));
  writeFileSync(join(home, 'server.mjs'), SERVER);
  ports = { quokka: await freePort(), bilby: await freePort() };
  // As the real ones do, both load the model that a request names, and have room for one.
  router.routerModels = ['ornith', 'magpie'].map((id) => ({ id, status: 'unloaded' }));
  router.responder = (body) => {
    for (const m of router.routerModels ?? []) m.status = m.id === body.model ? 'loaded' : 'unloaded';
    return undefined;
  };
  ollama.responder = (req) => {
    ollama.ps = [req.model];
    return undefined;
  };
});
afterEach(() => {
  run?.kill('SIGKILL');
  for (const { pid } of Object.values(started())) process.kill(pid, 'SIGKILL');
  closeDb();
  setProviders({});
  vi.unstubAllEnvs();
});

/** The servers quail started for providers and still counts on. */
function started(): Record<string, { pid: number }> {
  const path = join(dataDir(), 'provider-servers.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

/** The config of a quail whose every model is `model`: on the router, Ollama, or a server that quail starts. */
function config(model: string): Config {
  const conf = structuredClone(DEFAULTS);
  const port = Number(new URL(router.base).port);
  Object.assign(conf, { host: ollama.host, startOllama: false, grounding: 'off', checkpoints: false });
  conf.local = { ...conf.local, port, start: false };
  conf.web = { ...conf.web, provider: 'none' };
  conf.providers = { local: localProvider(port), quokka: provider('quokka'), bilby: provider('bilby') };
  conf.models = {
    ...conf.models,
    chat: model,
    code: model,
    work: model,
    ask: model,
    fast: model,
    heavy: '',
    embed: '',
  };
  conf.models.agent = '';
  return conf;
}

const provider = (name: 'quokka' | 'bilby') => ({
  kind: 'llama-server' as const,
  baseUrl: `http://127.0.0.1:${ports[name]}/v1`,
  start: [process.execPath, join(home, 'server.mjs'), String(ports[name]), join(home, `${name}.log`)],
});

/** `conf` as the config.toml of the quail that launchd starts. */
function writeConfig(conf: Config): void {
  const lines = (table: string, values: object) => [
    `[${table}]`,
    ...Object.entries(values)
      .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v) || Array.isArray(v))
      .map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
  ];
  const { quokka, bilby } = conf.providers;
  const text = [
    ...[`host = "${conf.host}"`, 'startOllama = false', 'grounding = "off"'],
    ...lines('models', conf.models),
    ...lines('local', { port: conf.local.port, start: false }),
    ...lines('web', { provider: 'none' }),
    ...lines('providers.quokka', quokka),
    ...lines('providers.bilby', bilby),
  ];
  writeFileSync(join(home, 'config', 'config.toml'), `${text.join('\n')}\n`);
}

/** Starts a schedule's run on `model` as launchd does. */
function startRun(model: string, prompt = 'anything new?') {
  writeConfig(config(model));
  const notifier = join(home, 'osascript');
  writeFileSync(notifier, '#!/bin/sh\nexit 0\n');
  chmodSync(notifier, 0o755);
  const id = addSchedule({ timing: 'daily 8:00', prompt, above: 0 });
  const { PATH, HOME, QUAIL_LAUNCHCTL_BIN, QUAIL_OLLAMA_BIN, QUAIL_CONFIG_DIR, QUAIL_DATA_DIR } = process.env;
  const env = { PATH, HOME, QUAIL_LAUNCHCTL_BIN, QUAIL_OLLAMA_BIN, QUAIL_CONFIG_DIR, QUAIL_DATA_DIR };
  const child = spawn(process.execPath, [bundle, 'schedule', 'fire', String(id)], {
    env: { ...env, QUAIL_OSASCRIPT_BIN: notifier },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  run = child;
  let said = '';
  for (const out of [child.stdout, child.stderr]) out.on('data', (text) => (said += text));
  const ended = new Promise<number | null>((r) => child.on('exit', r));
  return { id, ended, said: () => said };
}

/** The same to its end. Resolves to why it failed, or null. */
async function scheduledRun(model: string): Promise<string | null | undefined> {
  const { id, ended, said } = startRun(model);
  expect(await ended, said()).toBe(0);
  return scheduleById(id)?.failure;
}

/** Has the note of this process say that its last turn ended 16 minutes ago. */
function idleFor16Minutes(): void {
  const path = join(dataDir(), 'models-in-use', `${process.pid}.json`);
  const note = JSON.parse(readFileSync(path, 'utf8'));
  for (const m of note.models) m.ended -= 16 * 60_000;
  writeFileSync(path, JSON.stringify(note));
}

const open = (model: string) => {
  const conf = config(model);
  setProviders(conf.providers);
  return createSession({ config: conf, mode: 'chat', cwd: home, model });
};

async function send(session: Session, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const signal = new AbortController().signal;
  for await (const ev of session.run(text, { signal, approve: async () => 'no' })) events.push(ev);
  return events;
}

/** Sends the next message, which is answered with nothing lost and nothing said but that a server starts or stops. */
async function goesOn(session: Session): Promise<void> {
  const events = await send(session, 'which word was it?');
  const notices = events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []));
  expect(notices.filter((text) => !/^(?:Starting|Stopped) the server for /.test(text))).toEqual([]);
  const { messages } = session.conversation.view;
  expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  expect(messages[0].content).toContain('plover');
  expect(messages[3].content).not.toBe('');
}

const statusOf = (id: string) => router.routerModels?.find((m) => m.id === id)?.status;
/** The texts of the last request a server had. */
const lastSent = (messages: unknown) => (messages as { content: string }[]).map((m) => String(m.content)).join('\n');
const loggedBy = (name: string) =>
  lastSent(
    JSON.parse(
      readFileSync(join(home, `${name}.log`), 'utf8')
        .trim()
        .split('\n')
        .at(-1) ?? '[]',
    ),
  );

/** Where a conversation's model is, and how to see that it is in memory and what it was last sent. */
const PLACES = {
  'a server quail started for a provider': {
    model: 'quokka/quokka',
    isThere: () => 'quokka' in started(),
    sent: () => loggedBy('quokka'),
  },
  'the router': {
    model: 'local/magpie',
    isThere: () => statusOf('magpie') === 'loaded',
    sent: () => lastSent(router.requests.at(-1)?.messages),
  },
  Ollama: {
    model: 'big',
    isThere: () => ollama.ps.includes('big'),
    sent: () => lastSent(ollama.requests.at(-1)?.messages),
  },
};

describe.runIf(process.platform === 'darwin')('an idle conversation whose model a scheduled run took', () => {
  it.each<[keyof typeof PLACES, string]>([
    ['a server quail started for a provider', 'local/ornith'],
    ['a server quail started for a provider', 'bilby/bilby'],
    ['the router', 'local/ornith'],
    ['the router', 'bilby/bilby'],
    ['Ollama', 'small'],
  ])(
    'on %s gets it back with its next message, after a run on %s',
    async (place, runs) => {
      const { model, isThere, sent } = PLACES[place];
      const session = open(model);
      await send(session, 'remember the word plover');
      expect(isThere()).toBe(true);
      idleFor16Minutes();

      expect(await scheduledRun(runs)).toBeNull();
      expect(isThere()).toBe(false);
      await goesOn(session);
      expect(isThere()).toBe(true);
      expect(sent()).toMatch(/plover[\s\S]*which word/);
      session.close();
    },
    60_000,
  );

  it.each([
    ['local/magpie', 'local/ornith'],
    ['local/magpie', 'bilby/bilby'],
    ['quokka/quokka', 'local/ornith'],
    ['quokka/quokka', 'bilby/bilby'],
  ])(
    'on %s gets it back while the run on %s is still going on, too',
    async (model, runs) => {
      const session = open(model);
      await send(session, 'remember the word plover');
      idleFor16Minutes();
      const before = router.requests.length;
      router.script = [{ hang: true }];
      const { id, said } = startRun(runs, 'take your time');
      const isAnswering = () => router.requests.length > before || existsSync(join(home, 'bilby.log'));
      await vi.waitFor(() => expect(isAnswering()).toBe(true), 20_000);
      router.script = [];
      await goesOn(session);
      const { isThere } =
        model === 'local/magpie' ? PLACES['the router'] : PLACES['a server quail started for a provider'];
      expect(isThere()).toBe(true);
      // The run lost its server in the middle of its answer. It waits for this conversation now, and takes nothing back.
      if (runs === 'bilby/bilby')
        await vi.waitFor(() => expect(said()).toMatch(/Another quail (?:is using|used) /), 20_000);
      expect(isThere()).toBe(true);
      expect(scheduleById(id)?.failure).toBeNull();
      session.close();
    },
    60_000,
  );

  it('keeps it while its last turn ended a moment ago', async () => {
    const session = open('quokka/quokka');
    await send(session, 'hello');
    const { pid } = started().quokka;
    const { said } = startRun('local/ornith');
    await vi.waitFor(
      () => expect(said()).toMatch(/Another quail used quokka\/quokka less than 15 minutes ago/),
      20_000,
    );
    expect(started().quokka).toEqual(expect.objectContaining({ pid }));
    expect(router.requests).toEqual([]);
    session.close();
  }, 60_000);
});

it('a command its owner types counts as a use of the model', async () => {
  const app = await fullscreenApp(ollama, { columns: 100, rows: 30 });
  try {
    const note = join(dataDir(), 'models-in-use', `${process.pid}.json`);
    await app.press(`!cat ${note} > ${join(home, 'during')}\r`);
    await until(() => app.has('added to context'), 'the command to run');
    expect(JSON.parse(readFileSync(join(home, 'during'), 'utf8')).models).toEqual([
      { model: app.session.model, running: true },
    ]);
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(note, 'utf8')).models).toEqual([
        { model: app.session.model, ended: expect.any(Number) },
      ]),
    );
  } finally {
    app.stop();
  }
});

describe('a message sent while the router loads the model of another quail', () => {
  it('waits for the router to have room, with nothing said', async () => {
    const session = open('local/magpie');
    await send(session, 'remember the word plover');
    const full = { error: { status: 500, message: 'model limit reached, try again later' } };
    router.script = [full, full, { content: 'plover' }];
    const events = await send(session, 'which word was it?');
    expect(events.filter((ev) => ev.type === 'notice')).toEqual([]);
    expect(session.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'plover' });
    expect(router.requests).toHaveLength(4);
    session.close();
  });

  it('ends with Stop', async () => {
    const session = open('local/magpie');
    router.responder = () => ({ error: { status: 500, message: 'model limit reached, try again later' } });
    const stop = new AbortController();
    const turn = (async () => {
      for await (const _ of session.run('hi', { signal: stop.signal, approve: async () => 'no' }));
    })();
    const ended = expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(router.requests.length).toBeGreaterThan(0));
    stop.abort();
    await ended;
    session.close();
  });
});
