import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { type Label, parseLabel } from '../src/autonomy/label';
import { parseCliArgs } from '../src/cli/args';
import { runHeadless } from '../src/cli/headless';
import { sessionCommand } from '../src/cli/session';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import type { Frame } from '../src/engine/protocol';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { realTempDir, stubHome } from './helpers';

/**
 * Every surface tells the briefing which conversation it is for: whose model gets the owner's calendar depends on it, and
 * that conversation is held to it afterwards. (A schedule's is in schedule-run.test.ts.)
 */
const CALENDAR = vi.hoisted((): Label => ({ writers: ['unknown'], holds: { calendar: [] } }));
vi.mock('../src/today', () => ({
  briefingPrompt: async (_c: Config, asks?: { model: string; labels: { note(label: Label): void } }) => {
    asks?.labels.note(CALENDAR);
    return `BRIEFING for ${asks?.model}`;
  },
}));
vi.mock('../src/cli/headless', () => ({ runHeadless: vi.fn(async () => {}) }));
vi.mock('../src/shutdown', async (real) => ({
  ...(await real<typeof import('../src/shutdown')>()),
  shutdown: { install: () => {}, onShutdown: () => {}, run: () => {} },
}));

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  const home = realTempDir('briefing-surfaces');
  stubHome(home);
  vi.stubEnv('QUAIL_DATA_DIR', home);
  store.closeDb();
});
afterEach(() => {
  store.closeDb();
  vi.unstubAllEnvs();
});

function config(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    local: { ...DEFAULTS.local, start: false, port: 9 },
    grounding: 'off',
    checkpoints: false,
    models: { ...models, embed: '' },
  };
}

it('quail today', async () => {
  const wasTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true }); // to a pipe, so it only prints
  try {
    await sessionCommand(config(), parseCliArgs(['today']));
  } finally {
    if (wasTty) Object.defineProperty(process.stdout, 'isTTY', wasTty);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
  const [session, message] = vi.mocked(runHeadless).mock.calls[0];
  expect(JSON.stringify(message)).toContain('BRIEFING for small');
  expect(session.labels.label.holds).toHaveProperty('calendar');
});

it('Today’s briefing in the app and on the web, which both open it through the host', async () => {
  const frames: Frame[] = [];
  const host = new SessionHost({ config: config(), send: (f) => frames.push(f) });
  fake.script = [{ content: 'Good morning.' }];
  await host.handle({
    ...{ v: 1, kind: 'request', requestId: 'open', method: 'session.open' },
    params: { cwd: realTempDir('briefing-project'), today: true },
  } as never);
  await vi.waitFor(() => expect(JSON.stringify(frames)).toContain('turn.ended'));
  await host.closeAll();
  expect(JSON.stringify(fake.requests[0].messages)).toContain('BRIEFING for small');
  const [saved] = store.listSessions();
  expect(parseLabel(store.loadSession(saved.id)?.label ?? null).holds).toHaveProperty('calendar');
});
