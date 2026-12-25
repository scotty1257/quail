import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { savedConversation } from '../src/interaction/lifecycle';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, until } from './fullscreen-app';
import { tempDir } from './helpers';

/** The terminal app, whose model runs in Ollama's cloud, after another window read a secret in its conversation. */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(async () => {
  store.closeDb();
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  fake.cloud = ['faraway'];
  const dir = tempDir('held-secret');
  for (const name of ['QUAIL_CONFIG_DIR', 'QUAIL_DATA_DIR']) vi.stubEnv(name, dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

it('gives a held message back with the follow-up typed behind it, in order and with one notice', async () => {
  const a = await fullscreenApp(fake, { columns: 160, rows: 40 });
  const listing = held();
  try {
    await a.press('hello\r');
    await until(() => store.loadSessionById(a.session.id) !== undefined && a.has('Message quail'), 'the first turn');

    const row = store.loadSessionById(a.session.id);
    const there = createSession({
      config: a.session.config,
      mode: 'chat',
      cwd: a.cwd,
      skills: false,
      ...savedConversation(row),
    });
    there.egress.note('read .env');
    for await (const _ of there.run('from there', {
      signal: new AbortController().signal,
      approve: async () => 'yes',
    })) {
      // Only what it saves matters here.
    }
    a.session.model = 'faraway';
    const { length } = fake.requests;

    fake.listing = listing.until; // where the model runs is asked first: time to type another
    await a.press('zebra\r');
    await until(() => a.has('went on in another window'), 'the turns of the other window');
    await a.press('yak\r');
    listing.release();
    await until(() => a.has('Nothing was sent'), 'the notice');
    await until(() => a.has('› zebra') && a.screen().some((l) => /^\W*yak$/.test(l)), 'both in the prompt');

    const rows = a.screen();
    expect(rows.filter((l) => l.includes('Nothing was sent'))).toHaveLength(1);
    expect(rows.findLastIndex((l) => l.includes('zebra'))).toBeLessThan(rows.findLastIndex((l) => l.includes('yak')));
    expect(fake.requests).toHaveLength(length);
  } finally {
    listing.release();
    a.stop();
  }
});
