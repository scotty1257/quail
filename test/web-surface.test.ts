import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CliArgs } from '../src/cli/args';
import { webCommand } from '../src/cli/web';
import { DEFAULTS } from '../src/config';
import { surface } from '../src/util/surface';
import { tempDir } from './helpers';

/*
 * `quail web` says that browsers read this process before it makes the hub, so that everything the hub words (Health,
 * a missing key, a failed search) names a step that works there. The hub and the server are stand-ins: nothing listens.
 */

const seen = vi.hoisted(() => ({ hub: undefined as string | undefined, steps: [] as string[] }));
vi.mock('../src/engine/hub', async () => {
  const { surface: now } = await import('../src/util/surface');
  return {
    SessionHub: class {
      constructor() {
        seen.hub = now();
      }
      voiceOff = () => undefined;
    },
  };
});
vi.mock('../src/web/server', () => ({
  startWebServer: async () => {
    seen.steps.push('listens');
    return { address: () => ({ port: 4319 }), close: () => {} };
  },
}));
vi.mock('../src/store/db', () => ({ closeDb: () => {}, getDb: () => seen.steps.push('opens the database') }));
vi.mock('../src/shutdown', () => ({ stopOnSignals: () => {} }));

beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', tempDir('web-surface'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  seen.steps = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const quailWeb = () =>
  webCommand(structuredClone(DEFAULTS), {
    rest: [],
    values: { origin: 'http://localhost:4318', port: '0' },
  } as unknown as CliArgs);

it('quail web is worded for the browser before it opens a conversation', async () => {
  expect(surface()).toBe('terminal');
  await quailWeb();
  expect(seen.hub).toBe('web');
  // The port the server listens on, which with --port 0 is not the one that was asked for.
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining(':4319,'));
});

it('quail web opens the database before it listens, so that a locked one leaves no page waiting', async () => {
  await quailWeb();
  expect(seen.steps).toEqual(['opens the database', 'listens']);
});
